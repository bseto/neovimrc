// CLI vs board: human-only actions work only through the board RPC.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin from "./server.ts";
import type { Board, Ticket } from "./lib/factory.ts";

async function host() {
  const { bb, harness } = createFakePluginHost({
    pluginId: "factory",
    sdk: { threads: { send: async () => ({}), get: async () => ({ archivedAt: null, status: "idle" }), archive: async () => ({}) } },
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
  const needs = await run(["needs", "F-1", "--kind", "decide", "--ask", "A or B?", "--option", "A:Build", "--next", "n", "--headline", "Waiting on user: A or B"], { threadId: "w" });
  assert.equal(needs.exitCode, 0, needs.stderr);
  return { harness, run, kv: bb.storage.kv, board: async () => (await bb.storage.kv.get<Board>("board"))!.tickets[0] };
}

test("CLI decide and mark are refused with no thread id and from the Foreman", async () => {
  const { run, board } = await host();
  for (const ctx of [{}, { threadId: "fore" }, { threadId: "w" }]) {
    const d = await run(["decide", "F-1", "1"], ctx);
    assert.equal(d.exitCode, 1);
    assert.match(d.stderr ?? "", /Factory board/);
    assert.match((await run(["mark", "F-1", "1"], ctx)).stderr ?? "", /Factory board/);
    assert.match((await run(["foreman", "--clear"], ctx)).stderr ?? "", /Factory board/);
  }
  assert.equal((await board()).state, "Needs human");
});

test("board RPC decide works; Drop goes to Dropped", async () => {
  const { harness, board } = await host();
  assert.deepEqual(await harness.behavior.callRpc("decide", { id: "F-1", index: 1 }), { state: "Dropped" });
  assert.equal((await board()).claim, null);
  await new Promise((r) => setTimeout(r, 20)); // the archive runs after the reply
  assert.deepEqual(harness.inspection.sdk.callsTo("threads.archive"), [[{ threadId: "w" }]]);
  await assert.rejects(harness.behavior.callRpc("decide", { id: "F-1", index: 0 }, { experimental_caller: { kind: "plugin", pluginId: "x" } }), /board/);
});

test("edit: refused while claimed, by the CLI and the board", async () => {
  const { harness, run, board } = await host(); // F-1 is claimed by worker "w"
  assert.match((await run(["edit", "F-1", "--title", "x"], { threadId: "fore" })).stderr ?? "", /held by/);
  await assert.rejects(harness.behavior.callRpc("edit", { id: "F-1", title: "x" }), /held by/);
  assert.equal((await board()).title, "t");
});

test("edit: validates repo and changes an unclaimed Ready ticket", async () => {
  const { harness, run, board, kv } = await host();
  const b = (await kv.get<Board>("board"))!;
  // Parked, so the auto-dispatch pump leaves it alone during the test.
  Object.assign(b.tickets[0], { state: "Ready", claim: null, needs: null, parked: true });
  await kv.set("board", b);
  const dir = await mkdtemp(join(tmpdir(), "factory-edit-"));
  const file = join(dir, "f");
  await writeFile(file, "");
  assert.match((await run(["edit", "F-1", "--repo", "rel/path"], {})).stderr ?? "", /absolute/);
  assert.match((await run(["edit", "F-1", "--repo", file], {})).stderr ?? "", /not a directory/);
  assert.match((await run(["edit", "F-1", "--repo", join(dir, "missing")], {})).stderr ?? "", /ENOENT/);
  const r = await run(["edit", "F-1", "--title", "New", "--jira", "DB-1", "--repo", dir], { threadId: "fore" });
  assert.equal(r.exitCode, 0, r.stderr);
  let t = await board();
  assert.deepEqual([t.title, t.jira, t.repo], ["New", "DB-1", await realpath(dir)]);
  assert.equal(t.log.at(-1)?.text, "edited: title, repo, jira");
  assert.deepEqual(await harness.behavior.callRpc("edit", { id: "F-1", title: "New", body: "b", repo: dir, jira: "" }), { state: "Ready" });
  t = await board();
  assert.deepEqual([t.body, t.jira, t.log.at(-1)?.text], ["b", null, "edited: body, jira"]);
  await assert.rejects(harness.behavior.callRpc("edit", { id: "F-1", title: "New" }, { experimental_caller: { kind: "plugin", pluginId: "x" } }), /board/);
});
