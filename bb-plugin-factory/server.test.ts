// Board actions: the board RPC, the Foreman and the CoS thread may act; plugins and other threads are refused.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin, { isDirty } from "./server.ts";
import type { Board, Ticket } from "./lib/factory.ts";

/** The stored board: "board" holds the order, each ticket its own key. A test may set an old one-key board; the next load migrates it. */
async function readBoard(kv: { get<T>(k: string): Promise<T | undefined> }): Promise<Board> {
  const b = (await kv.get<Board | { nextId: number; ids: string[] }>("board"))!;
  return "tickets" in b ? b : { nextId: b.nextId, tickets: await Promise.all(b.ids.map(async (id) => (await kv.get<Ticket>(`ticket:${id}`))!)) };
}

const NEEDS = ["--kind", "decide", "--question", "A or B?", "--why", "Both work.", "--where", "Build passes; the API choice is blocked.", "--headline", "Waiting on user: A or B"];

async function host(archived: string[] = []) {
  // The fake Foreman answers any message by saving a handoff note.
  const send = async () => void (await bb.storage.kv.set("foremanNote", { text: "note", at: Date.now() }));
  const { bb, harness } = createFakePluginHost({
    pluginId: "factory",
    sdk: { plugins: { callRpc: async () => ({ cosThreadId: "cos" }) }, threads: { send, get: async () => ({ archivedAt: null, status: "idle" }), archive: async ({ threadId }: { threadId: string }) => (archived.push(threadId), {}), clearContext: async () => ({}) } },
  });
  const t: Ticket = {
    id: "F-1", title: "t", body: "", jira: null, repo: "/r", projectId: "p", state: "Build",
    claim: { station: "build", threadId: "w", since: 0, heartbeatAt: 0, nudgedAt: null },
    builderThreadId: null, rework: false, attempts: 0, handoff: "", summary: null, evidence: [], needs: null, outputs: [], log: [],
  };
  await bb.storage.kv.set("board", { nextId: 2, tickets: [t] } satisfies Board);
  await bb.storage.kv.set("foremanThreadId", "fore");
  await plugin(bb);
  const run = harness.behavior.runCli;
  const needs = await run(["needs", "F-1", ...NEEDS, "--option", "A | The builder goes on with A. | Build"], { threadId: "w" });
  assert.equal(needs.exitCode, 0, needs.stderr);
  return { harness, run, bb, kv: bb.storage.kv, board: async () => (await readBoard(bb.storage.kv)).tickets[0] };
}

test("CLI decide, mark, dispatch, edit and pool: refused with no thread id and from a worker; the Foreman decides", async () => {
  const { run, board } = await host();
  for (const ctx of [{}, { threadId: "w" }]) {
    for (const argv of [["decide", "F-1", "1"], ["mark", "F-1", "1"], ["dispatch", "F-1"], ["edit", "F-1", "--title", "x"], ["pool", "3"]]) {
      const r = await run(argv, ctx);
      assert.equal(r.exitCode, 1, argv.join(" "));
      assert.match(r.stderr ?? "", /Refused: only the Factory board, the Foreman or the Chief of Staff/);
    }
  }
  for (const ctx of [{}, { threadId: "fore" }, { threadId: "w" }]) assert.match((await run(["foreman", "--clear"], ctx)).stderr ?? "", /Factory board/);
  assert.equal((await board()).state, "Needs human");
  assert.match((await run(["decide", "F-1", "0"], { threadId: "fore" })).stderr ?? "", /usage|bb factory/i);
  const d = await run(["decide", "F-1", "1"], { threadId: "fore" });
  assert.equal(d.exitCode, 0, d.stderr);
  assert.equal((await board()).state, "Build");
  assert.equal((await board()).log.at(-1)?.text, 'Foreman chose "A" -> Build');
});

test("the board RPC is the board actor; a plugin caller is refused; the log names the actor", async () => {
  const { harness, run, bb, board } = await host();
  const plugin = { experimental_caller: { kind: "plugin", pluginId: "x" } } as const;
  for (const [m, input] of [["decide", { id: "F-1", index: 0 }], ["dispatch", { id: "F-1" }], ["set_pool", { size: 3 }], ["mark", { id: "F-1", index: 0 }]] as const) {
    await assert.rejects(harness.behavior.callRpc(m, input, plugin), /Refused: only the Factory board/);
  }
  assert.deepEqual(await harness.behavior.callRpc("decide", { id: "F-1", index: 0 }), { state: "Build" });
  assert.equal((await board()).log.at(-1)?.text, 'board chose "A" -> Build');
  const t = await board();
  Object.assign(t, { state: "Shipping", claim: null, outputs: [{ kind: "commit", link: "abc", status: "committed", final: false }] });
  await bb.storage.kv.set("board", { nextId: 2, tickets: [t] } satisfies Board);
  await run(["mark", "F-1", "1"], { threadId: "cos" });
  assert.ok((await board()).log.some((e) => /^output 1 marked accepted by CoS$/.test(e.text)), JSON.stringify((await board()).log));
});

test("board RPC decide works; Drop goes to Dropped", async () => {
  const { harness, board } = await host();
  assert.deepEqual(await harness.behavior.callRpc("decide", { id: "F-1", index: 1 }), { state: "Dropped" });
  assert.equal((await board()).claim, null);
  await new Promise((r) => setTimeout(r, 20)); // the archive runs after the reply
  assert.deepEqual(harness.inspection.sdk.callsTo("threads.archive"), [[{ threadId: "w" }]]);
  await assert.rejects(harness.behavior.callRpc("decide", { id: "F-1", index: 0 }, { experimental_caller: { kind: "plugin", pluginId: "x" } }), /board/);
});

test("the Foreman and the CoS thread can archive and unarchive; the log names the actor", async () => {
  const { run, bb, board } = await host();
  const t = await board();
  t.state = "Done";
  t.claim = null;
  await bb.storage.kv.set("board", { nextId: 2, tickets: [t] } satisfies Board);
  for (const [threadId, who] of [["fore", "Foreman"], ["cos", "CoS"]]) {
    assert.equal((await run(["archive", "F-1"], { threadId })).exitCode, 0);
    assert.equal((await board()).state, "Archived");
    assert.equal((await run(["unarchive", "F-1"], { threadId })).exitCode, 0);
    assert.equal((await board()).state, "Done");
    assert.deepEqual((await board()).log.slice(-4).filter((e) => e.text.endsWith(who)).map((e) => e.text), [`archive by ${who}`, `unarchive by ${who}`]);
  }
});

