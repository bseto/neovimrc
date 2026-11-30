import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { artifactIndex, criteriaVersion, stampAt, toDo } from "./stamp.ts";
import { activeCount, addBatch, chatTargets, humanChat, addOutput, addPlanTickets, migrateReportLinks, ticketKey, TICKET_MAX_BYTES, MASKED, applyStall, archiveDue, proposePlan, askPlanner, answerWorker, setDrafts, editDraft, markReady, markOneReady, missingHeadings, startNow, planParts, bodyWithChecks, startState, claim, decide, DROP, insideRoot, makeSummary, isFinal, markOutput, moveTicket, refreshDue, nextDispatches, nextPull, plannersDue, planOf, plannerBrief, settlePlans, prioritize, raiseNeeds, workerNeeds, reject, setCriterion, serialStore, setArchived, settle, stallAction, stallDue, heartbeat, NUDGE_GRACE_MS, submit, waitsOn, recordChange, proposeEdit, applyProposal, dismissProposal, type Board, type Ticket } from "./factory.ts";

const ticket = (): Ticket => ({
  id: "F-1", title: "t", body: "", jira: null, repo: "/r", projectId: "p", state: "Ready", claim: null,
  builderThreadId: null, rework: false, attempts: 0, handoff: "", summary: null, evidence: [], needs: null, outputs: [], log: [],
});
const run = (t: Ticket, threadId: string, exitCode: number, at: number) =>
  t.evidence.push({ id: `e${t.evidence.length + 1}`, threadId, station: t.claim!.station, command: "npm test", exitCode, sha: null, logPath: "", logHash: "", tail: "", at, check: true });

test("leaving Build needs this thread's passing run and a handoff note", () => {
  const t = ticket();
  claim(t, "b", 1);
  assert.throws(() => submit(t, "b", "note", 2), /no passing evidence/);
  run(t, "b", 1, 2);
  assert.throws(() => submit(t, "b", "note", 3), /no passing evidence/);
  run(t, "x", 0, 3); // another thread's run does not count
  assert.throws(() => submit(t, "b", "note", 3), /no passing evidence/);
  run(t, "b", 0, 4);
  assert.throws(() => submit(t, "x", "note", 5), /only the thread that holds/);
  assert.throws(() => submit(t, "b", " ", 5), /handoff/);
  assert.equal(submit(t, "b", "done, see tests", 5), "Verify");
  assert.equal(t.builderThreadId, "b");
});

test("Done needs a passing run from a thread that is not the builder", () => {
  const t = ticket();
  claim(t, "b", 1);
  run(t, "b", 0, 2);
  submit(t, "b", "n", 3);
  assert.throws(() => claim(t, "b", 4), /cannot verify its own work/);
  claim(t, "v", 4);
  assert.throws(() => submit(t, "v", "", 5), /no passing evidence/); // the builder's run is not the verifier's
  run(t, "v", 0, 6);
  assert.throws(() => submit(t, "v", "", 7), /at least one output/);
  addOutput(t, "v", "none", "", "no change needed", 7);
  assert.throws(() => submit(t, "v", "", 7), /commit or pr output/); // a code ticket must show its commit
  addOutput(t, "v", "commit", "abc123", "", 7);
  t.evidence.at(-1)!.sha = "abc123+dirty";
  assert.throws(() => submit(t, "v", "", 7), /dirty tree/);
  t.evidence.at(-1)!.sha = "abc123";
  assert.equal(submit(t, "v", "", 7), "Done"); // a local commit skips Shipping; pushing stays Byron's job
});

test("Verify: commit-only goes to Done; a commit with an open PR, or a non-final jira or report, goes to Shipping", () => {
  const both = verifying();
  addOutput(both, "v", "commit", "abc123", "", 6);
  addOutput(both, "v", "pr", "https://github.com/StackAdapt/valhalla/pull/3", "", 6);
  assert.equal(submit(both, "v", "", 7), "Shipping");
  const jira = verifying();
  addOutput(jira, "v", "commit", "abc123", "", 6);
  addOutput(jira, "v", "jira", "DB-1", "", 6);
  assert.equal(submit(jira, "v", "", 7), "Shipping");
  const report = verifying();
  addOutput(report, "v", "commit", "abc123", "", 6);
  addOutput(report, "v", "report", "https://claude.ai/artifact/d#research-f-1", "", 6).final = false;
  assert.equal(submit(report, "v", "", 7), "Shipping");
});

test("refreshDue: a Done ticket's local commit is re-read until pushed; PRs on Done tickets are not", () => {
  const commit = { kind: "commit" as const, final: false };
  assert.equal(refreshDue({ state: "Done" }, commit), true);
  assert.equal(refreshDue({ state: "Done" }, { ...commit, final: isFinal({ kind: "commit", status: "pushed", link: "abc" }) }), false);
  assert.equal(refreshDue({ state: "Archived" }, commit), false);
  assert.equal(refreshDue({ state: "Done" }, { kind: "pr", final: false }), false);
  assert.equal(refreshDue({ state: "Shipping" }, { kind: "pr", final: false }), true);
  assert.equal(refreshDue({ state: "Done" }, { kind: "jira", final: false }), false);
});

test("gate: the newest run counts; a code ticket needs the repo check; research does not", () => {
  const t = ticket();
  claim(t, "b", 1);
  run(t, "b", 0, 2);
  run(t, "b", 1, 3); // a later failure cancels the earlier pass
  assert.throws(() => submit(t, "b", "n", 4), /no passing evidence/);
  run(t, "b", 0, 4);
  t.evidence.at(-1)!.check = false; // exit 0, but not the repo check
  assert.throws(() => submit(t, "b", "n", 5), /no passing evidence/);
  t.kind = "research";
  assert.equal(submit(t, "b", "n", 5), "Verify");
});

test("MASKED catches masked checks", () => {
  assert.ok(MASKED.test("! npm test") && MASKED.test("npm test || true") && MASKED.test("node --test --test-name-pattern=x"));
  assert.ok(!MASKED.test("cd bb-plugin-factory && npm test && npx tsc --noEmit -p ."));
});

/** A ticket in Verify, claimed by verifier "v" with a passing run. */
const verifying = () => {
  const t = ticket();
  claim(t, "b", 1);
  run(t, "b", 0, 2);
  submit(t, "b", "n", 3);
  claim(t, "v", 4);
  run(t, "v", 0, 5);
  return t;
};

test("output gate: valid kinds only, none needs a reason, pr needs a PR URL, only the holder records", () => {
  const t = verifying();
  assert.throws(() => addOutput(t, "v", "zip", "x", "", 6), /kind/);
  assert.throws(() => addOutput(t, "v", "none", "", " ", 6), /reason/);
  assert.throws(() => addOutput(t, "v", "pr", "https://example.com/x", "", 6), /pull/);
  assert.throws(() => addOutput(t, "x", "report", "/r.md", "", 6), /only the thread/);
  assert.equal(addOutput(t, "v", "report", "https://claude.ai/artifact/d#research-f-1", "", 6).final, true);
  assert.equal(addOutput(t, "v", "commit", "abc123", "", 6).final, false);
});

test("non-final outputs go to Shipping; Shipping moves to Done when all are final", () => {
  const t = verifying();
  const pr = addOutput(t, "v", "pr", "https://github.com/StackAdapt/infra/pull/1", "", 6);
  assert.equal(submit(t, "v", "", 7), "Shipping");
  assert.equal(waitsOn(t), "others"); // open PR, no approval yet
  pr.status = "merged";
  assert.equal(waitsOn(t), "Byron"); // an infra PR must be applied
  assert.equal(settle(t, 8), false);
  markOutput(t, 0, 9);
  assert.equal(pr.status, "applied");
  assert.equal(t.state, "Done");
  const code = verifying();
  const o = addOutput(code, "v", "pr", "https://github.com/StackAdapt/valhalla/pull/2", "", 6);
  submit(code, "v", "", 7);
  o.status = "merged";
  o.final = true;
  assert.equal(settle(code, 8), true);
  assert.equal(code.state, "Done");
});

test("auto-dispatch: free Verify always; Ready up to WIP 2, rework first; none while 5 cards wait", () => {
  const mk = (id: string, state: Ticket["state"], extra: Partial<Ticket> = {}): Ticket => ({ ...ticket(), id, repo: `/r/${id}`, state, ...extra }); // one repo each: tests WIP only
  const b: Board = { nextId: 9, tickets: [mk("F-1", "Ready"), mk("F-2", "Ready", { rework: true }), mk("F-3", "Verify"), mk("F-4", "Ready")] };
  assert.deepEqual(nextDispatches(b), ["F-3", "F-2"]); // F-3 uses one of the 2 WIP slots
  b.tickets.push(mk("F-5", "Build", { claim: { station: "build", threadId: "x", since: 0, heartbeatAt: 0, nudgedAt: null } }));
  assert.deepEqual(nextDispatches(b), ["F-3"]);
  b.tickets = [mk("F-1", "Ready"), ...["a", "b", "c", "d", "e"].map((x) => mk(x, "Needs human"))];
  assert.deepEqual(nextDispatches(b), []);
  b.tickets.pop();
  assert.deepEqual(nextDispatches(b), ["F-1"]);
});

