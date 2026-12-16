import { mock, test } from "node:test";
import assert from "node:assert/strict";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { createScanner, parseGhPr, scanEvents, type EventRow } from "./scan.ts";

const PR = "https://github.com/acme/app/pull/7";
const done = (seq: number, item: object): EventRow => ({ seq, type: "item/completed", createdAt: seq * 10, data: { item } });
const cmd = (seq: number, command: string, aggregatedOutput: string) =>
  done(seq, { type: "commandExecution", status: "completed", command, aggregatedOutput });
const art = (seq: number, args: object, result: string, tool = "Artifact") => done(seq, { type: "toolCall", tool, arguments: args, result });

test("scanEvents finds a PR that gh pr create made, not one that a command prints", () => {
  const rows = [cmd(1, "gh pr create --fill", `Creating...\n${PR}\n`), cmd(2, "gh pr view 9", "https://github.com/acme/app/pull/9")];
  assert.deepEqual(scanEvents(rows).prUrls, [PR]);
});

test("scanEvents reads Artifact publishes only", () => {
  const url = "https://claude.ai/artifact/abc-1";
  const found = scanEvents([
    art(1, { description: "Plan", file_path: "/x/plan.html" }, `Published /x/plan.html at ${url}`),
    art(2, { action: "read", file_path: "/x/plan.html" }, "<html>..."),
    art(3, { title: "Dash" }, `{"url":"${url}2"}`, "publish_version"),
  ]);
  assert.deepEqual(found.artifacts, [{ url, name: "Plan", at: 10 }]);
});

test("parseGhPr maps merged, closed, open and draft", () => {
  const g = (state: string, isDraft = false) => ({ number: 7, title: "T", state, isDraft, url: PR, additions: 3, deletions: 1 });
  assert.equal(parseGhPr(PR, g("MERGED")).state, "merged");
  assert.equal(parseGhPr(PR, g("CLOSED")).state, "closed");
  assert.equal(parseGhPr(PR, g("OPEN")).state, "open");
  assert.equal(parseGhPr(PR, g("OPEN", true)).state, "draft");
  assert.equal(parseGhPr(PR, g("OPEN")).repo, "acme/app");
  assert.throws(() => parseGhPr(PR, { state: "OPEN" }));
});

test("read caches: no second gh call for a merged PR and no old events again", async () => {
  const events = [cmd(1, "gh pr create", PR)];
  const listed: unknown[] = [];
  const meta = new Map<string, unknown>();
  const kv = new Map<string, unknown>();
  const bb = {
    log: { warn() {} },
    storage: { kv: { get: async (k: string) => kv.get(k), set: async (k: string, v: unknown) => void kv.set(k, v) } },
    sdk: {
      threads: {
        experimental_listDescendants: async () => ({ threads: [] }),
        getPluginMetadata: async ({ threadId }: { threadId: string }) => meta.get(threadId) ?? {},
        updatePluginMetadata: async ({ threadId, set }: { threadId: string; set: object }) => void meta.set(threadId, set),
        events: { list: async (a: { afterSeq: number }) => (listed.push(a.afterSeq), events.filter((e) => Number(e.seq) > a.afterSeq)) },
      },
    },
  } as unknown as BbPluginApi;
  let ghCalls = 0;
  let changed!: () => void;
  let wake = new Promise<void>((r) => (changed = r));
  const scanner = createScanner({
    bb,
    onChange: () => changed(),
    gh: async () => (ghCalls++, { number: 7, title: "T", state: "MERGED", isDraft: false, url: PR, additions: 3, deletions: 1 }),
  });

  const [a] = await Promise.all([scanner.read([{ id: "t", statusChangedAt: 1, active: false }]), scanner.read([{ id: "t", statusChangedAt: 1, active: false }])]);
  assert.deepEqual(a.get("t")?.prs, []);
  await wake;
  assert.equal(listed.length, 1); // two reads at once scan the thread once
  const b = await scanner.read([{ id: "t", statusChangedAt: 1, active: false }]);
  assert.equal(b.get("t")?.prs[0].state, "merged");

  events.push(art(2, { description: "Doc" }, "Published /d.html at https://claude.ai/artifact/z9"));
  wake = new Promise<void>((r) => (changed = r));
  await scanner.read([{ id: "t", statusChangedAt: 2, active: false }]);
  await wake;
  assert.deepEqual(listed, [0, 1]); // only new events
  const c = await scanner.read([{ id: "t", statusChangedAt: 2, active: false }]);
  assert.equal(c.get("t")?.artifacts[0].name, "Doc");
  assert.equal(ghCalls, 1);
});