test("evidence: only the repo's fixed check, in the repo root, unmasked; the host limit is respected", async () => {
  const repo = await realpath(await mkdtemp(join(tmpdir(), "factory-repo-")));
  const call = (command: string, exitCode: number, cwd = repo) => ({ type: "item/completed", data: { item: { type: "commandExecution", command, cwd, exitCode, status: "completed", aggregatedOutput: "ok\n" } } });
  let rows = [call("npm test", 0), call("npm test", 3)]; // newest first
  const list = async (args: { limit?: string }) => {
    assert.ok(Number(args.limit) <= 100, `events.list limit ${args.limit} is over the host max of 100`);
    return rows;
  };
  const { bb, harness } = createFakePluginHost({
    pluginId: "factory",
    settings: { checks: JSON.stringify({ [repo]: "npm test" }) },
    sdk: { threads: { send: async () => ({}), get: async () => ({ archivedAt: null, status: "idle" }), archive: async () => ({}), storageLocation: async () => ({ storageRootPath: tmpdir() }), events: { list } } },
  });
  const mk = (id: string, r: string): Ticket => ({
    id, title: "t", body: "", jira: null, repo: r, projectId: "p", state: "Build",
    claim: { station: "build", threadId: "w", since: 0, heartbeatAt: 0, nudgedAt: null },
    builderThreadId: null, rework: false, attempts: 0, handoff: "", summary: null, evidence: [], needs: null, outputs: [], log: [], parked: true,
  });
  await bb.storage.kv.set("board", { nextId: 3, tickets: [mk("F-1", repo), mk("F-2", "/no-check")] } satisfies Board);
  await bb.storage.kv.set("foremanThreadId", "fore");
  await plugin(bb);
  const run = harness.behavior.runCli;
  const ev = async (cmd: string, threadId = "w", id = "F-1") => (await run(["evidence", id, "--cmd", cmd], { threadId })).stderr ?? "";
  assert.match(await ev("npm run lint"), /only the repo check/);
  for (const masked of ["! npm test", "npm test || true", "node --test --test-name-pattern=x"]) assert.match(await ev(masked), /hides failures/);
  assert.match(await ev("npm test", "w", "F-2"), /no check command is set/);
  assert.match(await ev("npm test", "x"), /claim holder/);
  assert.equal((await run(["run", "F-1", "--", "npm", "test"], { threadId: "w" })).exitCode, 1);
  rows = [call("npm test", 0, tmpdir())];
  assert.match(await ev("npm test"), /repo root/);
  rows = [call("npm test", 0), call("npm test", 3)];
  assert.equal(await ev("npm test"), "");
  const e = (await readBoard(bb.storage.kv)).tickets[0].evidence[0];
  assert.deepEqual([e.exitCode, e.tail, e.check], [0, "ok\n", true]);
});

test("add takes a kind: default code, rejects unknown", async () => {
  const { run } = await host();
  const add = (...k: string[]) => run(["add", "x", "--repo", "/tmp", ...k], { projectId: "p" });
  assert.match((await add()).stdout ?? "", /\[code\]/);
  assert.match((await add("--kind", "research")).stdout ?? "", /\[research\]/);
  assert.notEqual((await add("--kind", "bogus")).exitCode, 0);
});

test("archive and unarchive: workers are refused on the CLI; the board RPC works; show still reads an Archived ticket", async () => {
  const { harness, run, bb, board } = await host();
  await assert.rejects(harness.behavior.callRpc("archive", { id: "F-1", archived: true }), /only a Done/);
  const t = await board();
  t.state = "Done";
  t.claim = null;
  await bb.storage.kv.set("board", { nextId: 2, tickets: [t] } satisfies Board);
  await harness.behavior.callRpc("archive", { id: "F-1", archived: true });
  assert.equal((await board()).state, "Archived");
  assert.match((await run(["show", "F-1"], {})).stdout ?? "", /F-1/);
  for (const cmd of ["archive", "unarchive"]) for (const ctx of [{}, { threadId: "w" }]) assert.match((await run([cmd, "F-1"], ctx)).stderr ?? "", /Foreman or the Chief of Staff/);
  assert.equal((await board()).state, "Archived");
  await assert.rejects(harness.behavior.callRpc("archive", { id: "F-1", archived: false }, { experimental_caller: { kind: "plugin", pluginId: "x" } }), /board/);
  await harness.behavior.callRpc("archive", { id: "F-1", archived: false });
  assert.equal((await board()).state, "Done");
});

test("a Dropped ticket archives and returns to Dropped; workers are refused", async () => {
  const { harness, run, bb, board } = await host();
  const t = await board();
  t.state = "Dropped";
  t.claim = null;
  await bb.storage.kv.set("board", { nextId: 2, tickets: [t] } satisfies Board);
  for (const ctx of [{}, { threadId: "w" }]) assert.match((await run(["archive", "F-1"], ctx)).stderr ?? "", /Foreman or the Chief of Staff/);
  await assert.rejects(harness.behavior.callRpc("archive", { id: "F-1", archived: true }, { experimental_caller: { kind: "plugin", pluginId: "x" } }), /board/);
  assert.equal((await board()).state, "Dropped");
  await harness.behavior.callRpc("archive", { id: "F-1", archived: true });
  assert.equal((await board()).state, "Archived");
  await harness.behavior.callRpc("archive", { id: "F-1", archived: false });
  assert.equal((await board()).state, "Dropped");
  // The actor line must not hide "archived from Dropped" (archivedFrom reads the newest "archived" line).
  await run(["archive", "F-1"], { threadId: "fore" });
  await run(["unarchive", "F-1"], { threadId: "fore" });
  assert.equal((await board()).state, "Dropped");
});

test("edit: refused while claimed, by the CLI and the board", async () => {
  const { harness, run, board } = await host(); // F-1 is claimed by worker "w"
  assert.match((await run(["edit", "F-1", "--title", "x"], { threadId: "fore" })).stderr ?? "", /held by/);
  await assert.rejects(harness.behavior.callRpc("edit", { id: "F-1", title: "x" }), /held by/);
  assert.equal((await board()).title, "t");
});

test("edit: validates repo and changes an unclaimed Ready ticket", async () => {
  const { harness, run, board, kv } = await host();
  const b = (await readBoard(kv));
  // Parked, so the auto-dispatch pump leaves it alone during the test.
  Object.assign(b.tickets[0], { state: "Ready", claim: null, needs: null, parked: true });
  await kv.set("board", b);
  const dir = await mkdtemp(join(tmpdir(), "factory-edit-"));
  const file = join(dir, "f");
  await writeFile(file, "");
  assert.match((await run(["edit", "F-1", "--repo", "rel/path"], { threadId: "fore" })).stderr ?? "", /absolute/);
  assert.match((await run(["edit", "F-1", "--repo", file], { threadId: "fore" })).stderr ?? "", /not a directory/);
  assert.match((await run(["edit", "F-1", "--repo", join(dir, "missing")], { threadId: "fore" })).stderr ?? "", /ENOENT/);
  const r = await run(["edit", "F-1", "--title", "New", "--jira", "DB-1", "--repo", dir], { threadId: "fore" });
  assert.equal(r.exitCode, 0, r.stderr);
  let t = await board();
  assert.deepEqual([t.title, t.jira, t.repo], ["New", "DB-1", await realpath(dir)]);
  assert.equal(t.log.at(-1)?.text, "edited: title, repo, jira by Foreman");
  assert.deepEqual(await harness.behavior.callRpc("edit", { id: "F-1", title: "New", body: "b", repo: dir, jira: "" }), { state: "Ready", notified: null });
  t = await board();
  assert.deepEqual([t.body, t.jira, t.log.at(-1)?.text], ["b", null, "edited: body, jira by board"]);
  await assert.rejects(harness.behavior.callRpc("edit", { id: "F-1", title: "New" }, { experimental_caller: { kind: "plugin", pluginId: "x" } }), /board/);
});

