// Pure ticket rules: claims, gates, Needs human and the stall ladder. No bb imports, so node --test runs it.
import { realpath } from "node:fs/promises";
import { sep } from "node:path";
import { archivedFrom, criteriaVersion } from "./stamp.ts";
import { blockedBy, checkDeps, parseDeps } from "./deps.ts";

// Dropped is terminal: never dispatched, not a board column. Archived is a Done or Dropped ticket hidden from the board; it can return to the state it came from.
export const STATES = ["Plan", "Ready", "Build", "Verify", "Needs human", "Shipping", "Done", "Archived", "Dropped"] as const;
export type State = (typeof STATES)[number];
export const KINDS = ["code", "research", "review", "plan", "doc"] as const;
export type Kind = (typeof KINDS)[number];
export type Station = "plan" | "build" | "verify";
export const REASONS = ["decide", "approve-action", "stuck", "conflict"] as const;
export type Reason = (typeof REASONS)[number];

export type Evidence = {
  id: string;
  threadId: string;
  station: Station;
  command: string;
  exitCode: number;
  sha: string | null;
  logPath: string;
  logHash: string;
  tail: string;
  at: number;
  /** True when the command is the repo's fixed check, run in the repo root. Only that passes a code ticket's gate. */
  check?: boolean;
};
export type Claim = { station: Station; threadId: string; since: number; heartbeatAt: number; nudgedAt: number | null; checkedAt?: number; toolRenewals?: number };
/** Things the factory may do itself when the human clicks an option. Nothing else runs. */
export const ACTIONS = ["reload-plugin", "start-ticket", "retry-station"] as const;
export type Action = (typeof ACTIONS)[number];
/** `effect` says in plain words what happens next; `action` runs before the option applies. Old cards have no effect. */
export type Option = { label: string; to: State; effect?: string; action?: Action };
/** What the human reads on the card: a headline with a kind prefix, then at most 4 short bullets (v1 CoS status line). */
export type Summary = { headline: string; bullets: string[]; at: number };
/** `ask` is the question. Old cards have `next` instead of why/where. */
export type NeedsHuman = { kind: Reason; ask: string; why?: string; where?: string; steps?: string[]; next?: string; options: Option[]; from: State; at: number };
export type Ticket = {
  id: string;
  title: string;
  body: string;
  jira: string | null;
  /** Missing on old tickets: treated as code. */
  kind?: Kind;
  repo: string;
  /** Tag for model defaults; missing: the folder name of `repo`. */
  repoTag?: string;
  /** Optional sub-tag of the repo, e.g. backfill-v2. */
  projectTag?: string;
  /** Link to this ticket's section of the project design doc (https, may end in #section). Missing: the project URL. */
  design?: string;
  /** Per-stage model and effort overrides. They win over project, repo and column defaults. */
  models?: import("./models.ts").Stages;
  projectId: string;
  state: State;
  claim: Claim | null;
  builderThreadId: string | null;
  rework: boolean;
  attempts: number;
  /** Needs human cards raised since the last gate pass. */
  needsInRow?: number;
  /** Not auto-dispatched until a human starts it on the board. */
  parked?: boolean;
  /** Ticket ids that must be Done before this one starts. No cycles (checked on add and edit). */
  dependsOn?: string[];
  /** Plan ticket: the proposed breakdown, added as Ready tickets when the human approves. */
  plan?: PlanItem[];
  /** What Verify checks, one line each. Missing on old tickets: the window shows none. */
  acceptance?: string[];
  /** The Plan ticket that made this one. Old tickets have none; the board falls back to the plan's items. */
  planId?: string;
  /** Plan ticket: its planner thread. It holds no claim and no pool slot; archived when the Plan ticket is Done. */
  plannerThreadId?: string | null;
  /** Plan ticket: the ids its approved plan added. All Done or Dropped -> the Plan ticket is Done. */
  items?: string[];
  /** Plan ticket: the planner's handoff note (max PLAN_NOTE_LINES lines), injected after each context clear. */
  plannerNote?: { text: string; at: number } | null;
  /** Plan ticket: the planner's edit proposals for its tickets. Apply (board, Foreman or CoS) changes all parts at once. */
  proposals?: Proposal[];
  /** Plan ticket: the planner's draft items. Not tickets yet; mark_ready (board, Foreman or CoS) adds them all at once. */
  drafts?: Draft[];
  handoff: string;
  summary: Summary | null;
  evidence: Evidence[];
  needs: NeedsHuman | null;
  outputs: Output[];
  log: { at: number; text: string }[];
  /** Changes to the fields Verify depends on, oldest first. Missing on old tickets. */
  history?: Change[];
  /** The criteria version the newest Verify run checks, and its verdict once it ends. */
  verify?: { version: number; at: number; verdict?: "passed" | "rejected";
    /** One verdict per acceptance line, by index; null until the verifier records it. */
    criteria?: (Verdict | null)[] };
};
export type Verdict = { pass: boolean; reason: string };
export type ChangeBy = "board" | "Foreman" | "CoS" | "planner" | "worker" | "human" | "foreman"; // "human" and "foreman": entries stored before F-63
export type ChangeField = "title" | "description" | "acceptance" | "dependsOn" | "models" | "design";
export type Change = { at: number; by: ChangeBy; field: ChangeField; before: string; after: string; approvedBy?: string };
/** Adds a history entry; no entry when nothing changed. */
export function recordChange(t: Ticket, by: ChangeBy, field: ChangeField, before: string, after: string, now: number, approvedBy?: string): void {
  if (before !== after) (t.history ??= []).push({ at: now, by, field, before, after, ...(approvedBy ? { approvedBy } : {}) });
}
/** One ticket's part of a planner proposal: only the fields it sets change. */
export type ProposalPart = { id: string; title?: string; body?: string; acceptance?: string[]; dependsOn?: string[]; design?: string };
export type Proposal = { id: string; at: number; note: string; parts: ProposalPart[] };
/** `key` names the item for other items' dependsOn; dependsOn holds keys of this plan or existing F-ids. */
export type PlanItem = { title: string; kind: Kind; repo: string; acceptance: string; key?: string; dependsOn?: string[]; design?: string };
export const ITEM_KINDS = KINDS;
/** A draft item on a Plan ticket. `body` is the plan text (PLAN_HEADINGS); `project` becomes the ticket's projectTag. */
export type Draft = { key: string; title: string; kind: Kind; repo: string; project?: string; dependsOn?: string[]; body: string; design?: string };
export type Board = { nextId: number; tickets: Ticket[] };
export const OUTPUT_KINDS = ["pr", "report", "doc", "commit", "jira", "none"] as const;
export type OutputKind = (typeof OUTPUT_KINDS)[number];
/** What a ticket made. Status of pr and commit comes from gh and git, never from the agent. */
export type Output = { kind: OutputKind; link: string; status: string; final: boolean; reason?: string; checks?: string; review?: string | null; at: number;
  /** What the Shipping agent last flagged ("failing checks|comment count"), so one problem raises one card. */
  seen?: string };
/** The check command for the neovimrc repo (the factory's own code). Other repos set theirs in the "checks" setting. */
export const DEFAULT_CHECK = "cd bb-plugin-factory && npm test && npx tsc --noEmit -p .";
export const DEFAULT_POOL = 2; // default pool size: max active workers (plan + build + verify)
/** Research reports that moved from the old local docs folder into the design doc appendix (one-time migration). */
const MOVED_REPORTS = new Set(["F-11", "F-14", "F-40", "F-47"]);
/** Rewrites old local report links (bb-plugin-factory/<project>/docs/F-n-*.md) to `<design>#research-f-n`. True if any changed. */
export function migrateReportLinks(t: Ticket, design: string | undefined): boolean {
  let changed = false;
  for (const o of t.outputs) {
    const id = /\/docs\/(F-\d+)-[\w.-]+\.md$/.exec(o.link)?.[1];
    if (!design || id === undefined || !MOVED_REPORTS.has(id)) continue;
    o.link = `${design}#research-${id.toLowerCase()}`;
    changed = true;
  }
  return changed;
}
export const NEEDS_LIMIT = 5; // no new starts while this many cards wait
export const PR_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/;
const INFRA_PR = /^https:\/\/github\.com\/StackAdapt\/infra\/pull\//i;

