// CLI vs board: human-only actions work only through the board RPC.
import { test } from "node:test";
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
  return { harness, run, board: async () => (await bb.storage.kv.get<Board>("board"))!.tickets[0] };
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