test("pool size caps active workers; extra Ready tickets wait", () => {
  const mk = (id: string, state: Ticket["state"], claimed = false): Ticket => ({ ...ticket(), id, repo: `/r/${id}`, state, claim: claimed ? { station: "build", threadId: "x", since: 0, heartbeatAt: 0, nudgedAt: null } : null });
  const ready = ["a", "b", "c", "d", "e"].map((x) => mk(x, "Ready"));
  assert.deepEqual(nextDispatches({ nextId: 9, tickets: ready }, 3), ["a", "b", "c"]);
  assert.deepEqual(nextDispatches({ nextId: 9, tickets: [mk("p", "Plan", true), mk("q", "Verify", true), ...ready] }, 3), ["a"]);
  assert.deepEqual(nextDispatches({ nextId: 9, tickets: [mk("p", "Build", true), mk("v", "Verify"), ...ready] }, 1), []); // free Verify waits too
  assert.deepEqual(nextDispatches({ nextId: 9, tickets: [mk("p", "Build", true), mk("v", "Verify"), ...ready] }, 2), ["v"]);
});

test("report and doc outputs must be https links; local paths are refused", () => {
  const t = { ...ticket(), id: "F-12" };
  claim(t, "b", 1);
  for (const bad of ["/x/bb-plugin-factory/r/docs/F-12-a.md", "bb-plugin-factory/r/docs/F-12-a.md", "http://x/doc#research-f-12"]) {
    assert.throws(() => addOutput(t, "b", "report", bad, "", 2), /https link.*#research-f-12/, bad);
  }
  assert.throws(() => addOutput(t, "b", "doc", "notes.md", "", 2), /https link/);
  assert.equal(addOutput(t, "b", "report", "https://claude.ai/artifact/d#research-f-12", "", 2).kind, "report");
});

test("migrateReportLinks maps the four old local reports to their appendix sections", () => {
  const design = "https://claude.ai/artifact/EKSpJg4EC1k3hKMMxtw7YQ";
  for (const [id, file] of [["F-11", "agent-pool-and-types"], ["F-14", "archive-done-tickets"], ["F-40", "planner-lifetime-and-cost"], ["F-47", "human-only-rpcs"]]) {
    const t = { ...ticket(), id, outputs: [{ kind: "report" as const, link: `/Users/b/neovimrc/bb-plugin-factory/neovimrc/docs/${id}-${file}.md`, status: "written", final: true, at: 1 }] };
    assert.equal(migrateReportLinks(t, design), true);
    assert.equal(t.outputs[0].link, `${design}#research-${id.toLowerCase()}`);
    assert.equal(migrateReportLinks(t, design), false); // runs once
  }
  const other = { ...ticket(), outputs: [{ kind: "report" as const, link: "/r/bb-plugin-factory/r/docs/F-99-x.md", status: "written", final: true, at: 1 }] };
  assert.equal(migrateReportLinks(other, design), false); // no appendix section for it
  const noDoc = { ...ticket(), outputs: [{ kind: "report" as const, link: "/r/bb-plugin-factory/r/docs/F-11-x.md", status: "written", final: true, at: 1 }] };
  assert.equal(migrateReportLinks(noDoc, undefined), false); // no design doc URL yet: keep the link
});

test("code and doc tickets lock the repo; research skips Shipping", () => {
  const mk = (id: string, state: Ticket["state"], kind?: Ticket["kind"]): Ticket => ({ ...ticket(), id, repo: "/same", state, kind });
  assert.deepEqual(nextDispatches({ nextId: 9, tickets: [mk("F-1", "Build", "code"), mk("F-2", "Ready", "code"), mk("F-3", "Ready", "doc")] }), []);
  assert.deepEqual(nextDispatches({ nextId: 9, tickets: [mk("F-1", "Build", "doc"), mk("F-2", "Ready", "code")] }), []);
  assert.deepEqual(nextDispatches({ nextId: 9, tickets: [mk("F-1", "Build", "code"), mk("F-2", "Ready", "research")] }), ["F-2"]);
  assert.deepEqual(nextDispatches({ nextId: 9, tickets: [mk("F-1", "Build", "research"), mk("F-2", "Ready")] }), ["F-2"]);
  // A claimed code or doc ticket paused in Needs human still holds the repo and a pool slot.
  const hold = { station: "build" as const, threadId: "x", since: 0, heartbeatAt: 0, nudgedAt: null };
  const paused = { ...mk("F-1", "Needs human", "code"), claim: hold };
  assert.deepEqual(nextDispatches({ nextId: 9, tickets: [paused, mk("F-2", "Ready", "code")] }), []);
  assert.deepEqual(nextDispatches({ nextId: 9, tickets: [paused, { ...mk("F-2", "Ready", "code"), repo: "/other" }] }, 1), []);
  assert.deepEqual(nextDispatches({ nextId: 9, tickets: [{ ...mk("F-1", "Needs human", "doc"), claim: hold }, mk("F-2", "Ready", "code")] }), []);
  const r = verifying();
  r.kind = "research";
  addOutput(r, "v", "commit", "abc123", "", 6); // a commit is non-final, so a code ticket would ship
  assert.equal(submit(r, "v", "", 7), "Done");
});

test("reject sends rework back to the old builder only", () => {
  const t = ticket();
  claim(t, "b", 1);
  run(t, "b", 0, 2);
  submit(t, "b", "n", 3);
  claim(t, "v", 4);
  reject(t, "v", "edge case fails", 5);
  assert.equal(t.state, "Ready");
  assert.throws(() => claim(t, "other", 6), /rework/);
  claim(t, "b", 6);
  assert.equal(t.state, "Build");
});

test("claims are compare-and-set, even when two land at once", async () => {
  const data = new Map<string, unknown>();
  const kv = {
    get: async <T,>(k: string) => { await new Promise((r) => setTimeout(r, 5)); return structuredClone(data.get(k)) as T | undefined; },
    set: async (k: string, v: unknown) => { await new Promise((r) => setTimeout(r, 5)); data.set(k, structuredClone(v)); },
  };
  const store = serialStore(kv, () => {});
  await store.write((b) => void b.tickets.push(ticket()));
  await store.write((b) => void (b.tickets[0].needs = { kind: "stuck", ask: "a", options: [{ label: "x", to: "Ready" }], next: "n", from: "Ready", at: 0 }));
  assert.deepEqual((await store.read()).tickets[0].needs?.options.at(-1), DROP); // old cards get Drop
  await store.write((b) => void (b.tickets[0].needs = null));
  const results = await Promise.allSettled(["a", "b", "c"].map((id) => store.ticket("F-1", (t) => claim(t, id, 1))));
  assert.deepEqual(results.map((r) => r.status).sort(), ["fulfilled", "rejected", "rejected"]);
  const board = await store.read();
  assert.equal(board.tickets[0].log.length, 1);
});

/** An in-memory kv that records every key it sets. `failOn` makes set throw for that key. */
function memKv(seed: Record<string, unknown> = {}) {
  const data = new Map<string, unknown>(Object.entries(seed).map(([k, v]) => [k, structuredClone(v)]));
  const sets: string[] = [];
  let failOn: string | null = null;
  const kv = {
    get: async <T,>(k: string) => structuredClone(data.get(k)) as T | undefined,
    set: async (k: string, v: unknown) => { if (k === failOn) throw new Error(`kv set ${k} failed`); sets.push(k); data.set(k, structuredClone(v)); },
  };
  return { kv, data, sets, failOn: (k: string | null) => void (failOn = k) };
}

/** The old one-key board, trimmed: Archived, Done and Ready tickets, some from before outputs, summary and Drop. */
const legacyBoard = () => {
  const old = { ...ticket(), id: "F-2", state: "Done", evidence: [{ id: "e1", threadId: "w", station: "build", command: "npm test", exitCode: 0, sha: "abc", logPath: "/l", logHash: "h", tail: "ok", at: 1, check: true }], log: [{ at: 1, text: "added" }] } as Partial<Ticket>;
  delete old.outputs;
  delete old.summary;
  return {
    nextId: 9,
    tickets: [
      { ...ticket(), id: "F-7", state: "Archived" },
      old,
      { ...ticket(), id: "F-3", needs: { kind: "stuck", ask: "a", options: [{ label: "x", to: "Ready" }], next: "n", from: "Ready", at: 0 } },
    ],
  };
};

test("store: an old one-key board migrates to ticket keys, keeps every ticket and nextId, and writes board last", async () => {
  const m = memKv({ board: legacyBoard() });
  m.failOn("board"); // the process dies before the last step
  const store = serialStore(m.kv, () => {});
  const first = await store.read();
  assert.deepEqual(first.tickets.map((t) => t.id), ["F-7", "F-2", "F-3"]);
  await assert.rejects(store.write(() => {}), /kv set board failed/); // runs after the migration the read queued
  assert.deepEqual(m.sets.slice(0, 3), ["ticket:F-7", "ticket:F-2", "ticket:F-3"]);
  assert.ok(!m.sets.includes("board"));
  assert.equal((await store.read()).tickets.length, 3); // old array still there
  m.failOn(null);
  await store.read(); // queues the migration
  await store.write(() => {}); // runs after it
  assert.deepEqual(m.data.get("board"), { nextId: 9, ids: ["F-7", "F-2", "F-3"] });
  const b = await store.read();
  assert.equal(b.nextId, 9);
  assert.deepEqual(b.tickets.map((t) => t.id), ["F-7", "F-2", "F-3"]);
  assert.deepEqual(b.tickets[1].outputs, []); // old-field defaults still apply
  assert.equal(b.tickets[1].summary, null);
  assert.equal(b.tickets[1].evidence[0].tail, "ok");
  assert.deepEqual(b.tickets[2].needs?.options.at(-1), DROP);
});

test("store: a write that changes one ticket sets only that ticket key", async () => {
  const m = memKv({ board: legacyBoard() });
  const store = serialStore(m.kv, () => {});
  await store.write(() => {});
  m.sets.length = 0;
  await store.ticket("F-2", (t) => void (t.title = "changed"));
  assert.deepEqual(m.sets, [ticketKey("F-2")]);
  m.sets.length = 0;
  await store.write(() => {});
  assert.deepEqual(m.sets, []);
});

test("store: add, then read gives the same order", async () => {
  const m = memKv();
  const store = serialStore(m.kv, () => {});
  await store.write((b) => addBatch(b, [{ key: "c", title: "c", repo: "/r" }, { key: "a", title: "a", repo: "/r" }], "p", 1));
  await store.write((b) => addBatch(b, [{ key: "b", title: "b", repo: "/r" }], "p", 2));
  const b = await store.read();
  assert.deepEqual(b.tickets.map((t) => [t.id, t.title]), [["F-1", "c"], ["F-2", "a"], ["F-3", "b"]]);
  assert.deepEqual(m.data.get("board"), { nextId: 4, ids: ["F-1", "F-2", "F-3"] });
});

test("store: a ticket over 200 KB is refused by name and nothing is written", async () => {
  const m = memKv({ board: legacyBoard() });
  const store = serialStore(m.kv, () => {});
  await store.write(() => {});
  m.sets.length = 0;
  await assert.rejects(store.ticket("F-3", (t) => void (t.body = "x".repeat(TICKET_MAX_BYTES))), /ticket F-3 .* over the 200 KB limit/);
  assert.deepEqual(m.sets, []);
  assert.equal((await store.read()).tickets[2].body, "");
});

const idle = { status: "idle", toolRunning: false, newestEventAt: 0, prompt: null };

test("stall check: a busy thread, a running tool or new events renew the lease", () => {
  const lease = 10;
  for (const [probe, reason] of [[{ ...idle, status: "active" }, /thread is active/], [{ ...idle, toolRunning: true }, /tool call/], [{ ...idle, newestEventAt: 5 }, /new thread events/]] as const) {
    const t = ticket();
    claim(t, "b", 0);
    assert.equal(stallDue(t, 9, lease), false);
    assert.equal(stallDue(t, 10, lease), true);
    const a = stallAction(t.claim!, probe);
    assert.equal(a.step, "renew");
    applyStall(t, a, 10);
    assert.match(t.log.at(-1)!.text, /^still working: /);
    assert.match(t.log.at(-1)!.text, reason);
    assert.equal(t.claim?.heartbeatAt, 10);
    assert.equal(stallDue(t, 19, lease), false);
  }
});

test("stall check: an idle thread is nudged, then parked with a handoff 5m later", () => {
  const t = ticket();
  claim(t, "b", 0);
  t.evidence.push({ id: "e1", threadId: "b", station: "build", command: "npm test", exitCode: 1, sha: null, logPath: "", logHash: "", tail: "", at: 3 });
  t.handoff = "rework: fix X";
  applyStall(t, stallAction(t.claim!, { ...idle, status: "error" }), 10);
  assert.equal(t.claim?.nudgedAt, 10);
  heartbeat(t, "b", 11); // the nudge's own events do not clear the nudge
  assert.equal(stallDue(t, 10 + NUDGE_GRACE_MS - 1, 10), false);
  assert.equal(stallDue(t, 10 + NUDGE_GRACE_MS, 10), true);
  assert.equal(stallAction(t.claim!, { ...idle, newestEventAt: 10 }).step, "park"); // events up to the nudge are old
  assert.equal(stallAction(t.claim!, { ...idle, newestEventAt: 12 }).step, "renew"); // the worker answered the nudge
  const a = stallAction(t.claim!, idle);
  applyStall(t, a, 10 + NUDGE_GRACE_MS);
  assert.equal(t.state, "Ready");
  assert.equal(t.claim, null);
  assert.equal(t.parked, true);
  assert.equal(t.rework, false);
  assert.match(t.handoff, /Parked: the build worker went quiet/);
  assert.match(t.handoff, /last `npm test` exit 1/);
  assert.match(t.handoff, /Earlier handoff: rework: fix X/);
  assert.match(t.log.at(-1)!.text, /parked and archived b: still idle 5m after the nudge/);
  assert.deepEqual(nextDispatches({ nextId: 2, tickets: [t] }), []); // only a start from the board, the Foreman or the CoS restarts it
});

test("stall check: a dangling tool with no new events renews twice, then nudges and parks", () => {
  const t = ticket();
  claim(t, "b", 0);
  const tool = { ...idle, toolRunning: true };
  for (const now of [10, 20]) {
    const a = stallAction(t.claim!, tool);
    assert.equal(a.step, "renew");
    applyStall(t, a, now);
  }
  assert.equal(t.claim?.toolRenewals, 2);
  const n = stallAction(t.claim!, tool);
  assert.equal(n.step, "nudge");
  applyStall(t, n, 30);
  assert.equal(t.claim?.toolRenewals, 0);
  assert.equal(stallAction(t.claim!, tool).step, "park");
});

test("stall check: a tool with new events at each check keeps renewing past the cap", () => {
  const t = ticket();
  claim(t, "b", 0);
  for (const now of [10, 20, 30, 40]) {
    const a = stallAction(t.claim!, { ...idle, toolRunning: true, newestEventAt: now - 1 });
    assert.equal(a.step, "renew");
    assert.match(a.reason, /tool call/);
    applyStall(t, a, now);
    assert.equal(t.claim?.toolRenewals, 0);
  }
});

test("stall check: a permission prompt goes to Needs human, not parked", () => {
  const t = ticket();
  claim(t, "b", 0);
  const a = stallAction(t.claim!, { ...idle, status: "active", prompt: "rm -rf dist" });
  assert.equal(a.step, "needs-human");
  applyStall(t, a, 10);
  assert.equal(t.state, "Needs human");
  assert.equal(t.parked, undefined);
  assert.equal(t.needs?.kind, "approve-action");
  assert.match(t.needs?.where ?? "", /Prompt: rm -rf dist/);
  assert.equal(t.claim?.threadId, "b");
  decide(t, 0, 20);
  assert.equal(t.state, "Build");
  assert.equal(t.claim?.threadId, "b");
});

test("Needs human: answer resumes the claim; options cannot jump to Done", () => {
  const t = ticket();
  claim(t, "b", 0);
  assert.throws(() => raiseNeeds(t, { kind: "decide", ask: "a?", why: "w.", where: "x", options: [{ label: "x", to: "Done", effect: "e" }] }, 1), /target/);
  raiseNeeds(t, { kind: "decide", ask: "Which API?", why: "w.", where: "x", options: [{ label: "v2", to: "Build", effect: "e" }, { label: "v1", to: "Ready", effect: "e" }] }, 1);
  assert.equal(stallDue(t, 1e9, 10), false); // a paused ticket never stalls
  decide(t, 0, 2);
  assert.equal(t.state, "Build");
  assert.equal(t.claim?.threadId, "b");
});

test("every card has a built-in Drop to Dropped; workers cannot add their own drop", () => {
  const t = ticket();
  claim(t, "b", 0);
  assert.throws(() => raiseNeeds(t, { kind: "decide", ask: "a?", why: "w.", where: "x", options: [{ label: "Drop the ticket for now", to: "Ready", effect: "e" }] }, 1), /built-in/);
  raiseNeeds(t, { kind: "stuck", ask: "No repo?", why: "w.", where: "x", options: [{ label: "I fixed the path; retry", to: "Ready", effect: "e" }] }, 1);
  assert.deepEqual(t.needs?.options.at(-1), DROP);
  decide(t, t.needs!.options.length - 1, 2);
  assert.equal(t.state, "Dropped");
  assert.equal(t.claim, null);
  assert.deepEqual(nextDispatches({ nextId: 2, tickets: [t] }), []);
  assert.throws(() => raiseNeeds(t, { kind: "stuck", ask: "a?", why: "w.", where: "x", options: [{ label: "x", to: "Ready", effect: "e" }] }, 3), /Dropped/);
});

test("a Needs human answer to Ready parks the ticket: no auto-dispatch until a human starts it", () => {
  const t = ticket();
  claim(t, "b", 0);
  raiseNeeds(t, { kind: "stuck", ask: "No repo?", why: "w.", where: "x", options: [{ label: "Park; fix the path first", to: "Ready", effect: "e" }] }, 1);
  decide(t, 0, 2);
  assert.equal(t.state, "Ready");
  assert.deepEqual(nextDispatches({ nextId: 2, tickets: [t] }), []);
});

test("retry-station on a worker-raised card clears the claim and dispatches a fresh worker", () => {
  const t = { ...ticket(), state: "Verify" as const };
  claim(t, "v", 0);
  raiseNeeds(t, { kind: "stuck", ask: "Stuck?", why: "w.", where: "x", options: [{ label: "Retry verify now", to: "Verify", effect: "e", action: "retry-station" }] }, 1);
  decide(t, 0, 2);
  assert.equal(t.state, "Verify");
  assert.equal(t.claim, null);
  assert.deepEqual(nextDispatches({ nextId: 2, tickets: [t] }), [t.id]);
});

test("two cards in a row with no gate pass: the freed ticket is parked", () => {
  const t = ticket();
  claim(t, "b", 0);
  raiseNeeds(t, { kind: "decide", ask: "a?", why: "w.", where: "x", options: [{ label: "go on", to: "Build", effect: "e" }] }, 1);
  decide(t, 0, 2); // back to the paused state, claim kept
  raiseNeeds(t, { kind: "decide", ask: "a again?", why: "w.", where: "x", options: [{ label: "skip to verify", to: "Verify", effect: "e" }] }, 3);
  assert.equal(t.needsInRow, 2);
  decide(t, 0, 4);
  assert.equal(t.state, "Verify");
  assert.equal(t.claim, null);
  assert.deepEqual(nextDispatches({ nextId: 2, tickets: [t] }), []);
});

test("insideRoot refuses paths and symlinks that escape the root", async () => {
  const base = await mkdtemp(join(tmpdir(), "factory-"));
  const root = join(base, "root");
  await mkdir(root);
  await writeFile(join(root, "ok.log"), "x");
  await writeFile(join(base, "secret"), "x");
  await symlink(join(base, "secret"), join(root, "link.log"));
  assert.ok((await insideRoot(root, join(root, "ok.log"))).endsWith("ok.log"));
  await assert.rejects(insideRoot(root, join(root, "..", "secret")), /outside/);
  await assert.rejects(insideRoot(root, join(root, "link.log")), /outside/);
  await assert.rejects(insideRoot(root, `${root}-evil/x`), /ENOENT|outside/);
});

test("human summary: kind prefix, at most 4 bullets, short lines, no thread ids", () => {
  const s = makeSummary("Done: Add slugify(text)", ["- 3 tests pass (thread:thr_ab12cd).", "Commit is local."], 1);
  assert.deepEqual(s, { headline: "Done: Add slugify(text)", bullets: ["3 tests pass.", "Commit is local."], at: 1 });
  assert.equal(makeSummary("Waiting on user: pick A or B", [], 1).headline, "Waiting on user: pick A or B");
  assert.throws(() => makeSummary("Added slugify", [], 1), /must start with/);
  assert.throws(() => makeSummary("", [], 1), /must start with/);
  assert.throws(() => makeSummary("Done: x", ["a", "b", "c", "d", "e"], 1), /At most 4/);
  assert.throws(() => makeSummary("Done: x", ["y".repeat(101)], 1), /too long/);
  const t = ticket();
  t.summary = s;
  raiseNeeds(t, { kind: "decide", ask: "a?", options: [{ label: "go", to: "Ready", effect: "e" }], why: "w.", where: "x" }, 2);
  assert.equal(t.summary, null); // a stale summary never sits on a new state
});

test("auto-dispatch: at most one active ticket per repo", () => {
  const mk = (id: string, repo: string, state: Ticket["state"]): Ticket => ({ ...ticket(), id, repo, state });
  const b: Board = { nextId: 5, tickets: [mk("F-1", "/a", "Build"), mk("F-2", "/a", "Ready"), mk("F-3", "/b", "Ready"), mk("F-4", "/b", "Ready")] };
  b.tickets[0].claim = { station: "build", threadId: "x", since: 0, heartbeatAt: 0, nudgedAt: null };
  assert.deepEqual(nextDispatches(b), ["F-3"]); // /a is busy; only one of the two /b tickets starts
  b.tickets[0].state = "Done";
  b.tickets[0].claim = null;
  assert.deepEqual(nextDispatches(b), ["F-2", "F-3"]);
});

test("plan: propose raises one card; approve adds Ready tickets; bad items are refused", () => {
  const t = { ...ticket(), state: "Plan" as const, jira: "DB-1" };
  claim(t, "p1", 0);
  const item = JSON.stringify({ title: "Fix A", kind: "code", repo: "/r/a", acceptance: "tests pass" });
  assert.throws(() => proposePlan(t, "p1", [JSON.stringify({ title: "x", kind: "bogus", repo: "/r", acceptance: "a" })], 1), /kind/);
  assert.throws(() => proposePlan(t, "p1", ["nope"], 1), /JSON/);
  assert.throws(() => proposePlan(t, "p1", [JSON.stringify({ title: "x", kind: "code", repo: "/r", acceptance: `ok\n${"a".repeat(301)}` })], 1), /Item 1: line 2 has 301 characters \(max 300\)\. Split it into shorter lines or bullets\./);
  assert.throws(() => submit(t, "p1", "n", 1), /propose/);
  proposePlan(t, "p1", [item], 1);
  assert.equal(t.state, "Needs human");
  const b: Board = { nextId: 5, tickets: [t] };
  const o = decide(t, 0, 2);
  assert.equal(o.to, "Done");
  assert.deepEqual(addPlanTickets(b, t, 2), ["F-5"]);
  assert.equal(b.tickets[1].state, "Ready");
  assert.equal(b.tickets[1].repo, "/r/a");
  assert.equal(b.tickets[1].kind, "code");
  assert.equal(b.tickets[1].body, ""); // no heading: the text is all criteria
  assert.deepEqual([b.tickets[1].acceptance, b.tickets[1].planId], [["tests pass"], t.id]);
});

test("plan: items carry key/dependsOn; approve adds them in one batch; unknown key and cycle refused at propose", () => {
  const t = { ...ticket(), id: "F-1", state: "Plan" as const, jira: "DB-1" };
  const old = { ...ticket(), id: "F-12", state: "Done" as const };
  const b: Board = { nextId: 20, tickets: [t, old] };
  claim(t, "p1", 0);
  const it = (o: object) => JSON.stringify({ kind: "code", repo: "/r", acceptance: "ok", ...o });
  assert.throws(() => proposePlan(t, "p1", [it({ title: "A", key: "a", dependsOn: ["zz"] })], 1, b), /no ticket ZZ/);
  assert.throws(() => proposePlan(t, "p1", [it({ title: "A", key: "a", dependsOn: ["b"] }), it({ title: "B", key: "b", dependsOn: ["a"] })], 1, b), /cycle/);
  assert.equal(b.nextId, 20);
  assert.equal(b.tickets.length, 2);
  proposePlan(t, "p1", [it({ title: "A", key: "a" }), it({ title: "B", dependsOn: ["a", "F-12"] })], 1, b);
  assert.match(t.needs!.where ?? "", /B \(\/r\) - ok \(after: a, F-12\)/);
  decide(t, 0, 2);
  assert.deepEqual(addPlanTickets(b, t, 2), ["F-20", "F-21"]);
  assert.deepEqual(b.tickets.find((x) => x.id === "F-21")!.dependsOn, ["F-20", "F-12"]);
  assert.deepEqual(b.tickets.find((x) => x.id === "F-20")!.dependsOn, []);
});

test("plan: a claimed (old) plan worker still requeues to Plan", () => {
  const t = { ...ticket(), state: "Plan" as const };
  claim(t, "p1", 0);
  applyStall(t, { step: "park", reason: "idle" }, 1);
  assert.equal(t.state, "Plan");
});

test("stampAt: an unarchive does not count as finishing", () => {
  const t = { ...ticket(), state: "Done" as const, log: [{ at: 5, text: "all outputs final -> Done" }, { at: 9, text: "unarchived -> Done" }] };
  assert.equal(stampAt(t), 5);
});

test("stampAt: Done shows the time of the -> Done log entry; others show the last entry", () => {
  const t = { ...ticket(), state: "Done" as const, log: [{ at: 1, text: "added" }, { at: 5, text: "verify passed by p2 -> Done" }, { at: 9, text: "note" }] };
  assert.equal(stampAt(t), 5);
  assert.equal(stampAt({ ...t, state: "Ready" }), 9);
  assert.equal(stampAt({ ...t, log: [] }), null);
});

test("archive and unarchive: only Done <-> Archived; the card link skips none outputs", () => {
  const t = ticket();
  assert.throws(() => setArchived(t, true, 1), /only a Done or Dropped ticket/);
  t.state = "Done";
  assert.equal(setArchived(t, true, 2), "Archived");
  assert.throws(() => setArchived(t, true, 3), /only a Done or Dropped ticket/);
  assert.equal(setArchived(t, false, 4), "Done");
  assert.throws(() => setArchived(t, false, 5), /only a Archived ticket/);
  assert.equal(artifactIndex({ outputs: [{ kind: "none", link: "" }] }), -1);
  assert.equal(artifactIndex({ outputs: [{ kind: "jira", link: "DB-1" }, { kind: "doc", link: "bb-plugin-factory/p/docs/F-1-x.md" }] }), 1);
});

test("plan tickets start in Plan; a stalled plan card can retry at Plan", () => {
  assert.deepEqual(["plan", "code", undefined].map((k) => startState(k as never)), ["Plan", "Ready", "Ready"]);
  const t = { ...ticket(), kind: "plan" as const, state: "Plan" as const };
  const o = { label: "Retry plan now", to: "Plan" as const, effect: "e", action: "retry-station" as const };
  raiseNeeds(t, { kind: "stuck", ask: "Retry?", why: "w.", where: "x", options: [o] }, 1);
  assert.equal(t.needs?.options[0].to, "Plan");
});

test("needs from a worker: only the claim holder may raise a card", () => {
  const t = ticket();
  claim(t, "b", 0);
  const n = { kind: "stuck" as const, ask: "Stuck?", why: "w.", where: "x", options: [{ label: "retry", to: "Ready" as const, effect: "e" }] };
  assert.throws(() => workerNeeds(t, "other", n, 1), /only the thread that holds the claim/);
  assert.throws(() => workerNeeds(t, undefined, n, 1), /only the thread that holds the claim/);
  assert.equal(t.state, "Build");
  workerNeeds(t, "b", n, 2);
  assert.equal(t.state, "Needs human");
});

test("archive points: workers archive once Verify passes or the ticket drops, never during Build or Verify", () => {
  assert.deepEqual(["Plan", "Ready", "Build", "Verify", "Needs human", "Shipping", "Done", "Archived", "Dropped"].filter((s) => archiveDue(s as Ticket["state"])), ["Shipping", "Done", "Dropped"]);
});

test("priority changes which Ready ticket dispatches first; move rules", () => {
  // Same repo: only one code ticket per repo starts, so order decides which.
  const b: Board = { nextId: 4, tickets: ["F-1", "F-2", "F-3"].map((id) => ({ ...ticket(), id })) };
  assert.deepEqual(nextDispatches(b, 1), ["F-1"]);
  prioritize(b, "f-3", null, 1, "Foreman");
  assert.deepEqual(nextDispatches(b, 1), ["F-3"]);
  prioritize(b, "F-2", "F-3", 2, "CoS");
  assert.deepEqual(nextDispatches(b, 1), ["F-2"]);
  assert.equal(b.tickets.find((t) => t.id === "F-2")!.log.at(-1)!.text, "priority: before F-3 by CoS");
  b.tickets[2].state = "Plan";
  assert.throws(() => prioritize(b, b.tickets[2].id, null, 3, "CoS"), /Ready tickets only/);
  assert.throws(() => prioritize(b, "F-2", "F-2", 3, "CoS"), /itself/);
  const t = { ...ticket(), state: "Build" as const, claim: { station: "build" as const, threadId: "w", since: 0, heartbeatAt: 0, nudgedAt: null } };
  assert.throws(() => moveTicket(t, "Ready", 1, "Foreman"), /held by a worker/);
  moveTicket(t, "Dropped", 1, "Foreman");
  assert.deepEqual([t.state, t.claim, t.log.at(-1)!.text], ["Dropped", null, "moved Build -> Dropped by Foreman"]);
  const p = { ...ticket(), parked: true };
  moveTicket(p, "Plan", 1, "board");
  assert.deepEqual([p.state, p.parked], ["Plan", false]);
  assert.throws(() => moveTicket(p, "Plan", 1, "board"), /cannot move/);
});

test("planner: Plan tickets get a planner, not a pool slot or a claim", () => {
  const plan = { ...ticket(), id: "F-1", state: "Plan" as const };
  const ready = ["F-2", "F-3"].map((id) => ({ ...ticket(), id, repo: `/r/${id}` }));
  const b: Board = { nextId: 9, tickets: [plan, ...ready] };
  assert.deepEqual(plannersDue(b), ["F-1"]);
  assert.deepEqual(nextDispatches(b, 2), ["F-2", "F-3"]); // the Plan ticket takes no slot
  plan.plannerThreadId = "pl";
  assert.deepEqual(plannersDue(b), []); // one planner per Plan ticket
  assert.equal(activeCount(b), 0);
  assert.deepEqual(nextDispatches(b, 2), ["F-2", "F-3"]);
  // The planner proposes and raises cards without a claim; other threads cannot.
  const item = JSON.stringify({ title: "A", kind: "code", repo: "/r/a", acceptance: "ok" });
  assert.throws(() => proposePlan(plan, "x", [item], 1, b), /only the thread that holds/);
  proposePlan(plan, "pl", [item], 1, b);
  assert.equal(plan.claim, null);
  decide(plan, 0, 2);
  assert.deepEqual(addPlanTickets(b, plan, 2), ["F-9"]);
  assert.equal(plan.state, "Plan"); // stays as the PM card
  assert.deepEqual(plan.items, ["F-9"]);
  assert.deepEqual(plannersDue(b), []);
  assert.throws(() => proposePlan(plan, "pl", [item], 3, b), /already approved/);
});

test("planner: the Plan ticket moves to Done when all items are Done or Dropped", () => {
  const plan = { ...ticket(), id: "F-1", state: "Plan" as const, plannerThreadId: "pl", items: ["F-2", "F-3"] };
  const a = { ...ticket(), id: "F-2", state: "Done" as const };
  const c: Ticket = { ...ticket(), id: "F-3", state: "Build" };
  const b: Board = { nextId: 4, tickets: [plan, a, c] };
  assert.deepEqual(settlePlans(b, 1), []);
  c.state = "Dropped";
  assert.deepEqual(settlePlans(b, 2), ["F-1"]);
  assert.equal(plan.state, "Done");
  assert.ok(archiveDue(plan.state)); // the server archives the planner thread (archiveWorkers includes plannerThreadId)
  assert.deepEqual(settlePlans({ nextId: 2, tickets: [{ ...ticket(), state: "Plan" }] }, 3), []); // no items yet: stays
});

test("planner handoff: planOf finds the open plan of an item; plannerBrief has the note, item states and open plan texts", () => {
  const plan: Ticket = { ...ticket(), id: "F-1", title: "Big", state: "Plan", plannerThreadId: "pl", items: ["F-2", "F-3"], plannerNote: { text: "chose A", at: 0 } };
  const a: Ticket = { ...ticket(), id: "F-2", title: "API", state: "Done", body: "Goal: api" };
  const c: Ticket = { ...ticket(), id: "F-3", title: "UI", state: "Build", body: "Goal: ui" };
  const b: Board = { nextId: 4, tickets: [plan, a, c] };
  assert.equal(planOf(b, "F-2")?.id, "F-1");
  assert.equal(planOf(b, "F-1"), null); // not an item
  const brief = plannerBrief(plan, b.tickets);
  assert.match(brief, /chose A/);
  assert.match(brief, /F-2 \[Done\] API/);
  assert.match(brief, /F-3 \[Build\] UI/);
  assert.match(brief, /Goal: ui/);
  assert.doesNotMatch(brief, /Goal: api/); // Done items have no plan text
  c.state = "Dropped";
  assert.equal(planOf(b, "F-2"), null); // all items over: the plan settles, no handoff
  plan.plannerNote = null;
  assert.match(plannerBrief(plan, b.tickets), /Handoff note: none yet/);
});

test("toDo: the body's To do line, else its first sentence", () => {
  assert.equal(toDo("Context here.\nTo do: add kebabCase to src/text.js. Then tests."), "add kebabCase to src/text.js.");
  assert.equal(toDo("Compare f20.png with the mockup. Fix three things."), "Compare f20.png with the mockup.");
  assert.equal(toDo("no period at all"), "no period at all");
  assert.equal(toDo(""), "");
});

test("draft: planner only; bad headings and cycles refused; edit re-checks; mark ready is all or nothing", () => {
  const plan: Ticket = { ...ticket(), id: "F-1", state: "Plan", claim: null, jira: "DB-9", plannerThreadId: "pl", items: ["F-2"] };
  const b: Board = { nextId: 10, tickets: [plan, { ...ticket(), id: "F-2", state: "Done" }] };
  const body = "## Goal\nShip A.\n## Steps\n1. Do A.\n## Acceptance checks\nnpm test passes.";
  const d = (o: object) => JSON.stringify({ kind: "code", repo: "/r", body, ...o });
  assert.deepEqual(missingHeadings("**Goal**: x\nSteps:\n1. y"), ["Acceptance checks"]);
  assert.throws(() => setDrafts(b, plan, "x", [d({ key: "a", title: "A" })], 1), /only its planner/);
  assert.throws(() => setDrafts(b, plan, "pl", [d({ key: "a", title: "A", body: "## Goal\nx" })], 1), /headings Steps, Acceptance checks/);
  assert.throws(() => setDrafts(b, plan, "pl", [d({ key: "a", title: "A", dependsOn: ["b"] }), d({ key: "b", title: "B", dependsOn: ["a"] })], 1), /cycle/);
  assert.throws(() => setDrafts(b, plan, "pl", [d({ key: "a", title: "A", dependsOn: ["zz"] })], 1), /no ticket ZZ/);
  const long = (n: number) => `## Goal\n${"g".repeat(n)}\n## Steps\n1. Do A.\n## Acceptance checks\nnpm test passes.`;
  assert.throws(() => setDrafts(b, plan, "pl", [d({ key: "a", title: "A", body: long(301) })], 1), /Draft a: line 2 has 301 characters.*Split it into shorter lines or bullets\./);
  assert.equal(plan.drafts, undefined);
  setDrafts(b, plan, "pl", [d({ key: "a", title: "A", body: long(300) })], 1);
  assert.equal(plan.drafts!.length, 1);
  setDrafts(b, plan, "pl", [d({ key: "a", title: "A", project: "p1" }), d({ key: "b", title: "B", dependsOn: ["a", "F-2"] })], 1);
  assert.equal(plan.drafts!.length, 2);
  // A human edit that makes a cycle changes nothing.
  assert.throws(() => editDraft(b, plan, "a", { dependsOn: ["b"] }, 2, "board"), /cycle/);
  assert.throws(() => editDraft(b, plan, "a", { body: "no headings" }, 2, "board"), /heading/);
  assert.throws(() => editDraft(b, plan, "a", { body: long(301) }, 2, "board"), /line 2 has 301/);
  assert.equal(plan.drafts![0].dependsOn, undefined);
  editDraft(b, plan, "a", { title: "A2" }, 2, "board");
  assert.equal(plan.drafts![0].title, "A2");
  // Atomic: a cycle in the stored drafts (bad stored data) adds nothing.
  const good = plan.drafts!;
  plan.drafts = [{ ...good[0], dependsOn: ["b"] }, good[1]];
  assert.throws(() => markReady(b, plan, 3, "board"), /cycle/);
  assert.equal(b.tickets.length, 2);
  assert.equal(b.nextId, 10);
  assert.deepEqual(plan.items, ["F-2"]);
  plan.drafts = good;
  assert.deepEqual(markReady(b, plan, 3, "board"), ["F-10", "F-11"]);
  assert.deepEqual(plan.items, ["F-2", "F-10", "F-11"]);
  assert.deepEqual(plan.drafts, []);
  const [a, bb] = b.tickets.slice(2);
  assert.equal(a.state, "Ready");
  assert.equal(a.projectTag, "p1");
  assert.equal(a.body, "## Goal\nShip A.\n## Steps\n1. Do A."); // checks section moved to acceptance
  assert.deepEqual(bb.dependsOn, ["F-10", "F-2"]);
  assert.deepEqual([a.acceptance, a.planId], [["npm test passes."], "F-1"]);
  assert.throws(() => markReady(b, plan, 4, "board"), /at least one draft/);
});

test("markOneReady: one draft becomes one Ready ticket; draft deps go first and are rewritten to the new F-id", () => {
  const body = "## Goal\nShip.\n## Steps\n1. Do.\n## Acceptance checks\nnpm test passes.";
  const dr = (key: string, dependsOn?: string[]) => ({ key, title: key.toUpperCase(), kind: "code" as const, repo: "/r", body, ...(dependsOn ? { dependsOn } : {}) });
  const plan: Ticket = { ...ticket(), id: "F-1", state: "Plan", plannerThreadId: "pl", items: [], drafts: [dr("a", ["F-2"]), dr("b", ["a"]), dr("c")] };
  const b: Board = { nextId: 10, tickets: [plan, { ...ticket(), id: "F-2", state: "Done" }] };
  // A draft that waits on an unmarked draft is refused; nothing changes.
  assert.throws(() => markOneReady(b, plan, "b", 1, "board"), /Mark a ready first\./);
  assert.deepEqual([b.tickets.length, b.nextId, plan.drafts!.length, plan.items], [2, 10, 3, []]);
  assert.throws(() => markOneReady(b, plan, "zz", 1, "board"), /no draft "zz"/);
  // Marking "a" adds exactly one Ready ticket, keeps its F-id dep and rewrites b's dep.
  assert.equal(markOneReady(b, plan, "a", 2, "board"), "F-10");
  assert.equal(b.tickets.length, 3);
  const a = b.tickets[2];
  assert.deepEqual([a.id, a.state, a.dependsOn, a.planId], ["F-10", "Ready", ["F-2"], "F-1"]);
  assert.deepEqual(plan.drafts!.map((d) => [d.key, d.dependsOn]), [["b", ["F-10"]], ["c", undefined]]);
  assert.deepEqual(plan.items, ["F-10"]);
  assert.match(plan.log.at(-1)!.text, /draft a marked ready by board: F-10/);
  // Marking "b" then makes a ticket that depends on F-10.
  assert.equal(markOneReady(b, plan, "b", 3, "board"), "F-11");
  assert.deepEqual(b.tickets[3].dependsOn, ["F-10"]);
  assert.deepEqual(plan.drafts!.map((d) => d.key), ["c"]);
  assert.equal(markOneReady(b, plan, "c", 4, "board"), "F-12");
  assert.deepEqual([plan.drafts, plan.items], [[], ["F-10", "F-11", "F-12"]]);
  plan.state = "Done";
  assert.throws(() => markOneReady(b, plan, "c", 5, "board"), /not Plan/);
});

test("ask routes to the item's planner, else refuses toward needs; answer is planner only and refused on Needs human", () => {
  const plan: Ticket = { ...ticket(), id: "F-1", state: "Plan", plannerThreadId: "pl", items: ["F-2"] };
  const item: Ticket = { ...ticket(), id: "F-2" };
  const lone: Ticket = { ...ticket(), id: "F-3" };
  const b: Board = { nextId: 4, tickets: [plan, item, lone] };
  claim(item, "w", 1);
  claim(lone, "w3", 1);
  assert.throws(() => askPlanner(b, "F-2", "x", "Which file?", "Two fit.", 2), /only the thread that holds the claim/);
  assert.throws(() => askPlanner(b, "F-2", "w", "no question mark", "x", 2), /--question/);
  assert.equal(askPlanner(b, "f-2", "w", "Which file?", "Two fit.", 2), "pl");
  assert.match(item.log.at(-1)!.text, /asked planner: Which file\?/);
  assert.throws(() => askPlanner(b, "F-3", "w3", "Which file?", "Two fit.", 2), /no planner.*bb factory needs F-3/);
  assert.throws(() => answerWorker(b, "F-2", "w", "a.ts", 3), /only its planner/);
  assert.throws(() => answerWorker(b, "F-3", "pl", "a.ts", 3), /only its planner \(none\)/);
  assert.throws(() => answerWorker(b, "F-2", "pl", " ", 3), /--text/);
  assert.equal(answerWorker(b, "F-2", "pl", "a.ts", 3), "w");
  assert.match(item.log.at(-1)!.text, /planner answered: a.ts/);
  item.state = "Needs human";
  assert.throws(() => answerWorker(b, "F-2", "pl", "a.ts", 4), /Needs human/);
});

test("move to front and start now: order, unpark, refused while blocked", () => {
  const b: Board = { nextId: 5, tickets: ["F-1", "F-2", "F-3", "F-4"].map((id) => ({ ...ticket(), id })) };
  prioritize(b, "F-3", null, 1, "board"); // Move to front
  assert.deepEqual(b.tickets.map((t) => t.id), ["F-3", "F-1", "F-2", "F-4"]);
  b.tickets[2].parked = true;
  startNow(b, "f-2", 2, "board");
  assert.deepEqual(b.tickets.map((t) => t.id), ["F-2", "F-3", "F-1", "F-4"]);
  assert.deepEqual([b.tickets[0].parked, b.tickets[0].log.at(-1)!.text], [false, "start now by board"]);
  assert.deepEqual(nextDispatches(b, 1), ["F-2"]);
  b.tickets[3].dependsOn = ["F-1"];
  assert.throws(() => startNow(b, "F-4", 3, "board"), /Blocked by F-1/);
  assert.equal(b.tickets[3].id, "F-4"); // order unchanged
  b.tickets[2].state = "Build";
  assert.throws(() => startNow(b, "F-1", 3, "board"), /Ready tickets only/);
});

test("planParts: body without the Acceptance checks section; one criterion per check", () => {
  assert.deepEqual(planParts("## Goal\nx\n## Acceptance checks\n- [ ] A works\n2. B works\n\n## Files\n- a.ts"), { body: "## Goal\nx\n\n## Files\n- a.ts", acceptance: ["A works", "B works"] });
  assert.deepEqual(planParts("**Goal**\ny\n**Acceptance checks**\n* one\nOut of scope:\n- two"), { body: "**Goal**\ny\n\nOut of scope:\n- two", acceptance: ["one"] });
  // Line-start labels with text after the colon (the F-68 shape).
  assert.deepEqual(planParts("Goal: g.\nAcceptance checks:\n- a -p b\n- c\nOut of scope: none."), { body: "Goal: g.\n\nOut of scope: none.", acceptance: ["a -p b", "c"] });
  // F-62 shape: every heading inline on one line.
  assert.deepEqual(planParts("Goal: split plans. Steps: 1. Add a helper. 2. Use it. Files: lib/factory.ts. Acceptance checks: - npm test passes - show prints the checks Out of scope: migration."), { body: "Goal: split plans. Steps: 1. Add a helper. 2. Use it. Files: lib/factory.ts.\nOut of scope: migration.", acceptance: ["npm test passes", "show prints the checks"] });
  assert.deepEqual(planParts("tests pass\n\n- page shows X"), { body: "", acceptance: ["tests pass", "page shows X"] });
});

test("plan items become description + criteria on both paths; show and the planner brief list the criteria", () => {
  const t = { ...ticket(), id: "F-1", state: "Plan" as const, jira: null };
  claim(t, "p1", 0);
  proposePlan(t, "p1", [JSON.stringify({ title: "A", kind: "code", repo: "/r", acceptance: "Goal: split plans. Steps: 1. Add a helper. 2. Use it. Files: lib/factory.ts. Acceptance checks: - npm test passes - show prints the checks Out of scope: migration." }), JSON.stringify({ title: "B", kind: "code", repo: "/r", acceptance: "tests pass" })], 1);
  decide(t, 0, 2);
  const b: Board = { nextId: 2, tickets: [t] };
  addPlanTickets(b, t, 2);
  const [a, c] = b.tickets.slice(1);
  assert.doesNotMatch(a.body, /Acceptance|npm test/);
  assert.deepEqual(a.acceptance, ["npm test passes", "show prints the checks"]);
  assert.deepEqual([c.body, c.acceptance], ["", ["tests pass"]]);
  const plan: Ticket = { ...ticket(), id: "F-5", state: "Plan", claim: null, plannerThreadId: "pl", items: [] };
  const b2: Board = { nextId: 6, tickets: [plan] };
  setDrafts(b2, plan, "pl", [JSON.stringify({ key: "x", title: "X", kind: "code", repo: "/r", body: "## Goal\ng\n## Steps\n1. s\n## Acceptance checks\n- one\n- two\n## Out of scope\nno push" })], 1);
  markReady(b2, plan, 2, "board");
  const x = b2.tickets[1];
  assert.equal(x.body, "## Goal\ng\n## Steps\n1. s\n\n## Out of scope\nno push");
  assert.deepEqual(x.acceptance, ["one", "two"]);
  assert.equal(bodyWithChecks(x), `${x.body}\n\nAcceptance checks:\n- one\n- two`);
  assert.equal(bodyWithChecks(c), "Acceptance checks:\n- tests pass");
  plan.items = [x.id];
  assert.match(plannerBrief(plan, b2.tickets), /Acceptance checks:\n- one\n- two/);
});

test("history: recordChange skips no-ops; Verify stores the criteria version it checks and its verdict", () => {
  const t = ticket();
  recordChange(t, "planner", "title", "t", "t", 1);
  assert.equal(t.history, undefined);
  recordChange(t, "worker", "dependsOn", "", "F-2", 1);
  assert.equal(criteriaVersion(t), 1);
  recordChange(t, "human", "acceptance", "a", "b", 2);
  assert.equal(criteriaVersion(t), 2);
  claim(t, "b", 3);
  run(t, "b", 0, 4);
  submit(t, "b", "n", 5);
  claim(t, "v", 6);
  assert.deepEqual(t.verify, { version: 2, at: 6 });
  reject(t, "v", "no", 7);
  assert.equal(t.verify?.verdict, "rejected");
  recordChange(t, "human", "acceptance", "b", "c", 8);
  claim(t, "b", 9);
  run(t, "b", 0, 10);
  submit(t, "b", "n", 11);
  claim(t, "v", 12);
  assert.deepEqual(t.verify, { version: 3, at: 12 }); // a new Verify run checks the new version
  run(t, "v", 0, 13);
  addOutput(t, "v", "commit", "abc", "", 14);
  submit(t, "v", "", 15);
  assert.equal(t.verify?.verdict, "passed");
});

test("ticket chat targets the claim holder and the planner; no chat when nothing holds the ticket", () => {
  const plan: Ticket = { ...ticket(), id: "F-1", state: "Plan", plannerThreadId: "thr_plan", items: ["F-2"] };
  const t: Ticket = { ...ticket(), id: "F-2", state: "Build", claim: { station: "build", threadId: "thr_w", since: 0, heartbeatAt: 0, nudgedAt: null } };
  const b: Board = { nextId: 3, tickets: [plan, t] };
  assert.deepEqual(chatTargets(b, t), { worker: { threadId: "thr_w", station: "build" }, planner: "thr_plan" });
  assert.equal(humanChat(b, "F-2", "worker", "  check the edge case ", 5), "thr_w");
  assert.deepEqual(t.log.at(-1), { at: 5, text: "human to build worker: check the edge case" });
  assert.equal(humanChat(b, "F-2", "planner", "why?", 6), "thr_plan");
  assert.deepEqual(chatTargets(b, plan).planner, "thr_plan");
  t.claim = { station: "verify", threadId: "pending-x", since: 0, heartbeatAt: 0, nudgedAt: null };
  assert.equal(chatTargets(b, t).worker, null, "a pending claim has no thread yet");
  t.claim = null;
  assert.equal(chatTargets(b, t).worker, null);
  const logs = t.log.length;
  assert.throws(() => humanChat(b, "F-2", "worker", "hi", 7), /no worker holds/);
  assert.throws(() => humanChat(b, "F-2", "planner", " ", 7), /Write a message/);
  assert.equal(t.log.length, logs, "a refused message is not logged");
});

test("planner edit proposals: siblings apply together, dismiss changes nothing, only the planner proposes", () => {
  const plan: Ticket = { ...ticket(), id: "F-1", state: "Plan", plannerThreadId: "pl", items: ["F-2", "F-3"] };
  const a: Ticket = { ...ticket(), id: "F-2", title: "A", acceptance: ["one"], planId: "F-1" };
  const c: Ticket = { ...ticket(), id: "F-3", title: "C", planId: "F-1", claim: { station: "build", threadId: "w", since: 0, heartbeatAt: 0, nudgedAt: null } };
  const other: Ticket = { ...ticket(), id: "F-4", title: "X" };
  const b: Board = { nextId: 5, tickets: [plan, a, c, other] };
  const parts = [JSON.stringify({ id: "F-2", acceptance: ["one", "two"], dependsOn: ["F-3"] }), JSON.stringify({ id: "f-3", title: "C2" })];
  // only the planner, only its own plan's tickets
  assert.throws(() => proposeEdit(b, "w", parts, "x", 1), /only a planner/);
  assert.throws(() => proposeEdit(b, undefined, parts, "x", 1), /only a planner/);
  assert.throws(() => proposeEdit(b, "pl", [JSON.stringify({ id: "F-4", title: "Y" })], "x", 1), /not a ticket of F-1/);
  assert.throws(() => proposeEdit(b, "pl", [JSON.stringify({ id: "F-2", dependsOn: ["F-2"] })], "x", 1), /itself/);
  const { proposal } = proposeEdit(b, "pl", parts, "order and criteria", 1);
  assert.equal(proposal.id, "E-1");
  // atomic: F-3 is held, so F-2 must not change either
  assert.throws(() => applyProposal(b, "F-1", "E-1", 2, "board"), /held/);
  assert.deepEqual(a.acceptance, ["one"]);
  assert.equal(a.dependsOn, undefined);
  // a cycle made after the proposal is refused at apply, with no change
  c.dependsOn = ["F-2"];
  c.claim = null;
  assert.throws(() => applyProposal(b, "F-1", "E-1", 2, "board"), /cycle/);
  assert.equal(a.history, undefined);
  c.dependsOn = undefined;
  applyProposal(b, "F-1", "E-1", 3, "board");
  assert.deepEqual(a.acceptance, ["one", "two"]);
  assert.deepEqual(a.dependsOn, ["F-3"]);
  assert.equal(c.title, "C2");
  assert.deepEqual((a.history as Ticket["history"])?.map((h) => [h.field, h.by, h.approvedBy]), [["acceptance", "planner", "board"], ["dependsOn", "planner", "board"]]);
  assert.deepEqual(plan.proposals, []);
  // dismiss leaves the tickets unchanged
  proposeEdit(b, "pl", [JSON.stringify({ id: "F-2", title: "New" })], "", 4);
  const before = structuredClone(b.tickets);
  dismissProposal(b, "F-1", "E-1", 5, "board");
  assert.deepEqual(b.tickets.filter((x) => x.id !== "F-1"), before.filter((x) => x.id !== "F-1"));
  assert.equal(a.title, "A");
  assert.deepEqual(plan.proposals, []);
  assert.throws(() => applyProposal(b, "F-1", "E-1", 6, "board"), /No proposal/);
});

test("nextPull: the Ready ticket dispatch starts next, or why none can", () => {
  const mk = (id: string, x: Partial<Ticket> = {}): Ticket => ({ ...ticket(), id, repo: `/${id}`, ...x });
  const pull = (ts: Ticket[], pool = 2) => nextPull({ nextId: 9, tickets: ts }, pool);
  assert.deepEqual(pull([]), { id: null, why: "Nothing ready" });
  // blocked first Ready ticket is skipped
  assert.deepEqual(pull([mk("F-1", { dependsOn: ["F-9"] }), mk("F-2")]), { id: "F-2", why: "Starts now" });
  // held (parked) ticket is skipped
  assert.deepEqual(pull([mk("F-1", { parked: true }), mk("F-2")]), { id: "F-2", why: "Starts now" });
  assert.deepEqual(pull([mk("F-1", { parked: true }), mk("F-2", { dependsOn: ["F-1"] })]), { id: null, why: "All blocked" });
  // repo lock: an active code ticket holds the repo
  const busy = mk("F-5", { repo: "/r" });
  claim(busy, "w", 1); // Ready -> Build, holds /r
  assert.deepEqual(pull([busy, mk("F-1", { repo: "/r" })], 5), { id: null, why: "Waits for the repo lock" });
  // full pool: the ticket is next, but waits
  assert.deepEqual(pull([busy, mk("F-1")], 1), { id: "F-1", why: "Waits for a free slot" });
  const nh = (id: string) => mk(id, { state: "Needs human" });
  assert.deepEqual(pull([nh("F-6"), nh("F-7"), nh("F-8"), nh("F-9"), nh("F-10"), nh("F-11"), mk("F-1")], 50).why, "Waits: Needs human is full");
});

test("design: a draft and a propose item pass their https link to the new ticket; non-https is refused", () => {
  const sec = "https://claude.ai/artifact/x#f-74";
  const plan: Ticket = { ...ticket(), id: "F-1", state: "Plan", claim: null, plannerThreadId: "pl" };
  const b: Board = { nextId: 10, tickets: [plan] };
  const body = "## Goal\nA.\n## Steps\n1. A.\n## Acceptance checks\nTests pass.";
  assert.throws(() => setDrafts(b, plan, "pl", [JSON.stringify({ key: "a", title: "A", kind: "code", repo: "/r", body, design: "http://x" })], 1), /Draft a: design must start with https:\/\//);
  setDrafts(b, plan, "pl", [JSON.stringify({ key: "a", title: "A", kind: "code", repo: "/r", body, design: sec })], 1);
  assert.throws(() => editDraft(b, plan, "a", { design: "ftp://x" }, 2, "board"), /https/);
  markReady(b, plan, 2, "board");
  assert.equal(b.tickets.find((t) => t.id === "F-10")!.design, sec);

  const t = { ...ticket(), state: "Plan" as const };
  claim(t, "p1", 0);
  const item = (design: string) => JSON.stringify({ title: "X", kind: "code", repo: "/r", acceptance: "ok", design });
  assert.throws(() => proposePlan(t, "p1", [item("www.x.com")], 1), /https/);
  proposePlan(t, "p1", [item(sec)], 1);
  decide(t, 0, 2);
  const b2: Board = { nextId: 5, tickets: [t] };
  addPlanTickets(b2, t, 2);
  assert.equal(b2.tickets[1].design, sec);
});

test("criterion verdicts: only the verifier records them; bad n, verdict or reason refused", () => {
  const t = ticket();
  t.acceptance = ["one", "two"];
  claim(t, "b", 1);
  assert.throws(() => setCriterion(t, "b", 1, "pass", "ok", 1), /only the verifier/); // the builder at Build
  run(t, "b", 0, 2);
  submit(t, "b", "n", 3);
  claim(t, "v", 4);
  assert.throws(() => setCriterion(t, "b", 1, "pass", "ok", 5), /only the thread that holds/);
  assert.throws(() => setCriterion(t, "x", 1, "pass", "ok", 5), /only the thread that holds/);
  assert.throws(() => setCriterion(t, "v", 0, "pass", "ok", 5), /1 to 2/);
  assert.throws(() => setCriterion(t, "v", 3, "pass", "ok", 5), /1 to 2/);
  assert.throws(() => setCriterion(t, "v", 1, "maybe", "ok", 5), /pass or fail/);
  assert.throws(() => setCriterion(t, "v", 1, "pass", "  ", 5), /--reason/);
  assert.throws(() => setCriterion(t, "v", 1, "pass", "x".repeat(201), 5), /--reason/);
  setCriterion(t, "v", 2, "fail", "test missing", 5);
  setCriterion(t, "v", 1, "pass", "test at line 9", 6);
  assert.deepEqual(t.verify?.criteria, [{ pass: true, reason: "test at line 9" }, { pass: false, reason: "test missing" }]);
  assert.match(bodyWithChecks(t), /- one \[pass: test at line 9\]\n- two \[fail: test missing\]/);
});

test("criterion verdicts: submit needs all pass; reject needs none; a new Verify run clears them", () => {
  const t = verifying();
  t.acceptance = ["one", "two"];
  addOutput(t, "v", "commit", "abc", "", 6);
  assert.throws(() => submit(t, "v", "", 7), /open or failed: 1, 2/);
  setCriterion(t, "v", 1, "pass", "ok", 7);
  setCriterion(t, "v", 2, "fail", "broken", 7);
  assert.throws(() => submit(t, "v", "", 7), /open or failed: 2/);
  reject(t, "v", "two fails", 8); // reject needs no full set
  claim(t, "b", 9);
  run(t, "b", 0, 10);
  submit(t, "b", "n", 11);
  claim(t, "v2", 12);
  assert.equal(t.verify?.criteria, undefined); // the new run starts with no verdicts
  run(t, "v2", 0, 13);
  addOutput(t, "v2", "commit", "abc", "", 13);
  setCriterion(t, "v2", 1, "pass", "ok", 14);
  setCriterion(t, "v2", 2, "pass", "fixed", 14);
  assert.equal(submit(t, "v2", "", 15), "Done"); // commit-only skips Shipping (F-81)
});