// Same limits as the v1 CoS status line: lead + up to 4 bullets, one fact each, 600 chars total, no thread ids.
export const MAX_BULLETS = 4;
export const MAX_SUMMARY_LINE = 100;
const MAX_SUMMARY = 600;
const THREAD_REF = /\s*\(?\bthread:thr_[a-z0-9]+\)?|\bthr_[a-z0-9]+\b/gi;
export const SUMMARY_KIND = /^(Done|To do|Working|Failed|Waiting on [^:]{1,40}):\s*\S/i;

/** Validates and cleans a worker's human summary; throws a message the worker can act on. */
export function makeSummary(headline: string, bullets: string[], now: number): Summary {
  const clean = (s: string) => s.replace(THREAD_REF, "").replace(/^[-•*]\s*/, "").replace(/\s+/g, " ").trim();
  const h = clean(headline);
  const b = bullets.map(clean).filter(Boolean);
  if (!SUMMARY_KIND.test(h)) throw new Error(`--headline must start with "Done:", "To do:", "Working:", "Failed:" or "Waiting on <who>:", then one short sentence.`);
  if (b.length > MAX_BULLETS) throw new Error(`At most ${MAX_BULLETS} --bullet lines; you gave ${b.length}. One fact each.`);
  for (const l of [h, ...b]) if (l.length > MAX_SUMMARY_LINE) throw new Error(`Line too long (${l.length} > ${MAX_SUMMARY_LINE} chars, max ~12 words): "${l.slice(0, 40)}…"`);
  if ([h, ...b].join("\n").length > MAX_SUMMARY) throw new Error(`Summary is over ${MAX_SUMMARY} chars.`);
  return { headline: h, bullets: b, at: now };
}

const note = (t: Ticket, now: number, text: string) => void t.log.push({ at: now, text });

/** A plan ticket starts at the plan station, with or without a Jira key. */
export const startState = (kind?: Kind): State => (kind === "plan" ? "Plan" : "Ready");

export function stationFor(t: Ticket): Station | null {
  return t.state === "Plan" ? "plan" : t.state === "Ready" ? "build" : t.state === "Verify" ? "verify" : null;
}

/** Compare-and-set claim: only an unclaimed Ready or Verify ticket can be claimed. */
export function claim(t: Ticket, threadId: string, now: number): Station {
  const station = stationFor(t);
  if (station === null) throw new Error(`${t.id} is ${t.state}; only Plan, Ready or Verify tickets can be claimed.`);
  if (t.claim !== null) throw new Error(`${t.id} is already claimed by ${t.claim.threadId}.`);
  if (station === "verify" && threadId === t.builderThreadId) throw new Error(`${t.id}: the builder thread cannot verify its own work.`);
  if (station === "build" && t.rework && threadId !== t.builderThreadId) throw new Error(`${t.id} is rework; only its builder ${t.builderThreadId} can claim it.`);
  t.claim = { station, threadId, since: now, heartbeatAt: now, nudgedAt: null };
  if (station === "build") t.state = "Build";
  if (station === "verify") t.verify = { version: criteriaVersion(t), at: now };
  note(t, now, `claimed for ${station} by ${threadId}`);
  return station;
}

function holder(t: Ticket, threadId: string | undefined): Claim {
  if (t.claim === null || threadId === undefined || t.claim.threadId !== threadId) {
    throw new Error(`${t.id}: only the thread that holds the claim can do this (holder: ${t.claim?.threadId ?? "none"}).`);
  }
  return t.claim;
}

export function heartbeat(t: Ticket, threadId: string, now: number): boolean {
  if (t.claim?.threadId !== threadId || t.state === "Needs human") return false;
  t.claim.heartbeatAt = now;
  t.claim.toolRenewals = 0;
  // After a nudge only the stall check clears it: the nudge message itself makes thread events.
  if (t.claim.nudgedAt === null) t.claim.checkedAt = now;
  return true;
}