test("history: each change path records {at, by, field, before, after}; repo, jira and no-op edits add none", async () => {
  const { harness, run, board, kv } = await host();
  const b = (await readBoard(kv));
  Object.assign(b.tickets[0], { state: "Ready", claim: null, needs: null, parked: true, acceptance: ["a1"] });
  await kv.set("board", b);
  const cli = await run(["edit", "F-1", "--title", "T2", "--acceptance", "a1", "--acceptance", "a2", "--jira", "DB-1"], { threadId: "fore" });
  assert.equal(cli.exitCode, 0, cli.stderr);
  await harness.behavior.callRpc("edit", { id: "F-1", body: "desc", acceptance: ["a1", "a2"] }); // board; acceptance unchanged
  assert.equal((await run(["edit", "F-1", "--depends", "F-1,"], { threadId: "fore" })).exitCode, 1); // refused edits add nothing
  await harness.behavior.callRpc("set_model", { scope: "ticket", key: "F-1", stage: "verify", field: "model", value: "claude-opus-5-5" });
  await harness.behavior.callRpc("set_model", { scope: "ticket", key: "F-1", stage: "verify", field: "model", value: null });
  const t = await board();
  assert.deepEqual(t.acceptance, ["a1", "a2"]);
  assert.deepEqual(t.history?.map(({ by, field, before, after }) => [by, field, before, after]), [
    ["Foreman", "title", "t", "T2"],
    ["Foreman", "acceptance", "a1", "a1\na2"],
    ["board", "description", "", "desc"],
    ["board", "models", "verify model inherit", "verify model claude-opus-5-5"],
    ["board", "models", "verify model claude-opus-5-5", "verify model inherit"],
  ]);
  assert.ok(t.history!.every((h) => typeof h.at === "number" && h.at > 0));
  assert.equal((await run(["edit", "F-1", "--acceptance", ""], { threadId: "fore" })).exitCode, 0); // one "" clears
  assert.deepEqual([(await board()).acceptance, (await board()).history?.at(-1)?.after], [[], ""]);
});

test("needs: refused without question, why or where, and for actions outside the allow-list", async () => {
  const { run, kv } = await host();
  const b = (await readBoard(kv));
  Object.assign(b.tickets[0], { state: "Build", needs: null });
  await kv.set("board", b);
  const opt = ["--option", "A | The builder goes on. | Build"];
  const without = (flag: string) => NEEDS.filter((_, i) => NEEDS[i] !== flag && NEEDS[i - 1] !== flag);
  for (const flag of ["--question", "--why", "--where"]) {
    assert.match((await run(["needs", "F-1", ...without(flag), ...opt], { threadId: "w" })).stderr ?? "", new RegExp(`Refused.*${flag}`));
  }
  assert.match((await run(["needs", "F-1", ...NEEDS, "--question", "Not a question", ...opt], { threadId: "w" })).stderr ?? "", /--question/);
  assert.match((await run(["needs", "F-1", ...NEEDS, "--option", "A | | Build"], { threadId: "w" })).stderr ?? "", /effect/);
  assert.match((await run(["needs", "F-1", ...NEEDS, "--option", "Run it | It runs. | Build | rm-rf"], { threadId: "w" })).stderr ?? "", /action must be one of/);
  const ok = await run(["needs", "F-1", ...NEEDS, "--step", "Run `npm ci`", "--option", "Start again | A fresh builder starts. | Ready | start-ticket"], { threadId: "w" });
  assert.equal(ok.exitCode, 0, ok.stderr);
});

test("handoff and reload need the board, Foreman or CoS; handoff waits for the note, then clears the Foreman", async () => {
  const { harness, run } = await host();
  const plugin = { experimental_caller: { kind: "plugin", pluginId: "x" } } as const;
  await assert.rejects(harness.behavior.callRpc("handoff", null, plugin), /board/);
  await assert.rejects(harness.behavior.callRpc("reload", null, plugin), /board/);
  assert.deepEqual(await harness.behavior.callRpc("handoff", null), { threadId: "fore" });
  assert.deepEqual(harness.inspection.sdk.callsTo("threads.clearContext"), [[{ threadId: "fore" }]]);
  assert.match((await run(["note", "--set", Array(11).fill("x").join("\n")], { threadId: "fore" })).stderr ?? "", /more than 10 lines/);
  assert.equal((await run(["note", "--set", "watch F-2"], { threadId: "fore" })).exitCode, 0);
  assert.equal((await run(["note"], {})).stdout, "watch F-2");
});

test("planner handoff: a large planner is asked for a note; the clear waits for it; the brief comes back", async () => {
  const sent: string[] = [];
  const clears: number[] = [];
  let noteAt = 0;
  let run: ReturnType<typeof createFakePluginHost>["harness"]["behavior"]["runCli"];
  const { bb, harness } = createFakePluginHost({
    pluginId: "factory",
    sdk: {
      threads: {
        // The fake planner saves its note 300 ms after the ask, so a clear that does not wait comes first.
        send: async ({ threadId }: { threadId: string }) => {
          sent.push(threadId);
          if (threadId === "pl") setTimeout(() => void run(["note", "F-1", "--set", "chose A\nF-2 next"], { threadId: "pl" }).then(() => (noteAt = Date.now())), 300);
          return {};
        },
        get: async () => ({ archivedAt: null, status: "idle" }),
        context: async () => ({ usage: { usedTokens: 90, modelContextWindow: 100 } }),
        clearContext: async () => (clears.push(Date.now()), {}),
      },
    },
  });
  const base = { jira: null, repo: "/r", projectId: "p", builderThreadId: null, rework: false, attempts: 0, handoff: "", summary: null, evidence: [], needs: null, outputs: [], log: [] };
  const plan: Ticket = { ...base, id: "F-1", title: "Big", body: "", state: "Plan", claim: null, plannerThreadId: "pl", items: ["F-2"] };
  const item: Ticket = { ...base, id: "F-2", title: "API", body: "Goal: api", state: "Build", claim: { station: "build", threadId: "w", since: 0, heartbeatAt: Date.now(), nudgedAt: null } };
  await bb.storage.kv.set("board", { nextId: 3, tickets: [plan, item] } satisfies Board);
  await bb.storage.kv.set("foremanThreadId", "fore");
  await plugin(bb);
  run = harness.behavior.runCli;
  assert.match((await run(["note", "F-1", "--set", "x"], { threadId: "w" })).stderr ?? "", /only its planner/);
  assert.match((await run(["note", "F-1", "--set", Array(16).fill("x").join("\n")], { threadId: "pl" })).stderr ?? "", /more than 15 lines/);
  await harness.behavior.emitThreadEvent("thread.idle", { thread: { id: "pl" } } as never);
  assert.ok(sent.includes("pl"));
  assert.equal(clears.length, 1);
  assert.ok(noteAt > 0 && clears[0] >= noteAt, "the clear came before the note");
  assert.equal((await run(["note", "F-1"], {})).stdout, "chose A\nF-2 next");
  const brief = harness.inspection.registrations.instructionProvider!({ threadId: "pl" } as never) as string;
  assert.match(brief, /chose A/);
  assert.match(brief, /F-2 \[Build\] API/);
  assert.match(brief, /Goal: api/);
  assert.match((await readBoard(bb.storage.kv)).tickets[0].log.at(-1)?.text ?? "", /planner context cleared \(the thread is large\)/);
});