// Fake bb with per-thread events. `meta` holds the saved scans.
function fake(events: Record<string, EventRow[]>, o: { meta?: Map<string, unknown>; listed?: string[]; failFrom?: number; desc?: (ids: string[]) => unknown } = {}) {
  const meta = o.meta ?? new Map<string, unknown>();
  const bb = {
    log: { warn() {} },
    storage: { kv: { get: async () => undefined, set: async () => {} } },
    sdk: {
      threads: {
        experimental_listDescendants: async ({ threadIds }: { threadIds: string[] }) => (o.desc ? o.desc(threadIds) : { threads: [] }),
        getPluginMetadata: async ({ threadId }: { threadId: string }) => meta.get(threadId) ?? {},
        updatePluginMetadata: async ({ threadId, set }: { threadId: string; set: object }) => void meta.set(threadId, set),
        events: {
          list: async (a: { threadId: string; afterSeq: number }) => {
            o.listed?.push(a.threadId);
            if (o.failFrom !== undefined && a.afterSeq >= o.failFrom) throw new Error("page failed");
            return (events[a.threadId] ?? []).filter((e) => Number(e.seq) > a.afterSeq).slice(0, 100);
          },
        },
      },
    },
  } as unknown as BbPluginApi;
  return { bb, meta };
}
const tick = () => new Promise((r) => setTimeout(r, 20));
const top = (id: string, statusChangedAt = 1, active = false) => ({ id, statusChangedAt, active });
const ghOk = (url: string) => ({ number: 1, title: "T", state: "OPEN", isDraft: false, url, additions: 1, deletions: 1 });

test("a gh failure is remembered, so good PRs behind failing ones still load", async () => {
  const urls = Array.from({ length: 21 }, (_, i) => `https://github.com/acme/app/pull/${i + 1}`);
  const { bb } = fake({}, { meta: new Map([["t", { scan: { seq: 1, prUrls: urls, artifacts: [] } }]]) });
  const calls: string[] = [];
  const scanner = createScanner({
    bb,
    onChange() {},
    gh: async (u) => (calls.push(u), u === urls[20] ? ghOk(u) : Promise.reject(new Error("gh down"))),
  });
  await scanner.read([top("t")]);
  await tick();
  assert.equal(calls.length, 20);
  await scanner.read([top("t")]);
  await tick();
  assert.equal(calls.length, 21); // the 20 failures were not tried again
  assert.equal((await scanner.read([top("t")])).get("t")?.prs.length, 1);
});

test("untried PRs go before PRs that are due again", async () => {
  const urls = Array.from({ length: 21 }, (_, i) => `https://github.com/acme/app/pull/${i + 1}`);
  const { bb } = fake({}, { meta: new Map([["t", { scan: { seq: 1, prUrls: urls, artifacts: [] } }]]) });
  let now = 1_000_000;
  const clock = mock.method(Date, "now", () => now);
  try {
    const calls: string[] = [];
    const scanner = createScanner({ bb, onChange() {}, gh: async (u) => (calls.push(u), ghOk(u)) });
    await scanner.read([top("t")]);
    await tick();
    assert.equal(calls.includes(urls[20]), false); // 20 calls per refresh
    now += 11 * 60_000;
    await scanner.read([top("t")]);
    await tick();
    assert.equal(calls.includes(urls[20]), true);
  } finally {
    clock.mock.restore();
  }
});

test("a read that arrives during a refresh runs after it, and no thread is scanned twice", async () => {
  const listed: string[] = [];
  const { bb } = fake({ a: [cmd(1, "gh pr create", PR)], b: [art(1, { description: "B" }, "Published /b.html at https://claude.ai/artifact/b1")] }, { listed });
  const scanner = createScanner({ bb, onChange() {}, gh: async (u) => ghOk(u) });
  await Promise.all([scanner.read([top("a")]), scanner.read([top("b")])]);
  await tick();
  assert.deepEqual(listed.sort(), ["a", "b"]);
  assert.equal((await scanner.read([top("b")])).get("b")?.artifacts[0].name, "B");
});