/** A passing run that this thread captured during its current claim. */
/** Commands that hide a failure or run only part of the tests. The gate refuses them as evidence. */
export const MASKED = /(^|[;&|(]\s*)!\s|\|\|\s*(true|:)(\s|$|;)|--test-name-pattern|--test-only|\s-t\s|--grep\b|\.only\b/;

/** The newest run from this thread and station counts, nothing older. A code ticket needs it to be the repo's fixed check. */
const latest = (t: Ticket, c: Claim) => t.evidence.filter((e) => e.threadId === c.threadId && e.station === c.station && e.at >= c.since).at(-1);
const passed = (t: Ticket, c: Claim) => {
  const e = latest(t, c);
  return e?.exitCode === 0 && (!isCode(t) || e.check === true);
};
export const isCode = (t: { kind?: Kind }) => (t.kind ?? "code") === "code";
/** Code and doc tickets write to the repo's working tree, so they take the repo lock. */
export const locksRepo = (t: { kind?: Kind }) => isCode(t) || t.kind === "doc";

/** The gates: Build needs this thread's passing test run; Done needs a passing run by a thread that is not the builder. */
export function submit(t: Ticket, threadId: string | undefined, handoff: string, now: number): State {
  const c = holder(t, threadId);
  if (c.station === "plan") throw new Error(`${t.id}: a plan worker ends with "bb factory propose ${t.id} --item <json>...", not submit.`);
  if (!passed(t, c)) throw new Error(`${t.id}: no passing evidence from this thread (the newest run counts; a code ticket needs the repo check). Run the check in your own shell, then run "bb factory evidence ${t.id} --cmd \"<command>\"".`);
  if (c.station === "build") {
    if (handoff.trim() === "") throw new Error(`${t.id}: add a handoff note with --note.`);
    t.state = "Verify";
    t.builderThreadId = c.threadId;
    t.rework = false;
  } else {
    if (c.threadId === t.builderThreadId) throw new Error(`${t.id}: the builder thread cannot verify its own work.`);
    if (t.outputs.length === 0) throw new Error(`${t.id}: record at least one output first: "bb factory output ${t.id} <pr|report|doc|commit|jira|none> <link>" (none needs --reason).`);
    if (isCode(t) && !t.outputs.some((o) => o.kind === "commit" || o.kind === "pr")) throw new Error(`${t.id}: a code ticket needs a commit or pr output to leave Verify.`);
    const open = (t.acceptance ?? []).map((_, i) => i).filter((i) => !t.verify?.criteria?.[i]?.pass);
    if (open.length) throw new Error(`${t.id}: every criterion needs a pass verdict first; open or failed: ${open.map((i) => i + 1).join(", ")}. Run "bb factory criterion ${t.id} <n> pass|fail --reason \"<one line>\"", or reject.`);
    if (isCode(t) && latest(t, c)?.sha?.endsWith("+dirty")) throw new Error(`${t.id}: the check ran on a dirty tree. Commit the work, then run the check again on the clean commit.`);
    t.state = t.kind === "research" || t.outputs.every((o) => o.final || o.kind === "commit") ? "Done" : "Shipping"; // research and commit-only tickets skip Shipping; pushing stays Byron's job
    if (t.verify) t.verify.verdict = "passed";
  }
  if (handoff.trim() !== "") t.handoff = handoff.trim();
  t.claim = null;
  t.attempts = 0;
  t.needsInRow = 0;
  note(t, now, `${c.station} passed by ${c.threadId} -> ${t.state}`);
  return t.state;
}

export const MAX_REASON = 200;
/** The verifier records pass or fail for acceptance line n (1-based) with a one-line reason. */
export function setCriterion(t: Ticket, threadId: string | undefined, n: number, verdict: string, reason: string, now: number): Verdict {
  const c = holder(t, threadId);
  if (c.station !== "verify") throw new Error(`${t.id}: only the verifier records criterion verdicts.`);
  const len = t.acceptance?.length ?? 0;
  if (!Number.isInteger(n) || n < 1 || n > len) throw new Error(`${t.id}: criterion must be 1 to ${len}; you gave ${n}.`);
  if (verdict !== "pass" && verdict !== "fail") throw new Error(`${t.id}: verdict must be pass or fail.`);
  const r = reason.replace(/\s+/g, " ").trim();
  if (r === "" || r.length > MAX_REASON) throw new Error(`${t.id}: --reason must be one line of 1 to ${MAX_REASON} characters (you gave ${r.length}).`);
  t.verify ??= { version: criteriaVersion(t), at: now };
  const v = { pass: verdict === "pass", reason: r };
  t.verify.criteria = Array.from({ length: len }, (_, i) => (i === n - 1 ? v : t.verify?.criteria?.[i] ?? null));
  note(t, now, `criterion ${n} ${verdict} by ${c.threadId}: ${r}`);
  return v;
}

/** The verifier sends the ticket back; the old builder thread gets it as rework. */
export function reject(t: Ticket, threadId: string | undefined, why: string, now: number): void {
  const c = holder(t, threadId);
  if (c.station !== "verify") throw new Error(`${t.id}: only a verifier can reject.`);
  if (why.trim() === "") throw new Error(`${t.id}: say why with --note.`);
  t.state = "Ready";
  t.rework = t.builderThreadId !== null;
  t.handoff = `Rework: ${why.trim()}`;
  if (t.verify) t.verify.verdict = "rejected";
  t.summary = null;
  t.claim = null;
  t.needsInRow = 0;
  note(t, now, `verify rejected by ${c.threadId}: ${why.trim()}`);
}

export const DROP: Option = { label: "Drop the ticket", to: "Dropped", effect: "Stop all work on this ticket. It moves to Dropped." };
const DROP_LABEL = /\b(drop|abandon)/i;

/** Options may return to the paused state, or send the ticket to Ready or Verify; never straight to Done. The plugin adds Drop. */
// A worker raises a card only while it holds the claim; the system callers use raiseNeeds directly.
export function workerNeeds(t: Ticket, threadId: string | undefined, n: Omit<NeedsHuman, "from" | "at">, now: number): void {
  if (!isPlanner(t, threadId)) holder(t, threadId);
  raiseNeeds(t, n, now);
}

export function raiseNeeds(t: Ticket, n: Omit<NeedsHuman, "from" | "at">, now: number): void {
  if (t.state === "Done" || t.state === "Dropped" || t.state === "Needs human") throw new Error(`${t.id} is ${t.state}.`);
  if (!REASONS.includes(n.kind)) throw new Error(`Reason kind must be one of ${REASONS.join(", ")}.`);
  const missing = [
    !n.ask.trim().endsWith("?") && "--question (a real question that ends with ?)",
    !(n.why?.trim() && (n.why.trim().match(/[.!?](\s|$)/g) ?? []).length <= 2 && n.why.length <= 300) && "--why (1 or 2 plain sentences)",
    !n.where?.trim() && "--where (what is done and what is blocked)",
    n.options.length === 0 && "at least one --option",
  ].filter(Boolean);
  if (missing.length) throw new Error(`Refused: the card needs ${missing.join(", ")}.`);
  for (const o of n.options) {
    if (!o.effect?.trim()) throw new Error(`Option "${o.label}" needs an effect line that says what happens next, in plain words.`);
    if (o.action !== undefined && !ACTIONS.includes(o.action)) throw new Error(`Option "${o.label}": action must be one of ${ACTIONS.join(", ")}.`);
    if ((o.action === "start-ticket" && o.to !== "Ready") || (o.action === "retry-station" && o.to !== "Ready" && o.to !== "Plan" && o.to !== "Verify")) {
      throw new Error(`Option "${o.label}": ${o.action} needs the target ${o.action === "start-ticket" ? "Ready" : "Ready, Plan or Verify"}.`);
    }
    if (o.to !== t.state && o.to !== "Ready" && o.to !== "Verify" && !(o.to === "Done" && t.plan)) throw new Error(`Option "${o.label}" -> ${o.to}: target must be the current state (${t.state}), Ready or Verify.`);
    // A "drop" to Ready restarts at once and loops; the built-in Drop goes to Dropped.
    if (DROP_LABEL.test(o.label)) throw new Error(`Option "${o.label}": every card has a built-in "${DROP.label}" option. Do not add your own.`);
  }
  t.needs = { ...n, options: [...n.options, DROP], from: t.state, at: now };
  t.needsInRow = (t.needsInRow ?? 0) + 1;
  t.summary = null; // the worker's summary, if any, is set after this
  t.state = "Needs human";
  note(t, now, `needs human (${n.kind}): ${n.ask}`);
}

/** Plan worker: validates the items, stores them and raises the one approval card. Approve -> items become Ready tickets. */
export function proposePlan(t: Ticket, threadId: string | undefined, raw: string[], now: number, b: Board = { nextId: 1, tickets: [t] }): PlanItem[] {
  if (!isPlanner(t, threadId) && holder(t, threadId).station !== "plan") throw new Error(`${t.id}: only a plan worker can propose.`);
  if (t.items?.length) throw new Error(`${t.id}: the plan is already approved (${t.items.join(", ")}).`);
  if (raw.length === 0) throw new Error(`${t.id}: give at least one --item '{"title":"..","kind":"${ITEM_KINDS.join("|")}","repo":"/abs/path","acceptance":".."}'.`);
  const items = raw.map((r, i) => {
    let o: Record<string, unknown>;
    try { o = JSON.parse(r); } catch { throw new Error(`Item ${i + 1} is not valid JSON.`); }
    const f = (k: string) => (typeof o[k] === "string" ? (o[k] as string).trim() : "");
    const item = { title: f("title"), kind: f("kind") as Kind, repo: f("repo"), acceptance: f("acceptance") };
    if (item.title === "" || item.acceptance === "") throw new Error(`Item ${i + 1} needs title and acceptance.`);
    if (!ITEM_KINDS.includes(item.kind)) throw new Error(`Item ${i + 1}: kind must be one of ${ITEM_KINDS.join(", ")}.`);
    if (!item.repo.startsWith("/")) throw new Error(`Item ${i + 1}: repo must be an absolute path.`);
    checkLines(`Item ${i + 1}`, item.acceptance);
    const deps = Array.isArray(o.dependsOn) ? o.dependsOn.filter((d): d is string => typeof d === "string" && d.trim() !== "").map((d) => d.trim()) : [];
    return { ...item, ...(f("key") ? { key: f("key") } : {}), ...(deps.length ? { dependsOn: deps } : {}), ...(f("design") ? { design: checkDesign(f("design")) } : {}) };
  });
  addBatch({ nextId: b.nextId, tickets: [...b.tickets] }, planBatch(t, items), t.projectId, now); // dry run on a copy: unknown key or cycle throws here
  t.plan = items;
  raiseNeeds(t, {
    kind: "decide",
    ask: `Approve this breakdown of ${t.jira ?? t.title}?`,
    why: "The plan worker split the issue into the items below. Nothing starts until you approve.",
    where: `Proposed:\n${items.map((x, i) => `${i + 1}. ${x.key ? `(${x.key}) ` : ""}[${x.kind}] ${x.title} (${x.repo}) - ${x.acceptance}${x.dependsOn ? ` (after: ${x.dependsOn.join(", ")})` : ""}`).join("\n")}`,
    options: [
      { label: `Approve: add ${items.length} ticket${items.length === 1 ? "" : "s"}`, to: "Done", effect: "The items become Ready tickets and start by themselves." },
      { label: "Redo the plan", to: "Plan", effect: "The plan worker revises the breakdown." },
    ],
  }, now);
  return items;
}

/** A design doc link must be an https URL; it may end in #section. Returns the URL. */
export function checkDesign(url: string, what = "The design doc URL"): string {
  if (!/^https:\/\/\S+$/.test(url)) throw new Error(`${what} must start with https:// (got "${url}").`);
  return url;
}

/** Plan text headings a draft body must have (as "## Goal", "**Goal**" or "Goal:"). Files and Out of scope are optional. */
export const PLAN_HEADINGS = ["Goal", "Steps", "Acceptance checks"] as const;
export const missingHeadings = (body: string) =>
  PLAN_HEADINGS.filter((h) => !new RegExp(`^\\s*(#+\\s*)?(\\*\\*)?${h}\\b`, "im").test(body));

/** Longest plan text line draft and propose accept, so Byron can scan the plan. */
export const MAX_PLAN_LINE = 300;
const checkLines = (what: string, text: string) => text.split("\n").forEach((l, i) => {
  if (l.length > MAX_PLAN_LINE) throw new Error(`${what}: line ${i + 1} has ${l.length} characters (max ${MAX_PLAN_LINE}). Split it into shorter lines or bullets.`);
});

/** Refuses a bad draft set: missing fields or headings, duplicate keys, unknown deps or a cycle. Does not change the board. */
export function checkDrafts(b: Board, plan: Ticket, drafts: Draft[]): void {
  if (drafts.length === 0) throw new Error(`${plan.id}: give at least one draft.`);
  for (const d of drafts) {
    if (!d.key?.trim() || !d.title?.trim()) throw new Error("Each draft needs a key and a title.");
    if (!ITEM_KINDS.includes(d.kind)) throw new Error(`Draft ${d.key}: kind must be one of ${ITEM_KINDS.join(", ")}.`);
    if (!d.repo?.startsWith("/")) throw new Error(`Draft ${d.key}: repo must be an absolute path.`);
    const miss = missingHeadings(d.body ?? "");
    if (miss.length) throw new Error(`Draft ${d.key}: the plan text needs the heading${miss.length > 1 ? "s" : ""} ${miss.join(", ")}.`);
    checkLines(`Draft ${d.key}`, d.body ?? "");
    if (d.design) checkDesign(d.design, `Draft ${d.key}: design`);
  }
  addBatch({ nextId: b.nextId, tickets: [...b.tickets] }, draftBatch(plan, drafts), plan.projectId, 0); // dry run on a copy: duplicate key, unknown dep or cycle throws
}

/** Planner only: replaces the drafts on its Plan ticket. */
export function setDrafts(b: Board, plan: Ticket, threadId: string | undefined, raw: string[], now: number): Draft[] {
  if (!isPlanner(plan, threadId)) throw new Error(`${plan.id}: only its planner can draft items.`);
  if (plan.state !== "Plan") throw new Error(`${plan.id} is ${plan.state}, not Plan.`);
  const drafts = raw.map((r, i): Draft => {
    let o: Record<string, unknown>;
    try { o = JSON.parse(r); } catch { throw new Error(`Item ${i + 1} is not valid JSON.`); }
    const f = (k: string) => (typeof o[k] === "string" ? (o[k] as string).trim() : "");
    const deps = Array.isArray(o.dependsOn) ? o.dependsOn.filter((d): d is string => typeof d === "string" && d.trim() !== "").map((d) => d.trim()) : [];
    return { key: f("key"), title: f("title"), kind: f("kind") as Kind, repo: f("repo"), ...(f("project") ? { project: f("project") } : {}), ...(deps.length ? { dependsOn: deps } : {}), ...(f("design") ? { design: f("design") } : {}), body: typeof o.body === "string" ? o.body : "" };
  });
  checkDrafts(b, plan, drafts);
  plan.drafts = drafts;
  note(plan, now, `planner drafted ${drafts.length} item${drafts.length === 1 ? "" : "s"}`);
  return drafts;
}

/** Board, Foreman or CoS: changes one draft. The whole set is checked again; a bad edit changes nothing. */
export function editDraft(b: Board, plan: Ticket, key: string, patch: Partial<Omit<Draft, "key">>, now: number, by: string): Draft {
  const i = (plan.drafts ?? []).findIndex((d) => d.key === key);
  if (i < 0) throw new Error(`${plan.id} has no draft "${key}".`);
  const next = [...plan.drafts!];
  next[i] = { ...next[i], ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) };
  checkDrafts(b, plan, next);
  plan.drafts = next;
  note(plan, now, `draft ${key} edited by ${by}`);
  return next[i];
}

