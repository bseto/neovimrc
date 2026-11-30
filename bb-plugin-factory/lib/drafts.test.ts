import { test } from "node:test";
import assert from "node:assert/strict";
import { draftGraph, joinPlan, splitPlan } from "./drafts.ts";

const BODY = "## Goal\nA thing.\n\n## Steps\n1. Do it.\n\n## Acceptance checks\n- npm test passes\n- [ ] page shows X\n\n## Out of scope\nNo push.";

test("splitPlan takes out the checks; joinPlan puts them back before Out of scope", () => {
  const { plan, checks } = splitPlan(BODY);
  assert.deepEqual(checks, ["npm test passes", "page shows X"]);
  assert.equal(plan, "## Goal\nA thing.\n\n## Steps\n1. Do it.\n\n## Out of scope\nNo push.");
  assert.equal(joinPlan(plan, checks), "## Goal\nA thing.\n\n## Steps\n1. Do it.\n\n## Acceptance checks\n- npm test passes\n- page shows X\n\n## Out of scope\nNo push.");
  assert.deepEqual(splitPlan(joinPlan(plan, ["a", " ", "b"])), { plan, checks: ["a", "b"] });
});

test("joinPlan appends when there is no Out of scope; splitPlan without checks keeps the body", () => {
  assert.equal(joinPlan("**Goal** x", ["c"]), "**Goal** x\n\n## Acceptance checks\n- c");
  assert.deepEqual(splitPlan("Goal: x"), { plan: "Goal: x", checks: [] });
});

test("draftGraph: topological order, a column per depth, F-id deps left out", () => {
  const r = draftGraph([{ key: "ui", dependsOn: ["api", "F-12"] }, { key: "api" }, { key: "doc", dependsOn: ["api"] }]);
  assert.equal(r.cycle, null);
  assert.deepEqual(r.nodes.map((n) => [n.key, n.level, n.row]), [["api", 0, 0], ["ui", 1, 0], ["doc", 1, 1]]);
  assert.deepEqual(r.edges, [{ from: "ui", to: "api", bad: false }, { from: "doc", to: "api", bad: false }]);
});

test("draftGraph: a cycle marks its nodes and edges red, and does not throw", () => {
  const r = draftGraph([{ key: "a", dependsOn: ["b"] }, { key: "b", dependsOn: ["a"] }, { key: "c", dependsOn: ["a"] }]);
  assert.deepEqual(r.cycle, ["a", "b", "a"]);
  assert.deepEqual(r.nodes.map((n) => [n.key, n.bad]), [["a", true], ["b", true], ["c", false]]);
  assert.deepEqual(r.edges.map((e) => e.bad), [true, true, false]);
});