test("models: add --project tags the ticket; settings change only through the board RPC; the CLI reads", async () => {
  const { harness, run, bb } = await host();
  const added = await run(["add", "x", "--repo", "/tmp", "--project", "backfill-v2", "--json"], { projectId: "p" });
  assert.equal(JSON.parse(added.stdout ?? "").projectTag, "backfill-v2");
  const set = { scope: "repo", key: "r", stage: "build", field: "model", value: "claude-opus-5-5" };
  await assert.rejects(harness.behavior.callRpc("set_model", set, { experimental_caller: { kind: "plugin", pluginId: "x" } }), /board/);
  await assert.rejects(harness.behavior.callRpc("set_model", { ...set, value: "gpt-4" }), /Model must be/);
  await harness.behavior.callRpc("set_model", set);
  await harness.behavior.callRpc("set_model", { scope: "ticket", key: "F-1", stage: "build", field: "effort", value: "high" });
  const shown = JSON.parse((await run(["models", "F-1", "--json"])).stdout ?? "") as { stage: string; model: string; effort: string; from: { model: string; effort: string } }[];
  assert.deepEqual(shown.find((r) => r.stage === "build"), { stage: "build", model: "claude-opus-5-5", effort: "high", from: { model: "repo", effort: "ticket" } });
  assert.match((await run(["models", "set"])).stderr ?? "", /No ticket/);
  const stored = await bb.storage.kv.get<{ repos: Record<string, unknown> }>("modelSettings");
  assert.ok(stored?.repos.r);
});

test("dispatch passes the resolved model and effort to threads.spawn", async () => {
  const spawned: Record<string, unknown>[] = [];
  const { bb, harness } = createFakePluginHost({
    pluginId: "factory",
    sdk: {
      hosts: { list: async () => [{ id: "h", status: "connected" }] },
      projects: { list: async () => [{ id: "p", kind: "git", sources: [{ path: "/r" }] }] },
      threads: { spawn: async (a: Record<string, unknown>) => (spawned.push(a), { id: "thr_1" }), send: async () => ({}), get: async () => ({ archivedAt: null, status: "idle" }), update: async () => ({}) },
    },
  });
  const t: Ticket = {
    id: "F-1", title: "t", body: "", jira: null, repo: "/r", projectId: "p", state: "Ready", parked: true, projectTag: "backfill-v2",
    claim: null, builderThreadId: null, rework: false, attempts: 0, handoff: "", summary: null, evidence: [], needs: null, outputs: [], log: [],
  };
  await bb.storage.kv.set("board", { nextId: 2, tickets: [t] } satisfies Board);
  await bb.storage.kv.set("foremanThreadId", "fore");
  await bb.storage.kv.set("modelSettings", { ...structuredClone((await import("./lib/models.ts")).DEFAULT_MODELS), projects: { "r/backfill-v2": { build: { effort: "high" } } } });
  await plugin(bb);
  await harness.behavior.callRpc("dispatch", { id: "F-1" });
  assert.equal(spawned[0].model, "claude-sonnet-5-5");
  assert.equal(spawned[0].reasoningLevel, "high");
});

test("output viewer: files stay inside the repo; commits need a hex sha", async () => {
  const { readOutputFile, showCommit } = await import("./server.ts");
  const { execFileSync } = await import("node:child_process");
  const { mkdir, symlink } = await import("node:fs/promises");
  const base = await realpath(await mkdtemp(join(tmpdir(), "factory-view-")));
  const repo = join(base, "repo"), docs = join(base, "docs");
  await mkdir(repo); await mkdir(docs);
  await writeFile(join(base, "secret.txt"), "secret");
  await writeFile(join(docs, "F-1-a.md"), "# Title\n");
  await writeFile(join(repo, "notes.txt"), "plain");
  await symlink(join(base, "secret.txt"), join(repo, "link.txt"));
  for (const bad of ["../secret.txt", "link.txt", join(base, "secret.txt"), "/etc/hosts"]) {
    await assert.rejects(readOutputFile(repo, bad), /Refused/, bad);
  }
  await writeFile(join(repo, "big.txt"), "x".repeat(1024 * 1024 + 1));
  await assert.rejects(readOutputFile(repo, "big.txt"), /1 MB/);
  await assert.rejects(readOutputFile(repo, join(docs, "F-1-a.md")), /Refused/); // the old docs folder is no longer readable
  await writeFile(join(repo, "a.md"), "# Title\n");
  assert.deepEqual(await readOutputFile(repo, "a.md"), { title: "a.md", format: "markdown", text: "# Title\n" });
  assert.equal((await readOutputFile(repo, "notes.txt")).format, "text");

  for (const bad of ["abc", "--output=/tmp/x", "zzzzzzz", "HEAD", "a".repeat(41)]) await assert.rejects(showCommit(repo, bad), /Refused/, bad);
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...a], { cwd: repo, encoding: "utf8" }).trim();
  git("init", "-q"); git("add", "notes.txt"); git("commit", "-qm", "add notes");
  const v = await showCommit(repo, git("rev-parse", "HEAD"));
  assert.match(v.text, /add notes/);
  assert.match(v.text, /notes\.txt \| 1 \+/);
  assert.match(v.text, /\+plain/);
});

test("deps: add --depends, edit refuses a cycle, dispatch refuses a blocked ticket, graph prints a tree", async () => {
  const { run, kv } = await host();
  const b = (await readBoard(kv));
  Object.assign(b.tickets[0], { state: "Ready", claim: null, needs: null, parked: true });
  await kv.set("board", b);
  assert.match((await run(["add", "x", "--repo", "/tmp", "--depends", "F-9"], { projectId: "p" })).stderr ?? "", /no ticket F-9/);
  const a = await run(["add", "x", "--repo", "/tmp", "--depends", "f-1", "--json"], { projectId: "p" });
  const id = JSON.parse(a.stdout!).id as string;
  assert.match((await run(["edit", "F-1", "--depends", id], { threadId: "fore" })).stderr ?? "", new RegExp(`cycle F-1 -> ${id} -> F-1`));
  assert.match((await run(["edit", "F-1", "--depends", "F-1"], { threadId: "fore" })).stderr ?? "", /itself/);
  assert.match((await run(["dispatch", id], { threadId: "fore" })).stderr ?? "", /blocked by F-1/);
  assert.match((await run(["list"], {})).stdout ?? "", /blocked by F-1/);
  assert.match((await run(["graph", id], {})).stdout ?? "", new RegExp(`\\[ \\] ${id} Ready\\n  \\[ \\] F-1 Ready`));
  const bad = await run(["batch", "--item", '{"key":"a","title":"A","repo":"/tmp"}', "--item", '{"key":"b","title":"B","repo":"/tmp","dependsOn":["b"]}'], { projectId: "p" });
  assert.match(bad.stderr ?? "", /itself/);
  const before = (await readBoard(kv)).tickets.length;
  const good = await run(["batch", "--item", '{"key":"a","title":"A","repo":"/tmp","dependsOn":["F-1"]}', "--item", '{"key":"b","title":"B","repo":"/tmp","dependsOn":["a"]}', "--json"], { projectId: "p" });
  assert.equal(good.exitCode, 0, good.stderr);
  const ids = JSON.parse(good.stdout!);
  assert.deepEqual((await readBoard(kv)).tickets.slice(before).map((t) => [t.id, t.dependsOn]), [[ids.a, ["F-1"]], [ids.b, [ids.a]]]);
});

