import { test } from "node:test";
import assert from "node:assert/strict";
import { decisionOf, matches, prCounts } from "./team.ts";

const pr = (state: "draft" | "open" | "merged" | "closed") => ({ state });
type Arg = Parameters<typeof decisionOf>[0];
const base = { id: "i1", createdAt: 1, threadId: "t", turnId: "u", statusReason: null, resolvedAt: 2 };

test("prCounts orders merged, open, draft, closed", () => {
  assert.equal(prCounts([pr("closed"), pr("merged"), pr("merged"), pr("draft"), pr("open")]), "2 merged · 1 open · 1 draft · 1 closed");
  assert.equal(prCounts([]), "");
});

test("matches checks title and status, ignoring case", () => {
  assert.equal(matches({ title: "Fix Login", status: null }, "login"), true);
  assert.equal(matches({ title: "x", status: "Waiting for CI" }, "ci"), true);
  assert.equal(matches({ title: "x", status: null }, "y"), false);
});

test("decisionOf reads a provider question by option label and free text", () => {
  const i = {
    ...base,
    status: "resolved",
    payload: { kind: "user_question", questions: [{ id: "q", prompt: "Which DB?", allowFreeText: true, multiSelect: false, required: true, options: [{ label: "Postgres", value: "pg" }] }] },
    resolution: { kind: "user_answer", answers: { q: { selected: ["pg"], freeText: "v16" } } },
  } as unknown as Arg;
  assert.deepEqual(decisionOf(i), { question: "Which DB?", answer: "Postgres, v16" });
});

test("decisionOf reads a plugin form", () => {
  const i = {
    ...base,
    status: "resolved",
    payload: { kind: "plugin", title: "Ship it?", data: null },
    resolution: { kind: "plugin_submitted", description: { detail: "Yes" } },
  } as unknown as Arg;
  assert.deepEqual(decisionOf(i), { question: "Ship it?", answer: "Yes" });
});

test("decisionOf gives null for a pending interaction", () => {
  const i = { ...base, status: "pending", payload: { kind: "plugin", title: "Ship it?", data: null }, resolution: null } as unknown as Arg;
  assert.equal(decisionOf(i), null);
});