/** Board, Foreman or CoS: all drafts become Ready tickets in one addBatch, or nothing changes. The new ids join the plan's items. */
export function markReady(b: Board, plan: Ticket, now: number, by: string): string[] {
  if (plan.state !== "Plan") throw new Error(`${plan.id} is ${plan.state}, not Plan.`);
  const drafts = plan.drafts ?? [];
  checkDrafts(b, plan, drafts);
  const ids = addBatch(b, draftBatch(plan, drafts), plan.projectId, now);
  const made = drafts.map((d) => ids[d.key]);
  plan.items = [...(plan.items ?? []), ...made];
  plan.drafts = [];
  note(plan, now, `drafts marked ready by ${by}: ${made.join(", ")}`);
  return made;
}

/** Board, Foreman or CoS: one draft becomes a Ready ticket. Its draft deps must be marked first; the other drafts' deps on it become its F-id. Atomic. */
export function markOneReady(b: Board, plan: Ticket, key: string, now: number, by: string): string {
  if (plan.state !== "Plan") throw new Error(`${plan.id} is ${plan.state}, not Plan.`);
  const drafts = plan.drafts ?? [];
  const d = drafts.find((x) => x.key === key);
  if (!d) throw new Error(`${plan.id} has no draft "${key}".`);
  const dep = d.dependsOn?.find((x) => drafts.some((o) => o.key === x));
  if (dep) throw new Error(`Mark ${dep} ready first.`);
  const c: Board = { ...b, tickets: [...b.tickets] }; // work on a copy so a bad rest changes nothing
  const id = addBatch(c, draftBatch(plan, [d]), plan.projectId, now)[key];
  const rest = drafts.filter((x) => x !== d).map((x) => (x.dependsOn?.includes(key) ? { ...x, dependsOn: x.dependsOn.map((y) => (y === key ? id : y)) } : x));
  if (rest.length) checkDrafts(c, plan, rest);
  Object.assign(b, c);
  plan.drafts = rest;
  plan.items = [...(plan.items ?? []), id];
  note(plan, now, `draft ${key} marked ready by ${by}: ${id}`);
  return id;
}

const draftBatch = (t: Ticket, drafts: Draft[]): BatchItem[] =>
  drafts.map((d) => ({ key: d.key, title: d.title, repo: d.repo, kind: d.kind, jira: t.jira, dependsOn: d.dependsOn, ...planParts(d.body), planId: t.id, ...(d.project ? { projectTag: d.project } : {}), ...(d.design ? { design: d.design } : {}) }));

/** The board, the Foreman or the CoS picks an option. Back to the paused state keeps the claim; anything else frees it. The caller logs the choice. */
export function decide(t: Ticket, index: number, now: number): Option {
  const n = t.needs;
  if (t.state !== "Needs human" || n === null) throw new Error(`${t.id} is not waiting for a human.`);
  const o = n.options[index];
  if (o === undefined) throw new Error(`${t.id}: no option ${index + 1}.`);
  t.state = o.to;
  t.needs = null;
  t.summary = null; // it said "Waiting on user"; no longer true
  t.attempts = 0;
  if (o.to === n.from && t.claim !== null && o.action !== "retry-station") {
    t.claim.heartbeatAt = now;
    t.claim.nudgedAt = null;
  } else t.claim = null;
  // A worker that hit the same wall raises it again; only a human start may restart it.
  if (t.claim === null && (o.to === "Ready" || (t.needsInRow ?? 0) >= 2)) t.parked = true;
  return o;
}

export const held = (t: Ticket) => t.parked === true;

/** A human mark, a merged code PR (infra PRs must be applied), a pushed commit or a posted Jira comment is final. */
export function isFinal(o: Pick<Output, "kind" | "status" | "link">): boolean {
  if (o.status === "applied" || o.status === "posted" || o.status === "accepted") return true;
  if (o.kind === "pr") return o.status === "closed" || (o.status === "merged" && !INFRA_PR.test(o.link));
  if (o.kind === "commit") return o.status === "pushed" || o.status === "no remote";
  return o.kind !== "jira";
}

/** The plugin re-reads a non-final pr or commit while the ticket is live; on a Done ticket only a commit (local -> pushed). */
export const refreshDue = (t: Pick<Ticket, "state">, o: Pick<Output, "kind" | "final">) =>
  !o.final && (o.kind === "commit" ? t.state !== "Archived" && t.state !== "Dropped" : o.kind === "pr" && !["Done", "Archived", "Dropped"].includes(t.state));

