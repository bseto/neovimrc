// CLI vs board: human-only actions work only through the board RPC.
import { test } from "node:test";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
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
  return { harness, run, bb, board: async () => (await bb.storage.kv.get<Board>("board"))!.tickets[0] };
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

test("evidence finds the worker's own tool call; refuses when none matches", async () => {
  const call = (command: string, exitCode: number) => ({ type: "item/completed", data: { item: { type: "commandExecution", command, cwd: tmpdir(), exitCode, status: "completed", aggregatedOutput: "ok\n" } } });
  const { bb, harness } = createFakePluginHost({
    pluginId: "factory",
    sdk: { threads: { send: async () => ({}), get: async () => ({ archivedAt: null, status: "idle" }), archive: async () => ({}), storageLocation: async () => ({ storageRootPath: tmpdir() }), events: { list: async () => [call("npm test", 3), call("npm test", 0)].reverse() } } },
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
  assert.match((await run(["evidence", "F-1", "--cmd", "npm run lint"], { threadId: "w" })).stderr ?? "", /no finished tool call/);
  assert.match((await run(["evidence", "F-1", "--cmd", "npm test"], { threadId: "x" })).stderr ?? "", /claim holder/);
  assert.equal((await run(["run", "F-1", "--", "npm", "test"], { threadId: "w" })).exitCode, 1);
  const ok = await run(["evidence", "F-1", "--cmd", "npm test"], { threadId: "w" });
  assert.equal(ok.exitCode, 0, ok.stderr);
  const e = (await bb.storage.kv.get<Board>("board"))!.tickets[0].evidence[0];
  assert.equal(e.exitCode, 0);
  assert.equal(e.tail, "ok\n");
});

test("add takes a kind: default code, rejects unknown", async () => {
  const { run } = await host();
  const add = (...k: string[]) => run(["add", "x", "--repo", "/tmp", ...k], { projectId: "p" });
  assert.match((await add()).stdout ?? "", /\[code\]/);
  assert.match((await add("--kind", "research")).stdout ?? "", /\[research\]/);
  assert.notEqual((await add("--kind", "bogus")).exitCode, 0);
});

test("archive and unarchive work from the CLI and the board; show still reads an Archived ticket", async () => {
  const { harness, run, bb, board } = await host();
  assert.match((await run(["archive", "F-1"], {})).stderr ?? "", /only a Done/);
  const t = await board();
  t.state = "Done";
  t.claim = null;
  await bb.storage.kv.set("board", { nextId: 2, tickets: [t] } satisfies Board);
  await harness.behavior.callRpc("archive", { id: "F-1", archived: true });
  assert.equal((await board()).state, "Archived");
  assert.match((await run(["show", "F-1"], {})).stdout ?? "", /F-1/);
  assert.equal((await run(["unarchive", "F-1"], {})).exitCode, 0);
  assert.equal((await board()).state, "Done");
});
