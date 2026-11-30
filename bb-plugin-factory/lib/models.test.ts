import assert from "node:assert/strict";
import { test } from "node:test";
import { applySetting, chip, DEFAULT_MODELS, jiraUrl, migrateVerifyModel, modelLabel, outputLinkLabel, repoTagOf, resolve, type ModelSettings } from "./models.ts";

const cfg = (): ModelSettings => structuredClone(DEFAULT_MODELS);
const t = { repo: "/x/elastic-consumer", projectTag: "backfill-v2" };

test("column default applies when nothing else is set", () => {
  const r = resolve(cfg(), t, "build");
  assert.deepEqual(r, { model: "claude-sonnet-5-5", effort: "medium", from: { model: "column", effort: "column" } });
});

test("precedence: ticket > project > repo > column", () => {
  const c = cfg();
  c.repos["elastic-consumer"] = { build: { model: "claude-opus-5-5", effort: "high" } };
  assert.equal(resolve(c, t, "build").from.model, "repo");
  c.projects["elastic-consumer/backfill-v2"] = { build: { model: "claude-haiku-5-5", effort: "low" } };
  assert.equal(resolve(c, t, "build").model, "claude-haiku-5-5");
  const tk = { ...t, models: { build: { model: "claude-sonnet-5-5" as const } } };
  const r = resolve(c, tk, "build");
  assert.deepEqual(r, { model: "claude-sonnet-5-5", effort: "low", from: { model: "ticket", effort: "project" } }); // fields resolve independently
});

test("a project setting does not leak to a ticket without that project, or to another repo", () => {
  const c = cfg();
  c.projects["elastic-consumer/backfill-v2"] = { verify: { effort: "high" } };
  assert.equal(resolve(c, { repo: "/x/elastic-consumer" }, "verify").effort, "medium");
  assert.equal(resolve(c, { repo: "/x/other", projectTag: "backfill-v2" }, "verify").effort, "medium");
  assert.equal(resolve(c, t, "verify").effort, "high");
});

test("stages resolve apart", () => {
  const c = cfg();
  c.repos["elastic-consumer"] = { build: { model: "claude-opus-5-5" } };
  assert.equal(resolve(c, t, "verify").model, "claude-opus-5-5");
});

test("default settings give build and verify different models", () => {
  assert.notEqual(resolve(cfg(), t, "build").model, resolve(cfg(), t, "verify").model);
});

test("migration moves a stored verify Sonnet (same as build) to Opus once; other choices stay", () => {
  const c = cfg();
  c.column.verify.model = "claude-sonnet-5-5";
  assert.equal(migrateVerifyModel(c), true);
  assert.equal(c.column.verify.model, "claude-opus-5-5");
  assert.equal(migrateVerifyModel(c), false);
  const h = cfg();
  h.column.verify.model = "claude-haiku-5-5";
  assert.equal(migrateVerifyModel(h), false);
  assert.equal(h.column.verify.model, "claude-haiku-5-5");
  const o = cfg();
  o.column.build.model = "claude-opus-5-5";
  o.column.verify.model = "claude-sonnet-5-5"; // differs from build: a real choice
  assert.equal(migrateVerifyModel(o), false);
  assert.equal(o.column.verify.model, "claude-sonnet-5-5");
});

test("repo tag falls back to the repo folder name; an explicit tag wins", () => {
  assert.equal(repoTagOf({ repo: "/a/b/neovimrc" }), "neovimrc");
  assert.equal(repoTagOf({ repo: "/a/b/neovimrc", repoTag: "nv" }), "nv");
});

test("labels and chips read like the design", () => {
  assert.equal(modelLabel("claude-sonnet-5-5"), "Sonnet 5.5");
  assert.equal(chip({ model: "claude-opus-5-5", effort: "high" }), "Opus 5.5 · high");
});

test("applySetting sets, clears and tidies empty levels; refuses bad values", () => {
  const c = cfg();
  const tk: { models?: ReturnType<typeof Object> } = {};
  applySetting(c, null, "repo", "r", "plan", "effort", "low");
  assert.deepEqual(c.repos.r, { plan: { effort: "low" } });
  applySetting(c, null, "repo", "r", "plan", "effort", null);
  assert.equal(c.repos.r, undefined);
  applySetting(c, tk, "ticket", "F-1", "build", "model", "claude-opus-5-5");
  assert.deepEqual(tk.models, { build: { model: "claude-opus-5-5" } });
  applySetting(c, tk, "ticket", "F-1", "build", "model", null);
  assert.equal(tk.models, undefined);
  assert.throws(() => applySetting(c, null, "column", "", "plan", "model", "gpt-4"), /Model must be/);
  assert.throws(() => applySetting(c, null, "column", "", "plan", "effort", "max"), /Effort must be/);
  assert.throws(() => applySetting(c, null, "column", "", "plan", "effort", null), /cannot be cleared/);
  applySetting(c, null, "column", "", "plan", "effort", "medium");
  assert.equal(c.column.plan.effort, "medium");
});

test("an output link names the kind it opens", () => {
  assert.deepEqual(["commit", "report", "doc", "pr", "jira"].map(outputLinkLabel), ["View commit", "Open report", "Open doc", "Open PR", "Open Jira"]);
});

test("jiraUrl links a key to its issue", () => {
  assert.equal(jiraUrl("DB-123"), "https://stackadapt.atlassian.net/browse/DB-123");
});