/** The claim holder records an output. pr and commit start non-final; the plugin reads their real status. */
export function addOutput(t: Ticket, threadId: string | undefined, kind: string, link: string, reason: string, now: number): Output {
  holder(t, threadId);
  if (!OUTPUT_KINDS.includes(kind as OutputKind)) throw new Error(`Output kind must be one of ${OUTPUT_KINDS.join(", ")}.`);
  if (kind === "none" ? reason.trim() === "" : link.trim() === "") throw new Error(kind === "none" ? `${t.id}: a "none" output needs --reason.` : `${t.id}: give a link.`);
  if (kind === "pr" && !PR_URL.test(link.trim())) throw new Error(`${t.id}: a pr link must look like https://github.com/<owner>/<repo>/pull/<n>.`);
  const status = ({ pr: "open", commit: "local", jira: "drafted", none: "none" } as Record<string, string>)[kind] ?? "written";
  if ((kind === "report" || kind === "doc") && !/^https:\/\/\S+$/.test(link.trim())) throw new Error(`${t.id}: a ${kind} must be an https link, for example a design doc section: <design doc url>#research-${t.id.toLowerCase()}.`);
  const o: Output = { kind: kind as OutputKind, link: link.trim(), status, final: false, ...(reason.trim() ? { reason: reason.trim() } : {}), at: now };
  o.final = isFinal(o);
  t.outputs.push(o);
  note(t, now, `output ${kind} ${o.link || o.reason}`);
  return o;
}

/** A human hides a Done or Dropped ticket (Archived) or brings it back to the state it came from. */
export function setArchived(t: Ticket, archived: boolean, now: number): State {
  const ok = archived ? t.state === "Done" || t.state === "Dropped" : t.state === "Archived";
  if (!ok) throw new Error(`${t.id} is ${t.state}; only a ${archived ? "Done or Dropped" : "Archived"} ticket can be ${archived ? "archived" : "unarchived"}.`);
  const to: State = archived ? "Archived" : archivedFrom(t);
  note(t, now, archived ? `archived from ${t.state}` : `unarchived -> ${to}`);
  t.state = to;
  return to;
}

export const MOVE_TO = ["Plan", "Ready", "Dropped"] as const;
/** Foreman, CoS or board moves a ticket. A claimed ticket can only drop; that frees the claim like the Drop card option. */
export function moveTicket(t: Ticket, to: (typeof MOVE_TO)[number], now: number, by: string): void {
  if (!MOVE_TO.includes(to)) throw new Error(`--to must be one of ${MOVE_TO.join(", ")}.`);
  if (t.claim !== null && to !== "Dropped") throw new Error(`${t.id} is held by a worker (${t.claim.station}); only --to Dropped stops it.`);
  if (t.state === to || t.state === "Archived") throw new Error(`${t.id} is ${t.state}; it cannot move to ${to}.`);
  note(t, now, `moved ${t.state} -> ${to} by ${by}`);
  t.state = to;
  t.claim = null;
  t.needs = null;
  t.summary = null;
  t.attempts = 0;
  if (to !== "Dropped") t.parked = false; // a human put it there to start
}

/** Human Start now: the ticket goes first in the Ready queue and is unparked, so the next free slot takes it. Refused while blocked. */
export function startNow(b: Board, id: string, now: number, by: string): void {
  const t = b.tickets.find((x) => x.id === id.toUpperCase());
  if (t === undefined) throw new Error(`No ticket ${id}.`);
  const blocked = t.state === "Ready" ? blockedBy(t, b.tickets) : [];
  if (blocked.length) throw new Error(`Blocked by ${blocked.join(", ")}. ${t.id} starts when they are Done.`);
  prioritize(b, t.id, null, now, by);
  t.parked = false;
  t.needsInRow = 0;
  note(t, now, `start now by ${by}`);
}

