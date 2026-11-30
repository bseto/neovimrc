import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { assertReadOnlyGh, readPr, READ_ONLY_GH, watchPr } from "./shipping.ts";
import type { Output, Ticket } from "./factory.ts";

const pr = (): Output => ({ kind: "pr", link: "https://github.com/o/r/pull/7", status: "open", final: false, checks: "pending", review: null, at: 1 });
const ship = (): Ticket => ({
  id: "F-1", title: "t", body: "", jira: null, repo: "/r", projectId: "p", state: "Shipping", claim: null,
  builderThreadId: null, rework: false, attempts: 0, handoff: "", summary: null, evidence: [], needs: null, outputs: [pr()], log: [],
});

test("the watcher runs only read-only gh subcommands", () => {
  for (const p of READ_ONLY_GH) assert.doesNotThrow(() => assertReadOnlyGh(["gh", ...p, "https://x", "--json", "state"]));
  const writes = [["pr", "comment"], ["pr", "review"], ["pr", "merge"], ["pr", "close"], ["pr", "edit"], ["pr", "ready"], ["pr", "create"], ["run", "rerun"], ["workflow", "run"], ["api", "-X", "POST"], ["issue", "comment"], ["pr", "checkout"]];
  for (const w of writes) assert.throws(() => assertReadOnlyGh(["gh", ...w, "7"]), /read-only/);
  assert.throws(() => assertReadOnlyGh(["git", "push"]), /read-only/);
  assert.throws(() => assertReadOnlyGh(["gh", "pr", "view", "7", "--comment"]), /read-only/);
});

test("server.ts reaches gh only through the read-only guard", async () => {
  const src = await readFile(new URL("../server.ts", import.meta.url), "utf8");
  const calls = src.split("\n").filter((l) => /["']gh["']/.test(l));
  assert.ok(calls.length >= 1);
  for (const l of calls) assert.match(l, /ghRead\(/, `gh used outside ghRead: ${l.trim()}`);
});

test("a CI failure moves a Shipping ticket to Needs human with the full card", () => {
  const t = ship();
  assert.equal(watchPr(t, t.outputs[0], { failing: ["build", "lint"], feedback: [] }, 5), true);
  assert.equal(t.state, "Needs human");
  assert.equal(t.needs?.from, "Shipping");
  assert.match(t.needs!.ask, /CI failed.*\?$/);
  assert.ok(t.needs!.why && t.needs!.where?.includes("pull/7"));
  assert.ok(t.needs!.options.some((o) => o.to === "Shipping") && t.needs!.options.some((o) => o.to === "Ready"));
  assert.match(t.summary!.headline, /^To do:/);
});

test("passing CI and no comments raise no card", () => {
  const t = ship();
  assert.equal(watchPr(t, t.outputs[0], { failing: [], feedback: [] }, 5), false);
  assert.equal(t.state, "Shipping");
});

test("the same failure raises one card; a new failure or a fixed-then-broken PR raises another", () => {
  const t = ship();
  const o = t.outputs[0];
  watchPr(t, o, { failing: ["build"], feedback: [] }, 5);
  t.state = "Shipping"; t.needs = null; // the board chose "Keep watching"
  assert.equal(watchPr(t, o, { failing: ["build"], feedback: [] }, 6), false);
  assert.equal(watchPr(t, o, { failing: ["build", "lint"], feedback: [] }, 7), true);
  t.state = "Shipping"; t.needs = null;
  watchPr(t, o, { failing: [], feedback: [] }, 8); // fixed: re-arm
  assert.equal(watchPr(t, o, { failing: ["lint", "build"], feedback: [] }, 9), true);
});

test("new review comments raise a card; old ones do not", () => {
  const t = ship();
  const o = t.outputs[0];
  const one = { failing: [], feedback: [{ author: "ann", body: "Please rename this.", url: "https://github.com/o/r/pull/7#c1" }] };
  assert.equal(watchPr(t, o, one, 5), true);
  assert.match(t.needs!.ask, /review comments/);
  t.state = "Shipping"; t.needs = null;
  assert.equal(watchPr(t, o, one, 6), false);
  assert.equal(watchPr(t, o, { failing: [], feedback: [...one.feedback, ...one.feedback] }, 7), true);
});

test("only Shipping tickets with a non-final PR are watched", () => {
  const t = ship();
  t.state = "Verify";
  assert.equal(watchPr(t, t.outputs[0], { failing: ["x"], feedback: [] }, 5), false);
  t.state = "Shipping"; t.outputs[0].final = true;
  assert.equal(watchPr(t, t.outputs[0], { failing: ["x"], feedback: [] }, 5), false);
});

test("readPr picks failed checks and non-empty comments", () => {
  const r = readPr({ statusCheckRollup: [{ name: "build", conclusion: "FAILURE" }, { name: "lint", conclusion: "SUCCESS" }, { context: "ci/x", state: "ERROR" }], comments: [{ author: { login: "a" }, body: "hi", url: "u" }, { body: " " }], reviews: [{ author: { login: "b" }, body: "", url: "v" }] });
  assert.deepEqual(r.failing, ["build", "ci/x"]);
  assert.equal(r.feedback.length, 1);
});