test("build submit: the plugin's own repo builds first (fail -> rework); other repos skip the build", async () => {
  const { chmod } = await import("node:fs/promises");
  const { dirname } = await import("node:path");
  const dir = await realpath(await mkdtemp(join(tmpdir(), "factory-bb-")));
  const fake = join(dir, "bb"), calls = join(dir, "calls");
  await writeFile(fake, `#!/bin/sh\necho "$@" >> ${calls}\n[ -f ${dir}/fail ] && { echo "TS2322 boom"; exit 1; }\nexit 0\n`);
  await chmod(fake, 0o755);
  process.env.BB_CLI = fake;
  const own = dirname(import.meta.dirname!);
  const ev = { id: "e1", threadId: "w", station: "build", command: "c", exitCode: 0, sha: "s", logPath: "l", logHash: "h", tail: "", at: 1, check: true };
  const mk = (id: string, repo: string): Ticket => ({
    id, title: "t", body: "", jira: null, repo, projectId: "p", state: "Build",
    claim: { station: "build", threadId: "w", since: 0, heartbeatAt: 0, nudgedAt: null },
    builderThreadId: null, rework: false, attempts: 0, handoff: "", summary: null, evidence: [ev as never], needs: null, outputs: [], log: [], parked: true,
  });
  const { bb, harness } = createFakePluginHost({ pluginId: "factory", sdk: { plugins: { reload: async () => ({}) }, threads: { send: async () => ({}), get: async () => ({ archivedAt: null, status: "idle" }), archive: async () => ({}) } } });
  await bb.storage.kv.set("board", { nextId: 4, tickets: [mk("F-1", own), mk("F-2", own), mk("F-3", "/other")] } satisfies Board);
  await bb.storage.kv.set("foremanThreadId", "fore");
  await plugin(bb);
  const run = harness.behavior.runCli;
  const sub = (id: string) => run(["submit", id, "--note", "n", "--headline", "Done: x"], { threadId: "w" });
  const tk = async (id: string) => (await readBoard(bb.storage.kv)).tickets.find((t) => t.id === id)!;
  const built = async () => (await import("node:fs/promises")).readFile(calls, "utf8").catch(() => "");

  assert.equal((await sub("F-3")).exitCode, 0);
  assert.equal(await built(), "");
  assert.equal((await tk("F-3")).state, "Verify");

  await writeFile(join(dir, "fail"), "");
  const bad = await sub("F-1");
  assert.equal(bad.exitCode, 1);
  assert.match(bad.stderr ?? "", /TS2322 boom/);
  const f = await tk("F-1");
  assert.deepEqual([f.state, f.rework, f.claim], ["Ready", true, null]);
  assert.match(f.handoff, /TS2322 boom/);

  await (await import("node:fs/promises")).rm(join(dir, "fail"));
  assert.equal((await sub("F-2")).exitCode, 0);
  assert.match(await built(), /plugin build/);
  const g = await tk("F-2");
  assert.equal(g.state, "Verify");
  assert.ok(g.log.some((l) => l.text === "reload queued for verify"));
});

test("add --kind plan starts in Plan, with no Jira key", async () => {
  const { run, kv } = await host();
  const a = await run(["add", "plan it", "--repo", "/tmp", "--kind", "plan", "--json"], { projectId: "p" });
  assert.equal(a.exitCode, 0, a.stderr);
  const id = JSON.parse(a.stdout!).id as string;
  const t = (await readBoard(kv)).tickets.find((x) => x.id === id)!;
  assert.deepEqual([t.state, t.jira], ["Plan", null]);
});

test("own-repo build pass: reload is queued, and no verifier spawns before it", async () => {
  const { chmod } = await import("node:fs/promises");
  const { dirname } = await import("node:path");
  const dir = await realpath(await mkdtemp(join(tmpdir(), "factory-bb-")));
  const fake = join(dir, "bb");
  await writeFile(fake, "#!/bin/sh\nexit 0\n");
  await chmod(fake, 0o755);
  const saved = process.env.BB_CLI;
  process.env.BB_CLI = fake;
  try {
    const own = dirname(import.meta.dirname!);
    const ev = { id: "e1", threadId: "w", station: "build", command: "c", exitCode: 0, sha: "s", logPath: "l", logHash: "h", tail: "", at: 1, check: true };
    const t: Ticket = {
      id: "F-1", title: "t", body: "", jira: null, repo: own, projectId: "p", state: "Build",
      claim: { station: "build", threadId: "w", since: 0, heartbeatAt: 0, nudgedAt: null },
      builderThreadId: null, rework: false, attempts: 0, handoff: "", summary: null, evidence: [ev as never], needs: null, outputs: [], log: [],
    };
    const { bb, harness } = createFakePluginHost({
      pluginId: "factory",
      sdk: {
        plugins: { reload: async () => ({}) },
        hosts: { list: async () => [{ id: "h", status: "connected" }] },
        projects: { list: async () => [{ id: "p", kind: "personal", sources: [{ path: own }] }] },
        threads: { spawn: async () => ({ id: "v" }), send: async () => ({}), get: async () => ({ archivedAt: null, status: "idle" }), archive: async () => ({}) },
      },
    });
    await bb.storage.kv.set("board", { nextId: 2, tickets: [t] } satisfies Board);
    await bb.storage.kv.set("foremanThreadId", "fore");
    await plugin(bb);
    const r = await harness.behavior.runCli(["submit", "F-1", "--note", "n", "--headline", "Done: x"], { threadId: "w" });
    assert.equal(r.exitCode, 0, r.stderr);
    await new Promise((x) => setTimeout(x, 700)); // reloadSoon waits 500 ms
    assert.equal(harness.inspection.sdk.callsTo("plugins.reload").length, 1);
    assert.equal(harness.inspection.sdk.callsTo("threads.spawn").length, 0);
    const g = (await readBoard(bb.storage.kv)).tickets[0];
    assert.deepEqual([g.state, g.claim], ["Verify", null]);
    assert.ok(g.log.some((l) => l.text === "reload queued for verify"));
  } finally {
    if (saved === undefined) delete process.env.BB_CLI; else process.env.BB_CLI = saved;
  }
});

