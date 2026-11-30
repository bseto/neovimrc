// CLI vs board: human-only actions work only through the board RPC.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin from "./server.ts";
import type { Board, Ticket } from "./lib/factory.ts";

const NEEDS = ["--kind", "decide", "--question", "A or B?", "--why", "Both work.", "--where", "Build passes; the API choice is blocked.", "--headline", "Waiting on user: A or B"];

async function host() {
  // The fake Foreman answers any message by saving a handoff note.
  const send = async () => void (await bb.storage.kv.set("foremanNote", { text: "note", at: Date.now() }));
  const { bb, harness } = createFakePluginHost({
    pluginId: "factory",
    sdk: { threads: { send, get: async () => ({ archivedAt: null, status: "idle" }), archive: async () => ({}), clearContext: async () => ({}) } },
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
  return { harness, run, bb, kv: bb.storage.kv, board: async () => (await bb.storage.kv.get<Board>("board"))!.tickets[0] };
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

test("needs: refused without question, why or where, and for actions outside the allow-list", async () => {
  const { run, kv } = await host();
  const b = (await kv.get<Board>("board"))!;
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

test("handoff and reload are human-only; handoff waits for the note, then clears the Foreman", async () => {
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
