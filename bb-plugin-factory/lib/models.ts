// Model and effort per stage. Precedence for each field: ticket > project > repo > column. No bb imports, so node --test runs it.


/** The stages that have a default. Ready, Needs human and Done have none. "ship" is the Shipping column (no worker is spawned for it). */
export const STAGES = ["plan", "build", "verify", "ship"] as const;
export type Stage = (typeof STAGES)[number];
export const STAGE_LABEL: Record<Stage, string> = { plan: "Plan", build: "Build", verify: "Verify", ship: "Shipping" };
export const MODELS = ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"] as const;
export const EFFORTS = ["low", "medium", "high"] as const;
export type Effort = (typeof EFFORTS)[number];
/** Each field is optional: an unset field falls through to the next level. */
export type Setting = { model?: string; effort?: Effort };
export type Stages = Partial<Record<Stage, Setting>>;
export type ModelSettings = {
  column: Record<Stage, Required<Setting>>;
  /** key: repo tag */
  repos: Record<string, Stages>;
  /** key: "<repo tag>/<project tag>" */
  projects: Record<string, Stages>;
};
export const DEFAULT_MODELS: ModelSettings = {
  column: {
    plan: { model: "claude-opus-5-5", effort: "high" },
    build: { model: "claude-sonnet-5-5", effort: "medium" },
    verify: { model: "claude-opus-5-5", effort: "medium" }, // a different model from build checks more independently
    ship: { model: "claude-haiku-5-5", effort: "low" },
  },
  repos: {},
  projects: {},
};
/** One-time fix for settings stored before verify defaulted to Opus: verify Sonnet that only mirrors build becomes Opus. Returns true when it changed cfg. */
export function migrateVerifyModel(cfg: ModelSettings): boolean {
  const { build, verify } = cfg.column;
  if (verify.model !== "claude-sonnet-5-5" || build.model !== verify.model) return false;
  verify.model = "claude-opus-5-5";
  return true;
}
export type Source = "ticket" | "project" | "repo" | "column";
export type Resolved = { model: string; effort: Effort; from: { model: Source; effort: Source } };
type Tagged = { repo: string; repoTag?: string; projectTag?: string; models?: Stages };

/** A ticket's repo tag: the one set on it, else the folder name of its repo path. */
export const repoTagOf = (t: Pick<Tagged, "repo" | "repoTag">) => t.repoTag || (t.repo.split("/").filter(Boolean).at(-1) ?? t.repo);
/** The ticket's design doc link: its own section link, else the project (repo tag) URL, else null. */
export const designOf = (t: Pick<Tagged, "repo" | "repoTag"> & { design?: string }, docs: Record<string, string> | undefined) => t.design || docs?.[repoTagOf(t)] || null;
export const projectKey = (repoTag: string, projectTag: string) => `${repoTag}/${projectTag}`;

export function resolve(cfg: ModelSettings, t: Tagged, stage: Stage): Resolved {
  const repoTag = repoTagOf(t);
  const levels: [Source, Setting | undefined][] = [
    ["ticket", t.models?.[stage]],
    ["project", t.projectTag ? cfg.projects[projectKey(repoTag, t.projectTag)]?.[stage] : undefined],
    ["repo", cfg.repos[repoTag]?.[stage]],
    ["column", cfg.column[stage]],
  ];
  const pick = <K extends keyof Setting>(k: K) => {
    const hit = levels.find(([, s]) => s?.[k] !== undefined)!; // the column level always has both
    return [hit[1]![k]!, hit[0]] as const;
  };
  const [model, mFrom] = pick("model");
  const [effort, eFrom] = pick("effort");
  return { model, effort, from: { model: mFrom, effort: eFrom } };
}

/** "claude-sonnet-5-5" -> "Sonnet 5.5". Unknown ids show as they are. */
export const modelLabel = (id: string) => id.replace(/^claude-(\w)(\w*)-(\d+)-(\d+)$/, (_, a: string, b: string, x: string, y: string) => `${a.toUpperCase()}${b} ${x}.${y}`);
export const chip = (r: Pick<Resolved, "model" | "effort">) => `${modelLabel(r.model)} · ${r.effort}`;

/** Checks a human's edit; throws a message for the board. */
export function validateSetting(s: Setting): void {
  if (s.model !== undefined && !(MODELS as readonly string[]).includes(s.model)) throw new Error(`Model must be one of ${MODELS.join(", ")}.`);
  if (s.effort !== undefined && !(EFFORTS as readonly string[]).includes(s.effort)) throw new Error(`Effort must be one of ${EFFORTS.join(", ")}.`);
}

const clean = (st: Stages) => { for (const k of STAGES) if (st[k] && st[k]!.model === undefined && st[k]!.effort === undefined) delete st[k]; };

/** Sets or clears (null) one field at one level. Column fields cannot be cleared. */
export function applySetting(
  cfg: ModelSettings, ticket: { models?: Stages } | null,
  scope: "column" | "repo" | "project" | "ticket", key: string, stage: Stage, field: "model" | "effort", value: string | null,
): void {
  if (value !== null) validateSetting({ [field]: value });
  if (scope === "column") {
    if (value === null) throw new Error("A column default cannot be cleared; pick a value.");
    (cfg.column[stage] as Record<string, string>)[field] = value;
    return;
  }
  let stages: Stages;
  if (scope === "ticket") stages = (ticket!.models ??= {});
  else stages = ((scope === "repo" ? cfg.repos : cfg.projects)[key] ??= {});
  const s = (stages[stage] ??= {});
  if (value === null) delete s[field];
  else (s as Record<string, string>)[field] = value;
  clean(stages);
  if (scope === "ticket" && Object.keys(stages).length === 0) delete ticket!.models;
  if (scope !== "ticket") { const m = scope === "repo" ? cfg.repos : cfg.projects; if (Object.keys(m[key]).length === 0) delete m[key]; }
}

/** The text of a link to one output: it names what the link opens. */
export const outputLinkLabel = (kind: string): string =>
  ({ commit: "View commit", report: "Open report", doc: "Open doc", pr: "Open PR", jira: "Open Jira" } as Record<string, string>)[kind] ?? "Open output";

/** The Jira issue page for a key such as DB-123. */
export const jiraUrl = (key: string): string => `https://stackadapt.atlassian.net/browse/${encodeURIComponent(key.trim())}`;