test("isDirty: any untracked file is dirty, also under bb-plugin-factory/*/docs", async () => {
  const repo = await realpath(await mkdtemp(join(tmpdir(), "factory-dirty-")));
  const sh = (a: string[]) => execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: repo });
  sh(["init", "-q"]);
  sh(["commit", "-q", "--allow-empty", "-m", "init"]);
  await mkdir(join(repo, "bb-plugin-factory/x/docs"), { recursive: true });
  assert.equal(await isDirty(repo), false);
  await writeFile(join(repo, "bb-plugin-factory/x/docs/F-1-r.md"), "doc");
  assert.equal(await isDirty(repo), true);
});

test("stall service: an idle worker past the nudge grace is parked and its thread archived, not deleted", async () => {
  const { bb, harness } = createFakePluginHost({
    pluginId: "factory",
    sdk: { threads: { send: async () => ({}), get: async () => ({ archivedAt: null, status: "idle" }), archive: async () => ({}), interactions: { list: async () => [] }, events: { list: async () => [] } } },
  });
  const t: Ticket = {
    id: "F-1", title: "t", body: "", jira: null, repo: "/r", projectId: "p", state: "Build",
    claim: { station: "build", threadId: "w", since: 0, heartbeatAt: 0, nudgedAt: 1, checkedAt: 1 },
    builderThreadId: "w", rework: false, attempts: 0, handoff: "", summary: null, evidence: [], needs: null, outputs: [], log: [],
  };
  await bb.storage.kv.set("board", { nextId: 2, tickets: [t] } satisfies Board);
  await bb.storage.kv.set("foremanThreadId", "fore");
  await plugin(bb);
  const { controller, done } = harness.runService("stall-ladder");
  for (let i = 0; i < 100 && harness.inspection.sdk.callsTo("threads.archive").length === 0; i++) await new Promise((r) => setTimeout(r, 10));
  controller.abort();
  await done;
  const after = (await readBoard(bb.storage.kv)).tickets[0];
  assert.equal(after.state, "Ready");
  assert.equal(after.parked, true);
  assert.deepEqual(harness.inspection.sdk.callsTo("threads.archive"), [[{ threadId: "w" }]]);
  assert.equal(harness.inspection.sdk.callsTo("threads.delete").length, 0);
});

test("move and priority: workers refused; move refuses a held ticket except to Dropped, which archives the worker", async () => {
  const archived: string[] = [];
  const { harness, run, board } = await host(archived);
  for (const argv of [["move", "F-1", "--to", "Ready"], ["priority", "F-1", "--first"]]) {
    for (const ctx of [{}, { threadId: "w" }]) assert.match((await run(argv, ctx)).stderr ?? "", /Refused: only the Factory board, the Foreman or the Chief of Staff/);
  }
  assert.match((await run(["move", "F-1", "--to", "Ready"], { threadId: "fore" })).stderr ?? "", /held by a worker/);
  assert.match((await run(["move", "F-1", "--to", "Done"], { threadId: "fore" })).stderr ?? "", /Usage/);
  const d = await run(["move", "F-1", "--to", "Dropped"], { threadId: "cos" });
  assert.equal(d.exitCode, 0, d.stderr);
  assert.deepEqual([(await board()).state, (await board()).claim, (await board()).log.at(-1)?.text], ["Dropped", null, "moved Needs human -> Dropped by CoS"]);
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(archived.includes("w"), JSON.stringify(archived));
  assert.deepEqual(await harness.behavior.callRpc("move", { id: "F-1", to: "Ready" }), { state: "Ready" });
  assert.equal((await board()).log.at(-1)?.text, "moved Dropped -> Ready by board");
  // Ready auto-dispatches at once, so F-1 is in Build now; the board actor passes and the Ready check refuses.
  await assert.rejects(harness.behavior.callRpc("priority", { id: "F-1", before: null }), /Ready tickets only/);
  assert.match((await run(["priority", "F-1", "--before", "F-9"], { threadId: "fore" })).stderr ?? "", /No ticket F-9/);
});

test("draft: CLI is planner only and resolves repos; edit_draft and mark_ready are board RPCs, refused for plugins", async () => {
  const { harness, run, board, kv } = await host();
  const b = await readBoard(kv);
  Object.assign(b.tickets[0], { state: "Plan", kind: "plan", claim: null, needs: null, parked: true, plannerThreadId: "pl" });
  await kv.set("board", b);
  const dir = await mkdtemp(join(tmpdir(), "factory-draft-"));
  const body = "## Goal\nA.\n## Steps\n1. A.\n## Acceptance checks\nTests pass.";
  const item = JSON.stringify({ key: "a", title: "A", kind: "doc", repo: dir, body });
  for (const ctx of [{}, { threadId: "w" }, { threadId: "fore" }]) assert.match((await run(["draft", "F-1", "--item", item], ctx)).stderr ?? "", /only its planner/);
  assert.match((await run(["draft", "F-1", "--item", JSON.stringify({ key: "a", title: "A", kind: "doc", repo: dir, body: "Goal: x" })], { threadId: "pl" })).stderr ?? "", /Steps, Acceptance checks/);
  const r = await run(["draft", "F-1", "--item", item], { threadId: "pl" });
  assert.equal(r.exitCode, 0, r.stderr);
  assert.equal((await board()).drafts![0].repo, await realpath(dir));
  const plugin = { experimental_caller: { kind: "plugin", pluginId: "x" } } as const;
  await assert.rejects(harness.behavior.callRpc("edit_draft", { id: "F-1", key: "a", title: "B" }, plugin), /Refused: only the Factory board/);
  await assert.rejects(harness.behavior.callRpc("mark_ready", { id: "F-1" }, plugin), /Refused: only the Factory board/);
  assert.deepEqual(await harness.behavior.callRpc("edit_draft", { id: "F-1", key: "a", title: "B" }), { ok: true });
  assert.deepEqual(await harness.behavior.callRpc("mark_ready", { id: "F-1" }), { ids: ["F-2"] });
  const after = await readBoard(kv);
  assert.deepEqual(after.tickets[0].items, ["F-2"]);
  assert.equal(after.tickets[1].title, "B");
  assert.equal(after.tickets[1].kind, "doc");
});

test("mark_ready with a key marks one draft; refused for plugins; without a key marks all", async () => {
  const { harness, kv } = await host();
  const b = await readBoard(kv);
  const body = "## Goal\nA.\n## Steps\n1. A.\n## Acceptance checks\nTests pass.";
  const dr = (key: string, dependsOn?: string[]) => ({ key, title: key.toUpperCase(), kind: "doc" as const, repo: "/r", body, ...(dependsOn ? { dependsOn } : {}) });
  Object.assign(b.tickets[0], { state: "Plan", kind: "plan", claim: null, needs: null, parked: true, plannerThreadId: "pl", drafts: [dr("a"), dr("b", ["a"]), dr("c")] });
  await kv.set("board", b);
  const plugin = { experimental_caller: { kind: "plugin", pluginId: "x" } } as const;
  await assert.rejects(harness.behavior.callRpc("mark_ready", { id: "F-1", key: "a" }, plugin), /Refused: only the Factory board/);
  await assert.rejects(harness.behavior.callRpc("mark_ready", { id: "F-1", key: "b" }), /Mark a ready first/);
  assert.equal((await readBoard(kv)).tickets.length, 1);
  assert.deepEqual(await harness.behavior.callRpc("mark_ready", { id: "F-1", key: "a" }), { ids: ["F-2"] });
  let after = await readBoard(kv);
  assert.equal(after.tickets.length, 2);
  assert.deepEqual(after.tickets[0].drafts!.map((d) => [d.key, d.dependsOn]), [["b", ["F-2"]], ["c", undefined]]);
  assert.deepEqual(await harness.behavior.callRpc("mark_ready", { id: "F-1" }), { ids: ["F-3", "F-4"] });
  after = await readBoard(kv);
  assert.deepEqual([after.tickets.length, after.tickets[0].drafts, after.tickets[0].items], [4, [], ["F-2", "F-3", "F-4"]]);
  assert.deepEqual(after.tickets[2].dependsOn, ["F-2"]);
});