const CHECKS = /(^|\s)(#+\s*)?(\*\*)?Acceptance checks\b(\*\*)?:?(\*\*)?/i;
// A line heading ("## X", "**X**", "X:" alone on a line) or a known plan label, also inline ("... Out of scope: y").
const NEXT = /\n\s*(#+\s|\*\*\w)|\n\s*\w[\w ]*:\s*(\n|$)|(^|\s)(#+\s*)?(\*\*)?(Goal|Steps|Files|Out of scope|Notes|Context|Why)\b(\*\*)?:/i;
const unmark = (l: string) => l.replace(/^\s*([-*•]|\d+[.)])\s*(\[[ x]\]\s*)?/i, "").trim();

/** A plan text as a ticket: body = the text without its "Acceptance checks" section; acceptance = one check per line or inline "- x - y" item. No heading: every non-empty line is a check. */
export function planParts(text: string): { body: string; acceptance: string[] } {
  const m = CHECKS.exec(text);
  if (m === null) return { body: "", acceptance: text.split("\n").map(unmark).filter(Boolean) };
  const rest = text.slice(m.index + m[0].length);
  const n = NEXT.exec(rest);
  const sec = rest.slice(0, n?.index ?? rest.length).trim();
  const after = n ? rest.slice(n.index) : "";
  const acceptance = (sec.includes("\n") ? sec.split("\n") : sec.split(/\s[-*•]\s/)).map(unmark).filter(Boolean);
  const body = [text.slice(0, m.index).trimEnd(), after.replace(/^[ \t]+/, "").replace(/^\n+/, "")].filter(Boolean).join(after.startsWith("\n") ? "\n\n" : "\n");
  return { body: body.replace(/\n{3,}/g, "\n\n").trim(), acceptance };
}

/** A ticket body with its acceptance criteria, for workers (bb factory show) and the planner brief. */
export const bodyWithChecks = (t: { body: string; acceptance?: string[]; verify?: Ticket["verify"] }): string =>
  t.acceptance?.length ? `${t.body}${t.body ? "\n\n" : ""}Acceptance checks:\n${t.acceptance.map((a, i) => `- ${a}${verdictText(t.verify?.criteria?.[i])}`).join("\n")}` : t.body;
const verdictText = (v: Verdict | null | undefined) => (v ? ` [${v.pass ? "pass" : "fail"}: ${v.reason}]` : "");

/** Changes the start order of Ready tickets: nextDispatches takes them in board order. `before` null puts it first. */
export function prioritize(b: Board, id: string, before: string | null, now: number, by: string): void {
  const ready = (x: string) => {
    const t = b.tickets.find((y) => y.id === x.toUpperCase());
    if (t === undefined) throw new Error(`No ticket ${x}.`);
    if (t.state !== "Ready") throw new Error(`${t.id} is ${t.state}; priority orders Ready tickets only.`);
    return t;
  };
  const t = ready(id);
  const other = before === null ? null : ready(before);
  if (other === t) throw new Error(`${t.id} cannot go before itself.`);
  b.tickets.splice(b.tickets.indexOf(t), 1);
  b.tickets.splice(other === null ? 0 : b.tickets.indexOf(other), 0, t);
  note(t, now, `priority: ${other === null ? "first" : `before ${other.id}`} by ${by}`);
}

/** Worker threads are archived once Verify passes (Shipping or Done) or the ticket drops; the builder stays through Build for rework. */
export const archiveDue = (s: State) => s === "Shipping" || s === "Done" || s === "Dropped";

/** Shipping moves to Done by itself when every output is final. */
export function settle(t: Ticket, now: number): boolean {
  if (t.state !== "Shipping" || !t.outputs.every((o) => o.final)) return false;
  t.state = "Done";
  note(t, now, "all outputs final -> Done");
  return true;
}

/** Who a Shipping ticket waits on: Byron for a draft, approved or merged PR, an unpushed commit or a Jira draft; else others. */
export function waitsOn(t: Ticket): "Byron" | "others" | null {
  const open = t.outputs.filter((o) => !o.final);
  if (open.length === 0) return null;
  return open.some((o) => o.kind !== "pr" || o.status === "draft" || o.status === "merged" || o.review === "approved") ? "Byron" : "others";
}

/** The board, the Foreman or the CoS marks an output final (applied, posted, accepted). */
export function markOutput(t: Ticket, index: number, now: number, by = "human"): Output {
  const o = t.outputs[index];
  if (o === undefined) throw new Error(`${t.id}: no output ${index + 1}.`);
  o.status = o.kind === "pr" ? "applied" : o.kind === "jira" ? "posted" : "accepted";
  o.final = true;
  note(t, now, `output ${index + 1} marked ${o.status} by ${by}`);
  settle(t, now);
  return o;
}

export const isPlanner = (t: Ticket, threadId: string | undefined) => threadId !== undefined && t.plannerThreadId === threadId;

/** Plan tickets that need a planner thread now. Planners are outside the pool and never claimed. */
export const plannersDue = (b: Board) =>
  b.tickets.filter((t) => t.state === "Plan" && !t.plannerThreadId && t.claim === null && !held(t) && blockedBy(t, b.tickets).length === 0).map((t) => t.id);

export const PLAN_NOTE_LINES = 15;
const OVER = ["Done", "Dropped", "Archived"];

/** The open Plan ticket (with a planner) that tracks item `id`, or null. A plan whose items are all over is settling, not handed off. */
export function planOf(b: Board, id: string): Ticket | null {
  const p = b.tickets.find((t) => t.state === "Plan" && t.plannerThreadId && t.items?.includes(id));
  const over = (x: string) => OVER.includes(b.tickets.find((t) => t.id === x)?.state ?? "Done");
  return p && !p.items!.every(over) ? p : null;
}

/** Worker question: the claim holder asks; returns the ticket's planner thread. No planner: the worker uses needs. */
export function askPlanner(b: Board, id: string, threadId: string | undefined, question: string, why: string, now: number): string {
  const t = b.tickets.find((x) => x.id === id.toUpperCase());
  if (!t) throw new Error(`No ticket ${id}.`);
  holder(t, threadId);
  if (!question.trim().endsWith("?") || !why.trim()) throw new Error(`Refused: ask needs --question (ends with ?) and --why.`);
  const p = planOf(b, t.id);
  if (!p) throw new Error(`${t.id} has no planner. Raise a card with "bb factory needs ${t.id} ..." instead.`);
  t.log.push({ at: now, text: `asked planner: ${question.trim()}` });
  return p.plannerThreadId!;
}

/** Planner answer: only the item's planner, never on a Needs human card; returns the claim holder to forward to. */
export function answerWorker(b: Board, id: string, threadId: string | undefined, text: string, now: number): string {
  const t = b.tickets.find((x) => x.id === id.toUpperCase());
  if (!t) throw new Error(`No ticket ${id}.`);
  const p = planOf(b, t.id);
  if (!p || !isPlanner(p, threadId)) throw new Error(`${t.id}: only its planner (${p?.plannerThreadId ?? "none"}) can answer.`);
  if (t.state === "Needs human") throw new Error(`Refused: ${t.id} is in Needs human. The board, the Foreman or the CoS answers that card.`);
  if (!t.claim) throw new Error(`${t.id} has no worker to answer.`);
  if (!text.trim()) throw new Error(`Refused: answer needs --text.`);
  t.log.push({ at: now, text: `planner answered: ${text.trim()}` });
  return t.claim.threadId;
}

/** What a planner gets after a context clear: its note, the item states and the plan text of open items. */
export function plannerBrief(p: Ticket, tickets: Ticket[]): string {
  const items = (p.items ?? []).map((id) => tickets.find((t) => t.id === id)).filter((t): t is Ticket => !!t);
  return [
    `# You are the factory planner for Plan ticket ${p.id}: ${p.title}`,
    p.plannerNote ? `# Handoff note from your last session (${new Date(p.plannerNote.at).toLocaleString()})\n${p.plannerNote.text}` : "# Handoff note: none yet",
    `# Items\n${items.map((t) => `${t.id} [${t.state}] ${t.title}`).join("\n") || "none yet"}`,
    ...items.filter((t) => !OVER.includes(t.state)).map((t) => `# Plan text of ${t.id}: ${t.title}\n${bodyWithChecks(t)}`),
  ].join("\n\n");
}

/** A Plan ticket whose items are all Done or Dropped (or archived) moves to Done. Returns the ids it moved. */
export function settlePlans(b: Board, now: number): string[] {
  const over = (id: string) => ["Done", "Dropped", "Archived"].includes(b.tickets.find((x) => x.id === id)?.state ?? "Done");
  const done = b.tickets.filter((t) => t.state === "Plan" && t.items?.length && t.items.every(over));
  for (const t of done) { t.state = "Done"; note(t, now, "all plan items Done or Dropped -> Done"); }
  return done.map((t) => t.id);
}

/** Workers that hold a slot: claimed Plan, Build or Verify tickets, and claimed tickets paused in Needs human. */
export const activeCount = (b: Board) => b.tickets.filter((t) => t.claim !== null && (t.state === "Plan" || t.state === "Build" || t.state === "Verify" || t.state === "Needs human")).length;

/** Shared start rules for Ready tickets: skip held and blocked, rework first then board order, one active code or doc ticket per repo. */
function readyQueue(b: Board) {
  // One active code or doc ticket per repo: workers share the repo's working tree. Research, review and plan do not lock it.
  const used = new Set(b.tickets.filter((t) => locksRepo(t) && (t.state === "Build" || t.state === "Verify" || (t.state === "Needs human" && t.claim !== null))).map((t) => t.repo));
  const go = (t: Ticket) => !held(t) && blockedBy(t, b.tickets).length === 0;
  const all = b.tickets.filter((t) => t.claim === null && t.state === "Ready");
  const open = all
    .filter(go)
    .sort((x, y) => Number(y.rework) - Number(x.rework)); // stable: equal tickets keep board order, which "bb factory priority" sets
  const startable = open.filter((t) => !locksRepo(t) || (!used.has(t.repo) && used.add(t.repo)));
  const full = b.tickets.filter((t) => t.state === "Needs human").length >= NEEDS_LIMIT;
  return { go, all, open, startable, full };
}

/** Tickets to start now: free Plan and Verify tickets, then Ready ones (rework first, one per repo with no active ticket), never more than `pool` active workers in all; no new Ready starts while Needs human is full. */
export function nextDispatches(b: Board, pool = DEFAULT_POOL): string[] {
  const q = readyQueue(b);
  const room = Math.max(0, pool - activeCount(b));
  const mid = b.tickets.filter((t) => t.claim === null && t.state === "Verify" && q.go(t)).slice(0, room); // Plan tickets get a planner instead (plannersDue)
  const ready = q.startable.slice(0, q.full ? 0 : room - mid.length);
  return [...mid, ...ready].map((t) => t.id);
}

export type NextPullWhy = "Starts now" | "Waits for a free slot" | "Waits: Needs human is full" | "Waits for the repo lock" | "All blocked" | "Nothing ready";
/** The Ready ticket dispatch would start next if a slot were free, and why it has not started yet (or why none can). */
export function nextPull(b: Board, pool = DEFAULT_POOL): { id: string | null; why: NextPullWhy } {
  const q = readyQueue(b);
  const t = q.startable[0];
  if (!t) return { id: null, why: q.all.length === 0 ? "Nothing ready" : q.open.length === 0 ? "All blocked" : "Waits for the repo lock" };
  if (q.full) return { id: t.id, why: "Waits: Needs human is full" };
  return { id: t.id, why: nextDispatches(b, pool).includes(t.id) ? "Starts now" : "Waits for a free slot" };
}

/** What the worker thread looks like now, read with the bb SDK. `prompt` is the text of a pending permission prompt. */
export type Probe = { status: string; toolRunning: boolean; newestEventAt: number; prompt: string | null };
export type StallAction = { step: "renew" | "nudge" | "park" | "needs-human"; reason: string; prompt?: string; toolRenew?: boolean };
export const TOOL_RENEW_CAP = 2;
export const NUDGE_GRACE_MS = 5 * 60_000;

/** Time to look at the worker: quiet for one lease, or the nudge grace ran out. */
export function stallDue(t: Ticket, now: number, leaseMs: number): boolean {
  const c = t.claim;
  if (c === null || (t.state !== "Plan" && t.state !== "Build" && t.state !== "Verify")) return false;
  return c.nudgedAt === null ? now - c.heartbeatAt >= leaseMs : now - c.nudgedAt >= NUDGE_GRACE_MS;
}

/** Confirm a real stall before acting: a busy thread, a running tool or new events renew the lease. */
export function stallAction(c: Claim, p: Probe): StallAction {
  if (p.prompt !== null) return { step: "needs-human", reason: "waits on a permission prompt", prompt: p.prompt };
  if (p.status === "active" || p.status === "starting") return { step: "renew", reason: `thread is ${p.status}` };
  const fresh = p.newestEventAt > (c.checkedAt ?? c.heartbeatAt);
  // An interrupted run can leave a dangling tool item, so a quiet tool renews only TOOL_RENEW_CAP times, then nudge -> park.
  if (p.toolRunning && p.status !== "error" && c.nudgedAt === null && (fresh || (c.toolRenewals ?? 0) < TOOL_RENEW_CAP)) return { step: "renew", reason: "a tool call is still running", toolRenew: !fresh };
  if (fresh) return { step: "renew", reason: "new thread events since the last check" };
  return c.nudgedAt === null ? { step: "nudge", reason: `thread is ${p.status} with no new events` } : { step: "park", reason: `still ${p.status} ${NUDGE_GRACE_MS / 60_000}m after the nudge` };
}

/** What the next worker needs, from the ticket's own record. */
function stallHandoff(t: Ticket, c: Claim): string {
  const last = t.evidence.at(-1);
  return [
    `Parked: the ${c.station} worker went quiet and was archived. Start again from the record below.`,
    `Evidence: ${last ? `${t.evidence.length} run(s); last \`${last.command}\` exit ${last.exitCode}` : "none"}.`,
    `Outputs: ${t.outputs.map((o) => `${o.kind} ${o.link}`).join(", ") || "none"}.`,
    ...(t.handoff ? [`Earlier handoff: ${t.handoff}`] : []),
  ].join("\n");
}

export function applyStall(t: Ticket, a: StallAction, now: number): void {
  const c = t.claim!;
  if (a.step === "renew") {
    Object.assign(c, { heartbeatAt: now, nudgedAt: null, checkedAt: now, toolRenewals: a.toolRenew ? (c.toolRenewals ?? 0) + 1 : 0 });
    note(t, now, `still working: ${a.reason}`);
  } else if (a.step === "nudge") {
    Object.assign(c, { nudgedAt: now, checkedAt: now, toolRenewals: 0 });
    note(t, now, `nudged ${c.threadId}: ${a.reason}`);
  } else if (a.step === "park") {
    t.handoff = stallHandoff(t, c);
    t.state = c.station === "plan" ? "Plan" : c.station === "build" ? "Ready" : "Verify";
    t.claim = null;
    t.rework = false; // the next Start gets a fresh worker
    t.parked = true;
    note(t, now, `parked and archived ${c.threadId}: ${a.reason}`);
  } else {
    note(t, now, `${c.threadId} ${a.reason}: ${a.prompt}`);
    raiseNeeds(
      t,
      {
        kind: "approve-action",
        ask: `The ${c.station} worker waits on a permission prompt. Can you answer it in the worker thread?`,
        why: "The worker cannot go on until someone answers its prompt.",
        where: `${c.station} is paused. Prompt: ${a.prompt}`,
        options: [{ label: "I answered it; continue", to: t.state, effect: `The same ${c.station} worker goes on.` }],
      },
      now,
    );
  }
}

/** Resolves `file` and refuses anything (symlinks included) that lands outside `root`. */
export async function insideRoot(root: string, file: string): Promise<string> {
  const [r, f] = await Promise.all([realpath(root), realpath(file)]);
  if (f !== r && !f.startsWith(r + sep)) throw new Error(`Refused: ${file} is outside ${root}.`);
  return f;
}

/** "board" holds only the ticket order; each ticket is its own kv key, since bb caps one kv value at 256 KB. */
type BoardIndex = { nextId: number; ids: string[] };
export const ticketKey = (id: string) => `ticket:${id}`;
export const TICKET_MAX_BYTES = 200 * 1024;
const indexOf = (b: Board): BoardIndex => ({ nextId: b.nextId, ids: b.tickets.map((t) => t.id) });

/** Runs writes one at a time, so each read-check-write is atomic within this plugin process. */
export function serialStore(kv: { get<T>(k: string): Promise<T | undefined>; set(k: string, v: unknown): Promise<void> }, onChange: (b: Board) => void) {
  let chain: Promise<unknown> = Promise.resolve();
  /** The board plus the JSON each ticket key holds now. An old one-key board ("tickets" array) holds none, so the next write migrates it. */
  const load = async (): Promise<{ board: Board; stored: Map<string, string>; legacy: boolean }> => {
    const raw = (await kv.get<Board | BoardIndex>("board")) ?? { nextId: 1, ids: [] };
    const legacy = "tickets" in raw;
    const tickets = legacy
      ? raw.tickets
      : await Promise.all(raw.ids.map(async (id) => (await kv.get<Ticket>(ticketKey(id))) ?? Promise.reject(new Error(`Board lists ${id} but kv key ${ticketKey(id)} is missing.`))));
    const stored = new Map(legacy ? [] : tickets.map((t) => [t.id, JSON.stringify(t)]));
    for (const t of tickets) {
      t.outputs ??= []; // tickets from before outputs existed
      t.summary ??= null; // and from before summaries
      if (t.needs && !t.needs.options.some((o) => o.to === "Dropped")) t.needs.options.push(DROP); // cards from before Drop
    }
    return { board: { nextId: raw.nextId, tickets }, stored, legacy };
  };
  // shortcut: atomic only inside one plugin process; move to a SQLite transaction if bb ever runs plugins multi-process.
  function write<T>(fn: (b: Board) => T | Promise<T>): Promise<T> {
    const run = chain.then(async () => {
      const { board, stored, legacy } = await load();
      const index = JSON.stringify(indexOf(board));
      const result = await fn(board);
      const changed = board.tickets.map((t) => ({ t, json: JSON.stringify(t) })).filter((x) => stored.get(x.t.id) !== x.json);
      for (const { t, json } of changed) {
        const size = Buffer.byteLength(json);
        if (size > TICKET_MAX_BYTES) throw new Error(`Refused: ticket ${t.id} would be ${Math.ceil(size / 1024)} KB, over the ${TICKET_MAX_BYTES / 1024} KB limit. Trim its evidence or log.`);
      }
      // Ticket keys first, "board" last: until "board" changes, a crash leaves the old board readable.
      for (const { t } of changed) await kv.set(ticketKey(t.id), t);
      if (legacy || JSON.stringify(indexOf(board)) !== index) await kv.set("board", indexOf(board));
      onChange(board);
      return result;
    });
    chain = run.catch(() => {});
    return run;
  }
  /** Reads outside the write chain. The first read of an old one-key board queues a no-op write that migrates it. */
  const read = async () => {
    const { board, legacy } = await load();
    if (legacy) void write(() => {}).catch(() => {});
    return board;
  };
  function ticket<T>(id: string, fn: (t: Ticket) => T | Promise<T>): Promise<T> {
    return write((b) => {
      const t = b.tickets.find((x) => x.id === id.toUpperCase());
      if (t === undefined) throw new Error(`No ticket ${id}. Run "bb factory list".`);
      return fn(t);
    });
  }
  return { read, write, ticket };
}

/** Plan items as batch items. An item without a key gets its 1-based number as key. */
const planBatch = (t: Ticket, items: PlanItem[]): BatchItem[] =>
  items.map((x, i) => ({ key: x.key ?? `${i + 1}`, title: x.title, repo: x.repo, kind: x.kind, jira: t.jira, dependsOn: x.dependsOn, ...planParts(x.acceptance), planId: t.id, ...(x.design ? { design: x.design } : {}) }));

/** Approved plan: all items and their dependsOn become Ready tickets in one addBatch. With a planner the Plan ticket stays in Plan and tracks them; else it is Done (decide moved it). */
export function addPlanTickets(b: Board, t: Ticket, now: number): string[] {
  const batch = planBatch(t, t.plan ?? []);
  if (batch.length === 0) return [];
  const ids = addBatch(b, batch, t.projectId, now);
  const made = batch.map((x) => ids[x.key]);
  if (t.plannerThreadId) { t.items = made; t.state = "Plan"; }
  return made;
}

/** One item of a batch add. `key` is a local name other items use in dependsOn before ids exist; F-ids point at existing tickets. */
export type BatchItem = { key: string; title: string; repo: string; kind?: Kind; body?: string; jira?: string | null; projectTag?: string; dependsOn?: string[]; acceptance?: string[]; planId?: string; design?: string };

/** Adds all items as Ready tickets, or none: any bad item or cycle throws before the board changes. Returns key -> id. */
export function addBatch(b: Board, items: BatchItem[], projectId: string, now: number): Record<string, string> {
  if (items.length === 0) throw new Error("Give at least one item.");
  const ids: Record<string, string> = {};
  items.forEach((x, i) => {
    const key = x.key?.trim();
    if (!key) throw new Error(`Item ${i + 1} needs a key.`);
    if (key in ids) throw new Error(`Item ${i + 1}: key "${key}" is used twice.`);
    if (!x.title?.trim()) throw new Error(`Item ${key} needs a title.`);
    if (x.kind !== undefined && !KINDS.includes(x.kind)) throw new Error(`Item ${key}: kind must be one of ${KINDS.join(", ")}.`);
    if (x.design) checkDesign(x.design, `Item ${key}: design`);
    ids[key] = `F-${b.nextId + i}`;
  });
  const deps = (x: BatchItem) => parseDeps((x.dependsOn ?? []).map((d) => ids[d.trim()] ?? d));
  checkDeps(b.tickets, new Map(items.map((x) => [ids[x.key.trim()], deps(x)])));
  b.nextId += items.length;
  for (const x of items) {
    b.tickets.push({
      id: ids[x.key.trim()], title: x.title.trim(), kind: x.kind ?? "code", body: x.body ?? "", jira: x.jira || null, repo: x.repo, ...(x.projectTag ? { projectTag: x.projectTag } : {}),
      ...(x.acceptance?.length ? { acceptance: x.acceptance } : {}), ...(x.planId ? { planId: x.planId } : {}), ...(x.design ? { design: x.design } : {}),
      dependsOn: deps(x), projectId, state: startState(x.kind), claim: null, builderThreadId: null, rework: false, attempts: 0, handoff: "", summary: null, evidence: [], needs: null, outputs: [],
      log: [{ at: now, text: "added in a batch" }],
    });
  }
  return ids;
}

/** Who the ticket window chats with: the claim holder (worker) and the ticket's planner. null when nothing holds that role. */
export function chatTargets(b: Board, t: Ticket): { worker: { threadId: string; station: Station } | null; planner: string | null } {
  const live = (id: string | null | undefined) => (id && !id.startsWith("pending-") ? id : null);
  const w = live(t.claim?.threadId) ? { threadId: t.claim!.threadId, station: t.claim!.station } : null;
  return { worker: w, planner: live(t.plannerThreadId) ?? live(planOf(b, t.id)?.plannerThreadId) };
}

/** The human sends a chat message from the ticket window: logs it on the ticket and returns the thread to send it to. */
export function humanChat(b: Board, id: string, to: "worker" | "planner", text: string, now: number): string {
  const t = b.tickets.find((x) => x.id === id);
  if (!t) throw new Error(`No ticket ${id}.`);
  const msg = text.trim();
  if (!msg) throw new Error("Write a message first.");
  const c = chatTargets(b, t);
  const threadId = to === "worker" ? c.worker?.threadId : c.planner;
  if (!threadId) throw new Error(`${t.id}: no ${to} holds this ticket now, so there is no one to chat with.`);
  t.log.push({ at: now, text: `human to ${to === "worker" ? `${c.worker!.station} worker` : "planner"}: ${msg}` });
  return threadId;
}

// Planner edit proposals. The planner proposes; the board, the Foreman or the CoS applies (all parts or none) or dismisses.
const PART_FIELDS = ["title", "body", "acceptance", "dependsOn", "design"] as const;
const PART_CHANGE = { title: "title", body: "description", acceptance: "acceptance", dependsOn: "dependsOn", design: "design" } as const;
const asLines = (v: unknown) => (Array.isArray(v) ? v.join("\n") : String(v ?? ""));
/** Tickets of plan `p`: its items, tickets made from it, and the plan itself. */
const inPlan = (p: Ticket, t: Ticket) => t.id === p.id || t.planId === p.id || (p.items?.includes(t.id) ?? false);

/** The planner proposes edits to tickets of its own plan (siblings included). Returns the plan and the new proposal. */
export function proposeEdit(b: Board, threadId: string | undefined, rawParts: string[], why: string, now: number): { plan: Ticket; proposal: Proposal } {
  const plan = b.tickets.find((p) => p.state === "Plan" && isPlanner(p, threadId));
  if (!plan) throw new Error("Refused: only a planner can propose edits, for the tickets of its own Plan ticket.");
  if (rawParts.length === 0) throw new Error("Refused: propose-edit needs at least one --part.");
  const parts = rawParts.map((r): ProposalPart => {
    let o: Record<string, unknown>;
    try { o = JSON.parse(r); } catch { throw new Error(`Refused: --part is not JSON: ${r}`); }
    const t = b.tickets.find((x) => x.id === String(o.id ?? "").toUpperCase());
    if (!t || !inPlan(plan, t)) throw new Error(`Refused: ${String(o.id)} is not a ticket of ${plan.id}.`);
    const part: ProposalPart = { id: t.id };
    if (typeof o.title === "string") part.title = o.title.trim();
    if (typeof o.body === "string") part.body = o.body;
    if (Array.isArray(o.acceptance)) part.acceptance = o.acceptance.map((a) => String(a).trim()).filter(Boolean);
    if (o.dependsOn !== undefined) part.dependsOn = parseDeps(o.dependsOn as string[]);
    if (typeof o.design === "string") part.design = checkDesign(o.design.trim(), `Refused: ${t.id}: design`);
    if (part.title === "") throw new Error(`Refused: ${t.id}: the title cannot be empty.`);
    if (PART_FIELDS.every((k) => part[k] === undefined || asLines(part[k]) === asLines(t[k]))) throw new Error(`Refused: the part for ${t.id} changes nothing.`);
    return part;
  });
  if (new Set(parts.map((x) => x.id)).size !== parts.length) throw new Error("Refused: one --part per ticket.");
  const deps = new Map(parts.filter((x) => x.dependsOn).map((x) => [x.id, x.dependsOn!]));
  if (deps.size) checkDeps(b.tickets, deps);
  const proposal: Proposal = { id: `E-${(plan.proposals?.length ? Math.max(...plan.proposals.map((x) => Number(x.id.slice(2)))) : 0) + 1}`, at: now, note: why.trim(), parts };
  (plan.proposals ??= []).push(proposal);
  note(plan, now, `planner proposed edit ${proposal.id}: ${parts.map((x) => x.id).join(", ")}`);
  return { plan, proposal };
}

function findProposal(b: Board, planId: string, proposalId: string): { plan: Ticket; i: number } {
  const plan = b.tickets.find((x) => x.id === planId.toUpperCase());
  const i = plan?.proposals?.findIndex((x) => x.id === proposalId) ?? -1;
  if (!plan || i < 0) throw new Error(`No proposal ${proposalId} on ${planId}.`);
  return { plan, i };
}

/** Board, Foreman or CoS: applies every part, or none. Refuses a held ticket, a ticket that left the plan, or a dependency cycle. */
export function applyProposal(b: Board, planId: string, proposalId: string, now: number, by: string): Proposal {
  const { plan, i } = findProposal(b, planId, proposalId);
  const pr = plan.proposals![i];
  const targets = pr.parts.map((part) => {
    const t = b.tickets.find((x) => x.id === part.id);
    if (!t || !inPlan(plan, t)) throw new Error(`Refused: ${part.id} is no longer a ticket of ${plan.id}.`);
    if (t.claim) throw new Error(`Refused: ${t.id} is held by the ${t.claim.station} worker. Apply when no worker holds it.`);
    return { t, part };
  });
  const deps = new Map(pr.parts.filter((x) => x.dependsOn).map((x) => [x.id, x.dependsOn!]));
  if (deps.size) checkDeps(b.tickets, deps); // throws before any change: the apply is atomic
  for (const { t, part } of targets) {
    const changed = PART_FIELDS.filter((k) => part[k] !== undefined && asLines(part[k]) !== asLines(t[k]));
    for (const k of changed) recordChange(t, "planner", PART_CHANGE[k], asLines(t[k]), asLines(part[k]), now, by);
    Object.assign(t, Object.fromEntries(changed.map((k) => [k, part[k]])));
    t.log.push({ at: now, text: `edited: ${changed.join(", ") || "nothing (already so)"} by planner (${pr.id}, approved by ${by})` });
  }
  plan.proposals!.splice(i, 1);
  note(plan, now, `edit ${pr.id} applied by ${by}`);
  return pr;
}

/** Board, Foreman or CoS: drops the proposal; no ticket changes. */
export function dismissProposal(b: Board, planId: string, proposalId: string, now: number, by: string): Proposal {
  const { plan, i } = findProposal(b, planId, proposalId);
  const [pr] = plan.proposals!.splice(i, 1);
  note(plan, now, `edit ${pr.id} dismissed by ${by}`);
  return pr;
}