test("a publish without a title keeps the known name and takes the newest time", async () => {
  const url = "https://claude.ai/artifact/k1";
  const found = scanEvents([art(1, { description: "Plan" }, `Published /p.html at ${url}`), art(2, {}, `Published /p.html at ${url}`)]);
  assert.deepEqual(found.artifacts, [{ url, name: "Plan", at: 20 }]);
  const { bb } = fake({ t: [art(2, {}, `Published /p.html at ${url}`)] }, { meta: new Map([["t", { scan: { seq: 1, prUrls: [], artifacts: [{ url, name: "Plan", at: 10 }] } }]]) });
  const scanner = createScanner({ bb, onChange() {}, gh: async (u) => ghOk(u) });
  await scanner.read([top("t")]);
  await tick();
  assert.deepEqual((await scanner.read([top("t")])).get("t")?.artifacts, [{ url, name: "Plan", at: 20 }]);
});

test("an active thread is scanned again on each read, reading only new events", async () => {
  const events = [cmd(1, "gh pr create", PR)];
  const { bb } = fake({ t: events });
  const scanner = createScanner({ bb, onChange() {}, gh: async (u) => ghOk(u) });
  await scanner.read([top("t", 1, true)]);
  await tick();
  events.push(art(2, { description: "Live" }, "Published /l.html at https://claude.ai/artifact/l1"));
  await scanner.read([top("t", 1, true)]); // same statusChangedAt
  await tick();
  assert.equal((await scanner.read([top("t", 1, false)])).get("t")?.artifacts[0].name, "Live");
});

test("create_from_type of the artifact server publishes an artifact", () => {
  const row = done(1, { type: "toolCall", server: "claude-artifacts", tool: "create_from_type", arguments: {}, result: '{"url":"https://claude.ai/artifact/c1"}' });
  assert.equal(scanEvents([row]).artifacts[0].url, "https://claude.ai/artifact/c1");
});

test("progress is saved after each page", async () => {
  const rows = Array.from({ length: 150 }, (_, i) => done(i + 1, { type: "other" }));
  rows[0] = cmd(1, "gh pr create", PR);
  const { bb, meta } = fake({ t: rows }, { failFrom: 100 });
  const scanner = createScanner({ bb, onChange() {}, gh: async (u) => ghOk(u) });
  await scanner.read([top("t")]);
  await tick();
  assert.deepEqual(meta.get("t"), { scan: { seq: 100, prUrls: [PR], artifacts: [] } });
});

test("descendants are asked for in groups of at most 200", async () => {
  const sizes: number[] = [];
  const ids = Array.from({ length: 450 }, (_, i) => `t${i}`);
  const { bb } = fake({}, {
    desc: (c) => (sizes.push(c.length), { threads: c.map((threadId) => ({ threadId, descendantIds: [] })) }),
  });
  const scanner = createScanner({ bb, onChange() {}, gh: async (u) => ghOk(u) });
  await scanner.read(ids.map((id) => top(id)));
  await tick();
  assert.deepEqual(sizes.sort(), [200, 200, 50]);
});

test("artifact URLs are checked in stored metadata and stop at the first URL in compact JSON", async () => {
  const good = "https://claude.ai/artifact/g1";
  const { bb } = fake({}, {
    meta: new Map([["t", { scan: { seq: 1, prUrls: [], artifacts: [{ url: "https://evil.test/artifact/x", name: "X", at: 1 }, { url: good, name: "G", at: 1 }] } }]]),
  });
  const scanner = createScanner({ bb, onChange() {}, gh: async (u) => ghOk(u) });
  assert.deepEqual((await scanner.read([top("t")])).get("t")?.artifacts.map((a) => a.url), [good]);
  const result = `{"a":"https://claude.ai/artifact/a1","b":"https://claude.ai/artifact/b2"}`;
  const row = done(1, { type: "toolCall", server: "claude-artifacts", tool: "publish_version", arguments: {}, result });
  assert.equal(scanEvents([row]).artifacts[0].url, "https://claude.ai/artifact/a1");
});