test("ask and answer CLI: the question reaches the planner, the answer reaches the claim holder", async () => {
  const sent: { threadId: string; input: unknown }[] = [];
  const { bb, harness } = createFakePluginHost({
    pluginId: "factory",
    sdk: { threads: { send: async (m: { threadId: string; input: unknown }) => (sent.push(m), {}), get: async () => ({ archivedAt: null, status: "idle" }) } },
  });
  const base = { jira: null, repo: "/r", projectId: "p", builderThreadId: null, rework: false, attempts: 0, handoff: "", summary: null, evidence: [], needs: null, outputs: [], log: [] };
  const plan: Ticket = { ...base, id: "F-1", title: "Big", body: "", state: "Plan", claim: null, plannerThreadId: "pl", items: ["F-2"] };
  const item: Ticket = { ...base, id: "F-2", title: "API", body: "", state: "Build", claim: { station: "build", threadId: "w", since: 0, heartbeatAt: Date.now(), nudgedAt: null } };
  await bb.storage.kv.set("board", { nextId: 3, tickets: [plan, item] } satisfies Board);
  await bb.storage.kv.set("foremanThreadId", "fore");
  await plugin(bb);
  const run = harness.behavior.runCli;
  const to = (id: string) => sent.filter((m) => m.threadId === id).map((m) => JSON.stringify(m.input)).join("\n");
  const a = await run(["ask", "F-2", "--question", "Which file?", "--why", "Two fit."], { threadId: "w" });
  assert.equal(a.exitCode, 0, a.stderr);
  assert.match(to("pl"), /Worker question on F-2: Which file\?/);
  assert.match((await run(["answer", "F-2", "--text", "a.ts"], { threadId: "w" })).stderr ?? "", /only its planner/);
  const r = await run(["answer", "F-2", "--text", "a.ts"], { threadId: "pl" });
  assert.equal(r.exitCode, 0, r.stderr);
  assert.match(to("w"), /Planner answer on F-2: a.ts/);
  const card = ["--kind", "decide", "--question", "Push to main?", "--why", "Outward-facing.", "--where", "Code done.", "--option", "Go on | Keep building. | Build", "--headline", "To do: decide on push"];
  assert.match((await run(["needs", "F-2", ...card], { threadId: "x" })).stderr ?? "", /only the thread that holds the claim/);
  const e = await run(["needs", "F-2", ...card], { threadId: "pl" });
  assert.equal(e.exitCode, 0, e.stderr);
  assert.match((await run(["answer", "F-2", "--text", "yes"], { threadId: "pl" })).stderr ?? "", /Needs human/);
});

test("start_now: board RPC only (plugins refused); refused while blocked", async () => {
  const { harness, kv } = await host();
  const b = await readBoard(kv);
  const mk = (id: string, dependsOn?: string[]): Ticket => ({ ...b.tickets[0], id, state: "Ready", claim: null, needs: null, parked: true, log: [], ...(dependsOn ? { dependsOn } : {}) });
  await kv.set("board", { nextId: 4, tickets: [b.tickets[0], mk("F-2", ["F-1"]), mk("F-3")] } satisfies Board);
  await assert.rejects(harness.behavior.callRpc("start_now", { id: "F-3" }, { experimental_caller: { kind: "plugin", pluginId: "x" } }), /board/);
  await assert.rejects(harness.behavior.callRpc("start_now", { id: "F-2" }), /Blocked by F-1/);
  assert.deepEqual(await harness.behavior.callRpc("start_now", { id: "F-3" }), { ok: true });
  const after = await readBoard(kv);
  assert.equal(after.tickets[0].id, "F-3");
  assert.equal(after.tickets[0].log.find((l) => l.text === "start now by board")?.text, "start now by board");
});

test("chat RPC: the board's message reaches the claim holder and is logged; refused for agents and when nothing holds the ticket", async () => {
  const sent: { threadId: string; input: unknown }[] = [];
  const { bb, harness } = createFakePluginHost({
    pluginId: "factory",
    sdk: { threads: { send: async (m: { threadId: string; input: unknown }) => (sent.push(m), {}), get: async () => ({ archivedAt: null, status: "idle" }) } },
  });
  const base = { jira: null, repo: "/r", projectId: "p", builderThreadId: null, rework: false, attempts: 0, handoff: "", summary: null, evidence: [], needs: null, outputs: [], log: [] };
  const held: Ticket = { ...base, id: "F-1", title: "A", body: "", state: "Build", claim: { station: "build", threadId: "w", since: 0, heartbeatAt: Date.now(), nudgedAt: null } };
  const free: Ticket = { ...base, id: "F-2", title: "B", body: "", state: "Ready", claim: null, parked: true };
  await bb.storage.kv.set("board", { nextId: 3, tickets: [held, free] } satisfies Board);
  await plugin(bb);
  const call = harness.behavior.callRpc;
  await assert.rejects(call("chat", { id: "F-1", to: "worker", text: "hi" }, { experimental_caller: { kind: "plugin", pluginId: "x" } }), /only the Factory board/);
  await assert.rejects(call("chat", { id: "F-2", to: "worker", text: "hi" }), /no worker holds/);
  assert.deepEqual(await call("chat", { id: "F-1", to: "worker", text: "Use the helper." }), { threadId: "w" });
  assert.match(JSON.stringify(sent.find((m) => m.threadId === "w")?.input), /Message from the human \(Factory board\) on F-1:\\nUse the helper\./);
  assert.equal((await readBoard(bb.storage.kv)).tickets[0].log.at(-1)?.text, "human to build worker: Use the helper.");
});

