import { test } from "node:test";
import assert from "node:assert/strict";
import { blockedBy, checkDeps, findCycle, graphOf, graphText, parseDeps, topoOrder, type DepNode } from "./deps.ts";
import { addBatch, nextDispatches, plannersDue, type Board, type Ticket } from "./factory.ts";

const n = (id: string, dependsOn: string[] = [], state = "Ready"): DepNode => ({ id, state, dependsOn, log: [] });
const mk = (id: string, dependsOn: string[] = [], state: Ticket["state"] = "Ready"): Ticket => ({
  id, title: id, body: "", jira: null, repo: `/r/${id}`, projectId: "p", state, dependsOn, claim: null,
  builderThreadId: null, rework: false, attempts: 0, handoff: "", summary: null, evidence: [], needs: null, outputs: [], log: [],
});

test("cycles of 2 and 3 are refused with the cycle path", () => {
  const nodes = [n("F-3"), n("F-5", ["F-3"]), n("F-7", ["F-5"])];
  assert.throws(() => checkDeps(nodes, new Map([["F-3", ["F-5"]]])), /cycle F-3 -> F-5 -> F-3\./);
  assert.throws(() => checkDeps(nodes, new Map([["F-3", ["F-7"]]])), /cycle F-3 -> F-7 -> F-5 -> F-3\./);
  assert.deepEqual(findCycle(graphOf(nodes)), null);
});

test("self-reference and unknown ids are refused; good edits pass", () => {
  const nodes = [n("F-1"), n("F-2")];
  assert.throws(() => checkDeps(nodes, new Map([["F-1", ["F-1"]]])), /cannot depend on itself/);
  assert.throws(() => checkDeps(nodes, new Map([["F-1", ["F-9"]]])), /no ticket F-9/);
  checkDeps(nodes, new Map([["F-1", ["F-2"]], ["F-3", ["F-1", "F-2"]]])); // F-3 is new
  assert.deepEqual(parseDeps(" f-2, F-2 ,,F-3"), ["F-2", "F-3"]);
});

test("topological order puts dependencies first and throws on a cycle", () => {
  assert.deepEqual(topoOrder(graphOf([n("a", ["c", "b"]), n("b", ["c"]), n("c"), n("d")])), ["c", "b", "a", "d"]);
  assert.throws(() => topoOrder(graphOf([n("a", ["b"]), n("b", ["a"])])), /cycle a -> b -> a/);
});

test("blocked = any dependency that is not Done; an archived Done is Done", () => {
  const archived = { ...n("F-3", [], "Archived"), log: [{ text: "archived from Done" }] };
  const nodes = [n("F-1", [], "Done"), n("F-2", [], "Verify"), archived, n("F-4", [], "Dropped")];
  assert.deepEqual(blockedBy({ dependsOn: ["F-1", "F-2", "F-3", "F-4", "F-9"] }, nodes), ["F-2", "F-4", "F-9"]);
  assert.match(graphText([n("A", ["B"]), n("B", [], "Done")]), /^\[ \] A Ready\n  \[x\] B Done$/);
});

test("auto-dispatch never starts a blocked ticket, and starts it once the dependency is Done", () => {
  const b: Board = { nextId: 9, tickets: [mk("F-1"), mk("F-2", ["F-1"]), mk("F-3", ["F-2"], "Plan")] };
  assert.deepEqual(nextDispatches(b, 5), ["F-1"]);
  b.tickets[0].state = "Done";
  assert.deepEqual(nextDispatches(b, 5), ["F-2"]);
  assert.deepEqual(plannersDue(b), []); // a blocked Plan ticket gets no planner either
  b.tickets[1].state = "Done";
  assert.deepEqual(plannersDue(b), ["F-3"]); // Plan tickets start a planner, not a pool worker
  assert.deepEqual(nextDispatches(b, 5), []);
});

test("batch add: local keys become ids; any bad item or cycle adds nothing", () => {
  const b: Board = { nextId: 5, tickets: [mk("F-4")] };
  const item = (key: string, dependsOn: string[] = []) => ({ key, title: key, repo: "/r", dependsOn });
  const before = structuredClone(b);
  assert.throws(() => addBatch(b, [item("a"), item("b", ["c"]), item("c", ["b"])], "p", 1), /cycle F-6 -> F-7 -> F-6/);
  assert.throws(() => addBatch(b, [item("a"), item("b", ["nope"])], "p", 1), /no ticket NOPE/);
  assert.throws(() => addBatch(b, [item("a"), item("a")], "p", 1), /used twice/);
  assert.throws(() => addBatch(b, [item("a"), { ...item("b"), title: "" }], "p", 1), /needs a title/);
  assert.deepEqual(b, before);
  assert.deepEqual(addBatch(b, [item("api", ["F-4"]), item("ui", ["api"]), item("docs", ["api", "ui"])], "p", 1), { api: "F-5", ui: "F-6", docs: "F-7" });
  assert.deepEqual(b.tickets.map((t) => [t.id, t.state, t.dependsOn]), [["F-4", "Ready", []], ["F-5", "Ready", ["F-4"]], ["F-6", "Ready", ["F-5"]], ["F-7", "Ready", ["F-5", "F-6"]]]);
  assert.equal(b.nextId, 8);
});