test("edit notify: the board's direct edit sends the diff to the planner when checked, not when unchecked; refused while claimed", async () => {
  const sent: { threadId: string; input: unknown }[] = [];
  const { bb, harness } = createFakePluginHost({
    pluginId: "factory",
    sdk: { threads: { send: async (m: { threadId: string; input: unknown }) => (sent.push(m), {}), get: async () => ({ archivedAt: null, status: "idle" }) } },
  });
  const base = { jira: null, repo: "/r", projectId: "p", builderThreadId: null, rework: false, attempts: 0, handoff: "", summary: null, evidence: [], needs: null, outputs: [], log: [] };
  const plan: Ticket = { ...base, id: "F-1", title: "P", body: "", kind: "plan", state: "Plan", claim: null, plannerThreadId: "pl", items: ["F-2", "F-3"] };
  const item: Ticket = { ...base, id: "F-2", title: "A", body: "", state: "Ready", claim: null, planId: "F-1", acceptance: ["x"] };
  const held: Ticket = { ...item, id: "F-3", state: "Build", claim: { station: "build", threadId: "w", since: 0, heartbeatAt: Date.now(), nudgedAt: null } };
  await bb.storage.kv.set("board", { nextId: 4, tickets: [plan, item, held] } satisfies Board);
  await plugin(bb);
  const call = harness.behavior.callRpc;
  assert.deepEqual(await call("edit", { id: "F-2", title: "A2", acceptance: ["x", "y"], notify: true }), { state: "Ready", notified: "pl" });
  const msg = JSON.stringify(sent.find((m) => m.threadId === "pl")?.input);
  assert.match(msg, /edited F-2 directly/);
  assert.match(msg, /title:\\n- A\\n\+ A2/);
  assert.match(msg, /acceptance:\\n- x\\n\+ x\\n\+ y/);
  sent.length = 0;
  assert.deepEqual(await call("edit", { id: "F-2", title: "A3", notify: false }), { state: "Ready", notified: null });
  assert.equal(sent.length, 0);
  await assert.rejects(call("edit", { id: "F-3", title: "B", notify: true }), /held by/);
  assert.equal(sent.length, 0);
  const t = (await readBoard(bb.storage.kv)).tickets.find((x) => x.id === "F-2")!;
  assert.deepEqual(t.history?.map((h) => [h.by, h.field]), [["board", "title"], ["board", "acceptance"], ["board", "title"]]);
});

test("propose-edit: worker refused; planner proposes; only the board applies, all parts at once", async () => {
  const sent: string[] = [];
  const { bb, harness } = createFakePluginHost({
    pluginId: "factory",
    sdk: { threads: { send: async ({ threadId }: { threadId: string }) => void sent.push(threadId), get: async () => ({ archivedAt: null, status: "idle" }), archive: async () => ({}) } },
  });
  const base = { body: "", jira: null, repo: "/r", projectId: "p", builderThreadId: null, rework: false, attempts: 0, handoff: "", summary: null, evidence: [], needs: null, outputs: [], log: [] };
  const plan: Ticket = { ...base, id: "F-1", title: "P", state: "Plan", claim: null, plannerThreadId: "pl", items: ["F-2", "F-3"] };
  const a: Ticket = { ...base, id: "F-2", title: "A", state: "Ready", claim: null, planId: "F-1", parked: true };
  const c: Ticket = { ...base, id: "F-3", title: "C", state: "Build", planId: "F-1", claim: { station: "build", threadId: "w", since: 0, heartbeatAt: 0, nudgedAt: null } };
  await bb.storage.kv.set("board", { nextId: 4, tickets: [plan, a, c] } satisfies Board);
  await plugin(bb);
  const run = harness.behavior.runCli;
  const args = ["propose-edit", "F-1", "--part", JSON.stringify({ id: "F-2", title: "A2" }), "--note", "rename"];
  assert.match((await run(args, { threadId: "w" })).stderr ?? "", /only a planner/);
  assert.match((await run(args, {})).stderr ?? "", /only a planner/);
  const r = await run(args, { threadId: "pl" });
  assert.equal(r.exitCode, 0, r.stderr);
  await assert.rejects(harness.behavior.callRpc("proposal", { id: "F-1", proposalId: "E-1", apply: true }, { experimental_caller: { kind: "plugin", pluginId: "x" } }), /Refused: only the Factory board/);
  assert.deepEqual(await harness.behavior.callRpc("proposal", { id: "F-1", proposalId: "E-1", apply: true }), { ok: true });
  const tickets = (await readBoard(bb.storage.kv)).tickets;
  assert.equal(tickets[1].title, "A2");
  assert.deepEqual(tickets[1].history?.map((h) => [h.by, h.approvedBy]), [["planner", "board"]]);
  assert.deepEqual(tickets[0].proposals, []);
  assert.ok(sent.includes("pl"), "the planner hears the outcome");
});

test("plan approval with a planner logs the actor and -> Plan with the tracked items", async () => {
  const { run, bb, kv } = await host();
  const b = await readBoard(kv);
  const t = b.tickets[0];
  Object.assign(t, { kind: "plan", plannerThreadId: "pl", plan: [{ title: "A", kind: "code", repo: "/r", acceptance: "ok" }] });
  t.needs!.options[0].to = "Done";
  await bb.storage.kv.set("board", { nextId: b.nextId, tickets: [t] } satisfies Board);
  const d = await run(["decide", "F-1", "1"], { threadId: "cos" });
  assert.equal(d.exitCode, 0, d.stderr);
  const log = (await readBoard(kv)).tickets[0].log.map((l) => l.text);
  assert.equal(log.at(-1), 'CoS chose "A" -> Plan (tracking F-2)');
  assert.ok(!log.some((l) => /human chose|decided /.test(l)));
});

test("design: set and read a project URL; workers and non-https refused; show prints the ticket link first, else the project URL", async () => {
  const { run, kv, board } = await host();
  const tag = "r"; // repo "/r" -> tag r
  assert.match((await run(["design", tag], { threadId: "w" })).stdout ?? "", /No design doc for r/);
  assert.match((await run(["design", tag, "--set", "https://doc"], { threadId: "w" })).stderr ?? "", /Refused: only the Factory board, the Foreman or the Chief of Staff/);
  assert.match((await run(["design", tag, "--set", "http://doc"], { threadId: "fore" })).stderr ?? "", /must start with https:\/\//);
  const set = await run(["design", tag, "--set", "https://doc"], { threadId: "fore" });
  assert.equal(set.exitCode, 0, set.stderr);
  assert.equal((await run(["design", tag], { threadId: "w" })).stdout, "https://doc");
  assert.deepEqual(await kv.get("designDocs"), { r: "https://doc" });
  assert.match((await run(["show", "F-1"], {})).stdout ?? "", /^Design: https:\/\/doc$/m);
  // A planner of an open Plan ticket in that repo tag may set it; for another tag it is refused.
  const b = await readBoard(kv);
  b.tickets.push({ ...b.tickets[0], id: "F-2", state: "Plan", kind: "plan", claim: null, needs: null, plannerThreadId: "pl" });
  b.tickets[0].design = "https://doc#f-1";
  await kv.set("board", { ...b, nextId: 3 });
  assert.equal((await run(["design", tag, "--set", "https://doc2"], { threadId: "pl" })).exitCode, 0);
  assert.match((await run(["design", "other", "--set", "https://doc2"], { threadId: "pl" })).stderr ?? "", /Refused/);
  assert.equal((await board()).design, "https://doc#f-1");
  assert.match((await run(["show", "F-1"], {})).stdout ?? "", /^Design: https:\/\/doc#f-1$/m);
  assert.match((await run(["show", "F-2"], {})).stdout ?? "", /^Design: https:\/\/doc2$/m);
});
