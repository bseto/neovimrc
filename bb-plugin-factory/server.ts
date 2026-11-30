// Factory v2 backend: a local ticket store, atomic claims with leases, tool-captured evidence,
// server gates, Needs human cards and a stall ladder. The rules live in lib/factory.ts.
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { defineRpcContract, type BbPluginApi, type ExperimentalPluginRpcHandlerContext } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  ACTIONS, chatTargets, activeCount, addBatch, DEFAULT_CHECK, isCode, MASKED, addOutput, addPlanTickets, docsProject, applyStall, archiveDue, NUDGE_GRACE_MS, type Probe, stallAction, stallDue, claim, decide, held, heartbeat, insideRoot, isFinal, refreshDue, makeSummary, markOutput, MOVE_TO, moveTicket, prioritize, startNow, DEFAULT_POOL, NEEDS_LIMIT, nextDispatches, nextPull, plannersDue, planOf, plannerBrief, PLAN_NOTE_LINES, isPlanner, settlePlans, OUTPUT_KINDS, proposePlan, askPlanner, answerWorker, setDrafts, editDraft, markReady, raiseNeeds, workerNeeds, REASONS, reject, setArchived,
  KINDS, serialStore, settle, STATES, startState, stationFor, submit, waitsOn,
  type Action, type BatchItem, type Board, type Evidence, type Kind, type Option, type Output, type Reason, type State, type Ticket,
  recordChange, checkDesign, humanChat, proposeEdit, applyProposal, dismissProposal, bodyWithChecks, setCriterion, MAX_REASON,
} from "./lib/factory.ts";
import { assertReadOnlyGh, readPr, watchPr, type PrRead } from "./lib/shipping.ts";
import { blockedBy, checkDeps, graphText, parseDeps } from "./lib/deps.ts";
import { applySetting, chip, DEFAULT_MODELS, designOf, migrateVerifyModel, repoTagOf, resolve, STAGES, type ModelSettings, type Stage } from "./lib/models.ts";

export type { Board, Evidence, ModelSettings, Output, Ticket };
export type FactoryState = {
  tickets: Ticket[];
  foremanThreadId: string | null;
  leaseMs: number;
  threads: Record<string, { status: string; title: string | null }>;
  waits: Record<string, "Byron" | "others">;
  limits: { pool: number; active: number; needs: number };
  /** The Ready ticket dispatch starts next, or why none can. */
  nextPull: ReturnType<typeof nextPull>;
  models: ModelSettings;
  /** The Shipping agent: one read-only watcher, outside the pool. `since` is when it started; `polledAt` its last gh read. */
  shipper: { since: number; polledAt: number | null };
  /** Design doc URL per repo tag (kv "designDocs"). */
  designDocs: Record<string, string>;
};

export const rpcContract = defineRpcContract({
  state: { input: z.null(), output: z.custom<FactoryState>() },
  dispatch: { input: z.object({ id: z.string() }), output: z.object({ threadId: z.string() }) },
  decide: { input: z.object({ id: z.string(), index: z.number().int().min(0) }), output: z.object({ state: z.string() }) },
  evidence_log: { input: z.object({ id: z.string(), evidenceId: z.string() }), output: z.object({ text: z.string() }) },
  /** Reads one ticket output for the board viewer: a file under the repo or the factory docs folder, or a commit. */
  output_view: { input: z.object({ id: z.string(), index: z.number().int().min(0) }), output: z.object({ title: z.string(), format: z.enum(["markdown", "text"]), text: z.string() }) },
  foreman_open: { input: z.null(), output: z.object({ threadId: z.string() }) },
  set_pool: { input: z.object({ size: z.number().int().min(1).max(50) }), output: z.object({ size: z.number() }) },
  archive: { input: z.object({ id: z.string(), archived: z.boolean() }), output: z.object({ state: z.string() }) },
  move: { input: z.object({ id: z.string(), to: z.enum(MOVE_TO) }), output: z.object({ state: z.string() }) },
  /** before: a Ready F-id, or null for first. */
  priority: { input: z.object({ id: z.string(), before: z.string().nullable() }), output: z.object({ ok: z.boolean() }) },
  /** Board, Foreman or CoS: a Ready ticket goes first and is unparked, so the next free slot takes it. Refused while blocked. */
  start_now: { input: z.object({ id: z.string() }), output: z.object({ ok: z.boolean() }) },
  /** Board, Foreman or CoS: a message from the ticket window to the claim holder or the planner. Logged on the ticket. */
  chat: { input: z.object({ id: z.string(), to: z.enum(["worker", "planner"]), text: z.string().max(4000) }), output: z.object({ threadId: z.string() }) },
  handoff: { input: z.null(), output: z.object({ threadId: z.string() }) },
  reload: { input: z.null(), output: z.object({ ok: z.boolean() }) },
  mark: { input: z.object({ id: z.string(), index: z.number().int().min(0) }), output: z.object({ state: z.string() }) },
  set_model: {
    input: z.object({
      scope: z.enum(["column", "repo", "project", "ticket"]),
      /** repo tag, "<repo tag>/<project tag>", or ticket id; empty for column */
      key: z.string(),
      stage: z.enum(STAGES),
      field: z.enum(["model", "effort"]),
      /** null clears the field so it inherits again */
      value: z.string().nullable(),
    }),
    output: z.object({ ok: z.boolean() }),
  },
  edit: {
    input: z.object({ id: z.string(), title: z.string().optional(), body: z.string().optional(), repo: z.string().optional(), jira: z.string().optional(), dependsOn: z.array(z.string()).optional(), acceptance: z.array(z.string()).optional(),
      /** Board only: send the change to the ticket's planner, so it knows why the ticket changed. */
      notify: z.boolean().optional() }),
    output: z.object({ state: z.string(), notified: z.string().nullable() }),
  },
  /** Board, Foreman or CoS: change one draft item on a Plan ticket. */
  edit_draft: {
    input: z.object({ id: z.string(), key: z.string(), title: z.string().optional(), kind: z.enum(KINDS).optional(), repo: z.string().optional(), project: z.string().optional(), dependsOn: z.array(z.string()).optional(), body: z.string().optional() }),
    output: z.object({ ok: z.boolean() }),
  },
  /** Board, Foreman or CoS: all drafts of a Plan ticket become Ready tickets at once, or none do. */
  mark_ready: { input: z.object({ id: z.string() }), output: z.object({ ids: z.array(z.string()) }) },
  /** Board, Foreman or CoS: apply (all parts or none) or dismiss a planner's edit proposal on Plan ticket `id`. */
  proposal: { input: z.object({ id: z.string(), proposalId: z.string(), apply: z.boolean() }), output: z.object({ ok: z.literal(true) }) },
});
type Edit = { title?: string; body?: string; repo?: string; jira?: string; dependsOn?: string[]; acceptance?: string[] };

const CHANGED = "factory-changed";
const RUN_TIMEOUT_MS = 15 * 60_000;
const MAX_LOG = 4 * 1024 * 1024;
const PR_TTL = 10 * 60_000;
const FAIL_BACKOFF = 5 * 60_000;
const FOREMAN_MODEL = "claude-sonnet-5-5";
const SHIPPER_SINCE = Date.now();
const HANDOFF_MS = 2 * 60_000;
const NOTE_LINES = 10;
// The bundle runs from dist/; the plugin folder is its parent.
const SELF = basename(import.meta.dirname) === "dist" ? dirname(import.meta.dirname) : import.meta.dirname;
export const RELOAD_COMMAND = `bb plugin build ${SELF} && bb plugin reload factory`;
type Note = { text: string; at: number };
/** Who did a board action (decide, mark, move, ...); ticket log lines name it. */
type Actor = "board" | "Foreman" | "CoS";
const text = (t: string) => [{ type: "text" as const, mentions: [], text: t }];

const MAX_VIEW_FILE = 1024 * 1024;
const MAX_VIEW_COMMIT = 200 * 1024;
type View = { title: string; format: "markdown" | "text"; text: string };

/** Reads an output file. Refused unless its real path stays inside the repo or the docs folder (no `..` or symlink escape). */
export async function readOutputFile(repo: string, docs: string, link: string): Promise<View> {
  const path = isAbsolute(link) ? link : join(repo, link);
  let file: string | undefined;
  for (const root of [repo, docs]) file ??= await insideRoot(root, path).catch(() => undefined);
  if (file === undefined) throw new Error(`Refused: ${link} is outside the ticket repo and the factory docs folder.`);
  if ((await stat(file)).size > MAX_VIEW_FILE) throw new Error(`Refused: ${link} is over 1 MB.`);
  return { title: basename(file), format: /\.(md|markdown)$/i.test(file) ? "markdown" : "text", text: await readFile(file, "utf8") };
}

/** `git show --stat --patch` for one commit, run in the ticket repo, capped at 200 KB. */
export async function showCommit(repo: string, sha: string): Promise<View> {
  if (!/^[0-9a-f]{7,40}$/i.test(sha)) throw new Error(`Refused: "${sha}" is not a commit sha (7 to 40 hex characters).`);
  const r = await capture(["git", "show", "--stat", "--patch", "--no-color", sha, "--"], repo);
  if (r.exitCode !== 0) throw new Error(`git show ${sha} failed: ${r.out.slice(0, 500)}`);
  const cut = r.out.length > MAX_VIEW_COMMIT;
  return { title: `commit ${sha.slice(0, 7)}`, format: "text", text: cut ? `${r.out.slice(0, MAX_VIEW_COMMIT)}\n[factory] output cut at 200 KB` : r.out };
}

/** Runs argv without a shell in `cwd`; returns the exit code and combined output (capped). */
function capture(argv: string[], cwd: string, signal?: AbortSignal): Promise<{ exitCode: number; out: string }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const child = spawn(argv[0], argv.slice(1), { cwd, signal, timeout: RUN_TIMEOUT_MS, env: { ...process.env, CI: "1" } });
    const take = (b: Buffer) => {
      if (size < MAX_LOG) chunks.push(b);
      size += b.length;
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    child.on("error", (e) => {
      take(Buffer.from(`\n[factory] ${e.message}\n`));
      resolve({ exitCode: 1, out: Buffer.concat(chunks).toString("utf8") }); // a bad cwd emits no "close"
    });
    child.on("close", (code, sig) => {
      const out = Buffer.concat(chunks).toString("utf8") + (size > MAX_LOG ? "\n[factory] output truncated\n" : "");
      resolve({ exitCode: code ?? (sig ? 128 : 1), out });
    });
  });
}

function flags(args: string[], names: string[]) {
  const values: Record<string, string[]> = {};
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const name = args[i].startsWith("--") ? args[i].slice(2) : null;
    if (name !== null && names.includes(name) && i + 1 < args.length) (values[name] ??= []).push(args[++i]);
    else rest.push(args[i]);
  }
  return { one: (n: string) => values[n]?.at(-1) ?? "", all: (n: string) => values[n] ?? [], rest };
}

/** The command runs in the bb server process, so a relative path would resolve against its cwd, not the caller's. */
async function checkRepo(path: string): Promise<string> {
  if (!isAbsolute(path)) throw new Error("--repo must be an absolute path.");
  const repo = await realpath(path);
  if (!(await stat(repo)).isDirectory()) throw new Error(`${repo} is not a directory.`);
  return repo;
}

const findTicket = (b: Board, id: string): Ticket => {
  const t = b.tickets.find((x) => x.id === id.toUpperCase());
  if (t === undefined) throw new Error(`No ticket ${id}. Run "bb factory list".`);
  return t;
};

const ago = (ms: number) => (ms < 90_000 ? `${Math.round(ms / 1000)}s` : `${Math.round(ms / 60_000)}m`);

function line(t: Ticket, now: number, all: Ticket[] = []): string {
  const who = t.claim ? `  [${t.claim.station} ${t.claim.threadId}, quiet ${ago(now - t.claim.heartbeatAt)}]` : "";
  const why = t.needs ? `  (${t.needs.kind}: ${t.needs.ask})` : "";
  const ship = t.state === "Shipping" ? `  (waits on ${waitsOn(t)})` : "";
  const blocked = blockedBy(t, all);
  const deps = blocked.length && all.length ? `  (blocked by ${blocked.join(", ")})` : "";
  return `${t.id.padEnd(5)} ${t.state.padEnd(11)} [${t.kind ?? "code"}] ${t.title}${t.jira ? ` (${t.jira})` : ""}${who}${why}${ship}${deps}`;
}

export function detail(t: Ticket, docs: Record<string, string> = {}): string {
  const ev = t.evidence.map((e) => `  ${e.id} ${e.station} exit ${e.exitCode} \`${e.command}\` sha ${e.sha?.replace(/^(\w{8})\w*/, "$1") ?? "-"} thread ${e.threadId} log ${e.logPath}`);
  const n = t.needs;
  const needs = n
    ? [
        `Needs human (${n.kind}, from ${n.from}): ${n.ask}`,
        n.why ? `Why: ${n.why}` : "",
        `Where we are: ${n.where ?? n.next ?? ""}`,
        ...(n.steps ?? []).map((s, i) => `  step ${i + 1}. ${s}`),
        ...n.options.map((o, i) => `  ${i + 1}. ${o.label}: ${o.effect ?? `-> ${o.to}`}${o.action ? ` [does ${o.action}]` : ""}`),
      ]
    : [];
  return [
    `${t.id}: ${t.title}`,
    `State: ${t.state}${t.claim ? ` (claimed for ${t.claim.station} by ${t.claim.threadId})` : ""}${t.rework ? " [rework]" : ""}`,
    `Kind: ${t.kind ?? "code"}`,
    `Repo: ${t.repo} (tag ${repoTagOf(t)}${t.projectTag ? `, project ${t.projectTag}` : ""})`,
    t.jira ? `Jira: ${t.jira}` : "",
    designOf(t, docs) ? `Design: ${designOf(t, docs)}` : "",
    t.builderThreadId ? `Builder: ${t.builderThreadId}` : "",
    "",
    bodyWithChecks(t),
    "",
    t.summary ? `Summary: ${[t.summary.headline, ...t.summary.bullets.map((b) => `  - ${b}`)].join("\n")}` : "Summary: none yet",
    t.handoff ? `Handoff note: ${t.handoff}` : "Handoff note: none yet",
    `Evidence:${ev.length ? "" : " none"}`,
    ...ev,
    `Outputs:${t.outputs.length ? "" : " none yet"}`,
    ...t.outputs.map((o, i) => `  ${i + 1}. ${o.kind} ${o.link || o.reason} ${o.status}${o.final ? " (final)" : ""}`),
    ...needs,
  ].filter((l, i, a) => l !== "" || a[i - 1] !== "").join("\n");
}

const usage = `Usage:
  bb factory list [--json]
  bb factory show <id> [--json]
  bb factory add <title> --repo <path> [--kind <${KINDS.join("|")}>] [--jira <KEY>] [--body <text>] [--project <tag>] [--depends F-3,F-4]
  bb factory batch --item <json>...       add several Ready tickets at once, all or none; json {key,title,repo,kind?,body?,jira?,project?,dependsOn?:[key|F-id],design?}
  bb factory graph [<id>]                  text tree of dependencies ([x] = Done); a blocked ticket never auto-starts
  bb factory models [<id>]                 read-only: model and effort per stage (column defaults, or resolved for one ticket)
  bb factory edit <id> [--title <text>] [--body <text>] [--repo <path>] [--jira <KEY>] [--depends <ids, "" clears>] [--acceptance <line>]... (all lines; one "" clears)  change a ticket no worker holds
  bb factory dispatch <id>                 claim the next station and start its worker thread
  bb factory evidence <id> --cmd "<command>"  worker/verifier: run the command yourself first, then record that tool call as evidence
  bb factory submit <id> --note <handoff> --headline "<Done|To do|Waiting on X|Failed>: <one sentence>" [--bullet <fact>]...(max 4)
                                           worker: pass the station gate; the note is for the next worker, the headline and bullets for the human
  bb factory reject <id> --note <why> [--headline ... --bullet ...]  verifier: send back to the builder as rework
  bb factory criterion <id> <n> pass|fail --reason "<one line>"  verifier only: verdict for acceptance line n (max ${MAX_REASON} chars); submit needs all pass
  bb factory needs <id> --kind <${REASONS.join("|")}> --question "<ends with ?>" --why "<1-2 sentences>" --where "<done and blocked>"
                    --option "<label> | <what happens next> | <Ready|Build|Verify>[ | <${ACTIONS.join("|")}>]"... [--step <how-to>]...
                    --headline "<Done|To do|Waiting on X|Failed>: <one sentence>" [--bullet <fact>]...(max 4)
  bb factory ask <id> --question "<ends with ?>" --why "<text>"  worker: ask the ticket's planner (no planner: use needs)
  bb factory answer <id> --text "<answer>"  planner only: answer the worker; refused on a Needs human ticket
  bb factory output <id> <${OUTPUT_KINDS.join("|")}> [<link>] [--reason <text>]  worker: record what the ticket made
  bb factory plan <JIRA-KEY> --repo <path> [--body <text>]  add a Plan ticket; its planner thread (no pool slot) splits the Jira issue into items
  bb factory draft <plan-id> --item <json>...  planner only: store drafts {key,title,kind,repo,project?,dependsOn?:[key|F-id],design?,body} on its Plan ticket; body needs Goal, Steps, Acceptance checks; no line over 300 characters
  bb factory propose <id> --item <json>...  planner: propose items {title,kind,repo,acceptance,key?,dependsOn?:[key|F-id],design?}; set key/dependsOn when order matters; no acceptance line over 300 characters; raises the one approval card
  bb factory move <id> --to <Plan|Ready|Dropped>  move a ticket no worker holds; --to Dropped also stops a held one
  bb factory priority <id> --first|--before <F-id>  change which Ready ticket starts first
  bb factory design <repo-tag> [--set <https-url>]  show or set the project's design doc URL; --set: Foreman, CoS, or the planner of an open Plan ticket in that repo tag
  bb factory pool [<n>]                    show or set the pool size: max active workers (default ${DEFAULT_POOL})
  bb factory foreman                       show the Foreman (the plugin re-creates it when needed)
  bb factory note [--set "<text>"]         show or set the Foreman's handoff note (max ${NOTE_LINES} lines; injected in its next session)
  bb factory note <plan-id> [--set "<text>"]  planner: show or set the Plan ticket's handoff note (max ${PLAN_NOTE_LINES} lines)

Only the Factory board, the Foreman or the CoS changes model and effort settings (RPC; no CLI command).
Only the board, the Foreman and the Chief of Staff answer Needs human cards (decide), mark outputs final (mark), archive, move and reorder (priority) tickets. Workers are refused.
Only the Factory board, the Foreman or the CoS reloads the plugin and clears the Foreman (RPC; the CLI refuses).

design (on draft, propose, batch and propose-edit items): an https link to the ticket's section of the design doc (may end in #section).
The ticket shows it as "Design:"; with none it shows the project's design doc URL.

Ready tickets start by themselves (at most the pool size of active workers; set it with "bb factory pool <n>"; no new starts at ${NEEDS_LIMIT} Needs human cards).
Verify starts after Build. Non-final outputs wait in Shipping (research tickets skip it); Done comes when all are final.
A ticket whose only non-final outputs are commits goes from Verify to Done; its card shows each commit as local or pushed.`;

// Factory docs under bb-plugin-factory/<project>/docs are untracked by design; they do not make the tree dirty.
export const isDirty = (cwd: string) =>
  capture(["git", "status", "--porcelain", "--", ":/", ":(top,exclude)bb-plugin-factory/*/docs/*"], cwd).then((r) => r.exitCode === 0 && r.out.trim() !== "");

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    leaseMinutes: { type: "number", label: "Lease minutes (quiet this long: check the worker thread; idle: nudge, then park 5m later)", default: 20 },
    checks: {
      type: "string",
      label: "Check command per repo (JSON: absolute repo path -> command)",
      description: "A code ticket passes Build and Verify only with this exact command, run in the repo root. Only a human changes it.",
      experimental_multiline: true,
      default: JSON.stringify({ [join(homedir(), "neovimrc")]: DEFAULT_CHECK }, null, 2),
    },
  });
  const leaseMs = Math.max(1, (await settings.get()).leaseMinutes) * 60_000;
  /** The repo's fixed check command, or null when the human has not set one. */
  const checkFor = async (repo: string): Promise<string | null> => {
    try {
      return (JSON.parse((await settings.get()).checks) as Record<string, string>)[repo] ?? null;
    } catch {
      throw new Error('The "checks" setting is not valid JSON. Ask the human to fix it in the factory settings.');
    }
  };

  let pool = (await bb.storage.kv.get<number>("poolSize")) ?? DEFAULT_POOL;
  const setPool = async (n: number) => {
    if (!Number.isInteger(n) || n < 1 || n > 50) throw new Error("Pool size must be a whole number from 1 to 50.");
    await bb.storage.kv.set("poolSize", (pool = n));
    void pump(); // a bigger pool starts waiting tickets now
    return n;
  };

  let models: ModelSettings = (await bb.storage.kv.get<ModelSettings>("modelSettings")) ?? structuredClone(DEFAULT_MODELS);
  if (!(await bb.storage.kv.get<boolean>("migratedVerifyOpus"))) { // runs once, so a later human choice of Sonnet stays
    if (migrateVerifyModel(models)) { await bb.storage.kv.set("modelSettings", models); bb.log.info("models: verify column default changed from Sonnet 5.5 (same as build) to Opus 5.5"); }
    await bb.storage.kv.set("migratedVerifyOpus", true);
  }
  const setModel = async (a: z.infer<typeof rpcContract.set_model.input>, by: Actor) => {
    if (a.scope === "ticket") await store.ticket(a.key, (t) => {
      const before = t.models?.[a.stage]?.[a.field] ?? "inherit";
      applySetting(models, t, "ticket", a.key, a.stage, a.field, a.value);
      recordChange(t, by, "models", `${a.stage} ${a.field} ${before}`, `${a.stage} ${a.field} ${a.value ?? "inherit"}`, Date.now());
      t.log.push({ at: Date.now(), text: `${a.stage} ${a.field} set to ${a.value ?? "inherit"}` });
    });
    else {
      const next = structuredClone(models);
      applySetting(next, null, a.scope, a.key, a.stage, a.field, a.value);
      await bb.storage.kv.set("modelSettings", (models = next));
      bb.realtime.publish(CHANGED, {});
    }
  };

  let holders = new Set<string>();
  const prev = new Map<string, State>(); // last seen state per ticket, to spot transitions
  let foremanBrief = "";
  let lastBoard: Board = { nextId: 1, tickets: [] };
  let foremanNote = (await bb.storage.kv.get<Note>("foremanNote")) ?? null;
  let designDocs = (await bb.storage.kv.get<Record<string, string>>("designDocs")) ?? {};
  const store = serialStore(bb.storage.kv, (b: Board) => {
    bb.realtime.publish(CHANGED, {});
    onBoard(b);
  });
  const getForeman = async () => (await bb.storage.kv.get<string>("foremanThreadId")) ?? null;
  let foremanId = await getForeman();
  // The CoS plugin keeps its thread id in its own kv and returns it from state_get.
  const getCos = () =>
    bb.sdk.plugins.callRpc({ pluginId: "chief-of-staff", method: "state_get", input: null, outputSchema: z.object({ cosThreadId: z.string().nullable() }) }).then((s) => s.cosThreadId, () => null);
  const say = (threadId: string, msg: string) =>
    bb.sdk.threads.send({ threadId, mode: "auto", input: text(msg) }).catch((e) => bb.log.warn(`send to ${threadId} failed: ${e}`));
  const tell = (msg: string) => void (foremanId && say(foremanId, `[factory] ${msg}`));
  const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

  const briefOf = (b: Board) => [
    "# Factory board (injected at session start; `bb factory list` is live)",
    "You act on Byron's word for any board action: decide, mark, archive, unarchive, move, priority. After each action, tell Byron in one line what you did.",
    ...b.tickets.filter((t) => t.state !== "Done" && t.state !== "Archived" && t.state !== "Dropped").map((t) => line(t, Date.now())),
    `Done: ${b.tickets.filter((t) => t.state === "Done").length} tickets. Archived: ${b.tickets.filter((t) => t.state === "Archived").length}. Dropped: ${b.tickets.filter((t) => t.state === "Dropped").length}.`,
  ].join("\n");

  /** One line to the Foreman per event that matters; archive workers once Verify passes; start what can start. */
  function onBoard(b: Board) {
    holders = new Set(b.tickets.flatMap((t) => (t.claim ? [t.claim.threadId] : [])));
    foremanBrief = briefOf(b);
    lastBoard = b;
    for (const t of b.tickets) {
      const was = prev.get(t.id);
      prev.set(t.id, t.state);
      if (was === undefined || was === t.state) continue;
      if (t.state === "Needs human") tell(`${t.id} Needs human (${t.needs?.kind}): ${t.needs?.ask}`);
      else if (t.state === "Shipping") tell(`${t.id} Shipping, waits on ${waitsOn(t)}.`);
      else if (t.state === "Done" || t.state === "Dropped") tell(`${t.id} ${t.state}.`);
      const plan = t.state === "Done" ? planOf(b, t.id) : null;
      if (plan) void handoffPlanner(plan.id, `item ${t.id} is Done`).catch((e) => bb.log.warn(`planner handoff ${plan.id}: ${errText(e)}`));
      if (archiveDue(t.state)) void archiveWorkers(t);
    }
    if (settlePlans(structuredClone(b), 0).length) void store.write((x) => settlePlans(x, Date.now()));
    void pump();
  }

  // shortcut: threads still busy when archive is due are archived on their next idle event; lost on a plugin restart.
  const archiveLater = new Set<string>();
  async function archiveWorkers(t: Ticket, also: string | null = null) {
    const ids = new Set([also, t.builderThreadId, t.plannerThreadId, ...t.evidence.map((e) => e.threadId)].filter((x): x is string => !!x && !x.startsWith("pending-")));
    for (const threadId of ids) {
      const th = await bb.sdk.threads.get({ threadId }).catch(() => null);
      if (th === null || th.archivedAt !== null) continue;
      if (th.status === "idle" || th.status === "error") await bb.sdk.threads.archive({ threadId }).catch((e) => bb.log.warn(`archive ${threadId}: ${e}`));
      else archiveLater.add(threadId);
    }
  }

  // Auto-dispatch, one at a time; a failed ticket waits FAIL_BACKOFF before the next try.
  let pumping = false;
  let again = false;
  let reloading = false; // set before an own-repo submit; pump() waits, the reloaded instance's loop calls it
  const failed = new Map<string, number>();
  async function pump() {
    if (reloading) return;
    if (pumping) return void (again = true);
    pumping = true;
    try {
      for (;;) {
        again = false;
        const board = await store.read();
        for (const p of plannersDue(board).filter((x) => Date.now() - (failed.get(x) ?? 0) > FAIL_BACKOFF)) {
          void ensurePlanner(p).then(() => failed.delete(p), (e) => {
            if (!failed.has(p)) tell(`${p} planner start failed: ${errText(e)}`);
            failed.set(p, Date.now());
          });
        }
        const id = nextDispatches(board, pool).find((x) => Date.now() - (failed.get(x) ?? 0) > FAIL_BACKOFF);
        if (id === undefined) {
          if (again) continue;
          break;
        }
        await dispatch(id).then(
          () => failed.delete(id),
          (e) => {
            if (!failed.has(id)) tell(`${id} dispatch failed: ${errText(e)}`);
            failed.set(id, Date.now());
          },
        );
      }
    } finally {
      pumping = false;
    }
  }

  function brief(t: Ticket, station: string): string {
    return [
      `You are the factory ${station} worker for ticket ${t.id}. Follow the factory-worker skill.`,
      `The ticket below is your whole context. Run "bb factory show ${t.id}" for the latest copy.`,
      ...(station === "plan" ? [`${t.jira ? `Read Jira ${t.jira} (use any Jira tool you have; if you have none, raise a stuck card)` : "There is no Jira key: read the ticket body"}. Split it into items and run "bb factory propose ${t.id} --item <json>..." once.`] : []),
      "",
      detail(t, designDocs),
    ].join("\n");
  }

  /** `human` is true only for the board's Start button; it alone restarts a held ticket. */
  async function dispatch(id: string, human = false, by?: Actor): Promise<string> {
    const cur = (await store.read()).tickets.find((x) => x.id === id.toUpperCase());
    if (cur?.state === "Plan" && cur.claim === null) {
      if (human) await store.ticket(id, (x) => { x.parked = false; x.needsInRow = 0; if (by) x.log.push({ at: Date.now(), text: `opened by ${by}` }); });
      return ensurePlanner(id);
    }
    const pending = `pending-${randomUUID().slice(0, 8)}`;
    const { t, station, reuse } = await store.write((b) => {
      const t = b.tickets.find((x) => x.id === id.toUpperCase());
      if (t === undefined) throw new Error(`No ticket ${id}. Run "bb factory list".`);
      if (held(t) && !human) throw new Error(`${t.id} is parked after a Needs human answer. The CLI does not restart it. Use the Start button on the Factory board (the dispatch RPC: board, Foreman or CoS).`);
      const blocked = stationFor(t) === "verify" ? [] : blockedBy(t, b.tickets);
      if (blocked.length) throw new Error(`${t.id} is blocked by ${blocked.join(", ")}. It starts when they are Done.`);
      if (human) { t.parked = false; t.needsInRow = 0; }
      if (by) t.log.push({ at: Date.now(), text: `dispatched by ${by}` });
      const reuse = stationFor(t) === "build" && t.rework ? t.builderThreadId : null;
      const station = claim(t, reuse ?? pending, Date.now());
      return { t: structuredClone(t), station, reuse };
    });
    if (reuse !== null) {
      archiveLater.delete(reuse);
      await bb.sdk.threads.unarchive({ threadId: reuse }).catch(() => {}); // archived after an earlier Verify pass
      await say(reuse, `Rework for ${t.id}. You hold the build claim again.\n\n${detail(t, designDocs)}`);
      return reuse;
    }
    try {
      const thread = await spawnWorker(t, station, `${t.id} ${station}: ${t.title}`, brief(t, station));
      await store.ticket(id, (x) => {
        if (x.claim?.threadId === pending) x.claim.threadId = thread.id;
        x.log.push({ at: Date.now(), text: `${station} worker ${thread.id} started (${thread.chip})` });
      });
      return thread.id;
    } catch (e) {
      await store.ticket(id, (x) => {
        if (x.claim?.threadId !== pending) return;
        x.claim = null;
        if (station === "build") x.state = "Ready";
        x.log.push({ at: Date.now(), text: `start failed: ${e instanceof Error ? e.message : String(e)}` });
      });
      throw e;
    }
  }

  /** One planner per Plan ticket; one start at a time per ticket, so pump and the board cannot make two. */
  const planning = new Map<string, Promise<string>>();
  function ensurePlanner(id: string): Promise<string> {
    const key = id.toUpperCase();
    let p = planning.get(key);
    if (p === undefined) planning.set(key, (p = startPlanner(key).finally(() => planning.delete(key))));
    return p;
  }
  async function startPlanner(id: string): Promise<string> {
    const t = (await store.read()).tickets.find((x) => x.id === id);
    if (t === undefined) throw new Error(`No ticket ${id}.`);
    if (t.plannerThreadId) return t.plannerThreadId;
    const prompt = [
      `You are the factory planner for Plan ticket ${t.id}. Follow the factory-planner skill.`,
      "You hold no claim and no pool slot. Do not write code.",
      `${t.jira ? `Read Jira ${t.jira} (use any Jira tool you have; if you have none, raise a stuck card)` : "There is no Jira key: read the ticket body"}. Split it into items and run "bb factory propose ${t.id} --item <json>..." once.`,
      "After approval, stay. The plugin archives you when all items are Done or Dropped.",
      `Keep a handoff note on the Plan ticket (max ${PLAN_NOTE_LINES} lines: decisions, open questions, item status) with "bb factory note ${t.id} --set <text>". The plugin asks for a fresh one before it clears your context.`,
      "",
      detail(t, designDocs),
    ].join("\n");
    const thread = await spawnWorker(t, "plan", `${t.id} planner: ${t.title}`, prompt);
    await store.ticket(id, (x) => {
      x.plannerThreadId = thread.id;
      x.log.push({ at: Date.now(), text: `planner ${thread.id} started (${thread.chip})` });
    });
    return thread.id;
  }

  async function spawnWorker(t: Ticket, station: "plan" | "build" | "verify", title: string, prompt: string): Promise<{ id: string; chip: string }> {
    const foreman = await ensureForeman().catch(() => null);
    // shortcut: git SHA is read from the worker's cwd on the bb server, so workers must share its disk; picks the first connected host. Store a hostId per ticket for multi-machine setups.
    const host = (await bb.sdk.hosts.list()).find((h) => h.status === "connected");
    if (host === undefined) throw new Error("No connected host for the worker.");
    // A worker in a repo folder must belong to the project that owns that folder (a personal project cannot use a path workspace).
    const owner = (await bb.sdk.projects.list({ includePersonal: true }))
      .flatMap((p) => p.sources.map((s) => ({ id: p.id, path: s.path })))
      .filter((s) => t.repo === s.path || t.repo.startsWith(s.path.endsWith("/") ? s.path : `${s.path}/`))
      .sort((a, b) => b.path.length - a.path.length)[0];
    if (owner === undefined) throw new Error(`No bb project contains ${t.repo}. Add it with \`bb project add\`.`);
    const want = resolve(models, t, station);
    const thread = await bb.sdk.threads.spawn({
      projectId: owner.id,
      environment: { type: "host", hostId: host.id, workspace: { type: "unmanaged", path: t.repo } },
      title,
      prompt,
      pluginMetadata: { ticket: t.id, station },
      model: want.model,
      reasoningLevel: want.effort,
      ...(foreman ? { parentThreadId: foreman, parentNotifications: "stuck" as const } : {}),
    });
    return { id: thread.id, chip: chip(want) };
  }

  /** Finds the worker's own tool call in its thread history; the plugin never runs the command. */
  async function recordEvidence(id: string, cmd: string, threadId: string | undefined) {
    const t = (await store.read()).tickets.find((x) => x.id === id.toUpperCase());
    if (t === undefined) throw new Error(`No ticket ${id}.`);
    if (threadId === undefined || t.claim?.threadId !== threadId) throw new Error(`${t.id}: only the claim holder (${t.claim?.threadId ?? "none"}) can record evidence.`);
    if (MASKED.test(cmd)) throw new Error(`Refused: \`${cmd}\` hides failures or runs only part of the tests (!, || true, test filters).`);
    const check = await checkFor(t.repo);
    if (isCode(t) && check === null) throw new Error(`${t.id}: no check command is set for ${t.repo}. Ask the human to add one in the factory "checks" setting.`);
    if (isCode(t) && cmd.trim() !== check) throw new Error(`Refused: a code ticket records only the repo check, run in ${t.repo}: \`${check}\``);
    // shortcut: scans the newest 100 completed items (the host maximum); a matching call older than that is not found, so run it again.
    const rows = await bb.sdk.threads.events.list({ threadId, types: ["item/completed"], order: "desc", limit: "100" });
    const call = rows
      .map((r) => (r.type === "item/completed" ? r.data.item : null))
      .find((i) => i?.type === "commandExecution" && i.command.trim() === cmd.trim() && i.exitCode !== undefined && i.status !== "pending");
    if (call?.type !== "commandExecution" || call.exitCode === undefined) throw new Error(`${t.id}: no finished tool call with command \`${cmd}\` in your thread. Run it first with the exact same command text.`);
    const exitCode = call.exitCode;
    const inRoot = !call.cwd || (await realpath(call.cwd).catch(() => call.cwd)) === t.repo;
    if (isCode(t) && !inRoot) throw new Error(`Refused: run the check in the repo root ${t.repo}, not ${call.cwd}.`);
    const out = call.aggregatedOutput ?? "";
    const station = t.claim.station;
    const sha = await capture(["git", "rev-parse", "HEAD"], call.cwd || t.repo).then((r) => (r.exitCode === 0 ? r.out.trim() : null));
    const dirty = await isDirty(call.cwd || t.repo);
    const { storageRootPath } = await bb.sdk.threads.storageLocation({ threadId });
    const dir = join(storageRootPath, "factory");
    await mkdir(dir, { recursive: true });
    return store.ticket(id, async (x) => {
      if (x.claim?.threadId !== threadId) throw new Error(`${x.id}: claim lost while the evidence was recorded.`);
      const e: Evidence = {
        id: `e${x.evidence.length + 1}`,
        threadId,
        station,
        command: cmd,
        exitCode,
        sha: sha && dirty ? `${sha}+dirty` : sha,
        logPath: join(dir, `${x.id}-e${x.evidence.length + 1}.log`),
        logHash: createHash("sha256").update(out).digest("hex"),
        tail: out.slice(-1500),
        at: Date.now(),
        check: check !== null && cmd.trim() === check && inRoot,
      };
      await writeFile(e.logPath, out);
      x.evidence.push(e);
      heartbeat(x, threadId, e.at);
      x.log.push({ at: e.at, text: `evidence ${e.id}: \`${e.command}\` exit ${exitCode}` });
      return e;
    });
  }

  /** Changes the given fields of a ticket that no worker holds; an empty jira clears it. With notify, the planner gets the diff. */
  async function editTicket(id: string, f: Edit, by: Actor, notify = false): Promise<{ t: Ticket; notified: string | null }> {
    let notice: { to: string; msg: string } | null = null;
    if (f.title !== undefined && f.title.trim() === "") throw new Error("The title cannot be empty.");
    const repo = f.repo === undefined ? undefined : await checkRepo(f.repo);
    const dependsOn = f.dependsOn === undefined ? undefined : parseDeps(f.dependsOn);
    const edited = await store.write((b) => {
      const t = b.tickets.find((x) => x.id === id.toUpperCase());
      if (t === undefined) throw new Error(`No ticket ${id}. Run "bb factory list".`);
      if (t.claim) throw new Error(`Refused: ${t.id} is held by the ${t.claim.station} worker ${t.claim.threadId}. Edit it when no worker holds it.`);
      if (dependsOn !== undefined) checkDeps(b.tickets, new Map([[t.id, dependsOn]]));
      const acceptance = f.acceptance?.map((a) => a.trim()).filter(Boolean);
      const next = { title: f.title?.trim(), body: f.body, repo, jira: f.jira === undefined ? undefined : f.jira.trim() || null, dependsOn, acceptance };
      const same = (a: unknown, c: unknown) => JSON.stringify(a ?? []) === JSON.stringify(c ?? []);
      const changed = (Object.keys(next) as (keyof typeof next)[]).filter((k) => next[k] !== undefined && (k === "dependsOn" || k === "acceptance" ? !same(next[k], t[k]) : next[k] !== t[k]));
      if (changed.length === 0) throw new Error(`Nothing to change on ${t.id}.`);
      const now = Date.now();
      const before = structuredClone(t);
      const asText = (v: unknown) => (Array.isArray(v) ? v.join("\n") : String(v ?? ""));
      for (const k of changed) {
        const field = ({ title: "title", body: "description", dependsOn: "dependsOn", acceptance: "acceptance" } as const)[k as "title"];
        if (field) recordChange(t, by, field, asText(t[k]), asText(next[k]), now); // repo and jira stay in the log only
      }
      Object.assign(t, Object.fromEntries(changed.map((k) => [k, next[k]])));
      t.log.push({ at: now, text: `edited: ${changed.join(", ")} by ${by}` });
      const planner = notify ? chatTargets(b, t).planner : null;
      if (planner) {
        const diff = changed.map((k) => `${k}:\n- ${asText(before[k]).split("\n").join("\n- ")}\n+ ${asText(t[k]).split("\n").join("\n+ ")}`);
        notice = { to: planner, msg: `[factory] The human edited ${t.id} directly on the board. Update your plan notes if needed.\n${diff.join("\n")}` };
        t.log.push({ at: now, text: "edit sent to the planner" });
      }
      return structuredClone(t);
    });
    const n = notice as { to: string; msg: string } | null; // TS narrows the closure-set let to null
    if (n) await say(n.to, n.msg);
    return { t: edited, notified: n?.to ?? null };
  }

  /** An option's action runs first (reload builds before the answer applies); a start runs after it. */
  async function decideAndTell(id: string, index: number, by: Actor) {
    const action: Action | undefined = (await store.read()).tickets.find((x) => x.id === id.toUpperCase())?.needs?.options[index]?.action;
    if (action === "reload-plugin") await buildSelf();
    const t = await answer(id, index, by);
    if ((action === "start-ticket" || action === "retry-station") && t.claim === null) await dispatch(t.id, true);
    if (action === "reload-plugin") reloadSoon();
    return t;
  }

  async function answer(id: string, index: number, by: Actor) {
    let holder: string | null = null;
    const { o, t } = await store.write((b) => {
      const t = b.tickets.find((x) => x.id === id.toUpperCase());
      if (t === undefined) throw new Error(`No ticket ${id}.`);
      holder = t.claim?.threadId ?? null;
      const o = decide(t, index, Date.now());
      const made = o.to === "Done" && t.plan ? addPlanTickets(b, t, Date.now()) : []; // approval: items become Ready tickets
      t.log.push({ at: Date.now(), text: `${by} chose "${o.label}" -> ${t.state}${t.state === "Plan" && made.length ? ` (tracking ${made.join(", ")})` : ""}` });
      return { o, t: structuredClone(t) };
    });
    if (t.plannerThreadId && t.state !== "Dropped") await say(t.plannerThreadId, `Decision by ${by} on ${t.id}: "${o.label}" -> ${t.state}.${t.items?.length ? ` Items: ${t.items.join(", ")}.` : ""}`);
    if (holder !== null && o.to === "Dropped") void archiveWorkers(t, holder);
    else if (holder !== null) {
      const resumed = t.claim?.threadId === holder;
      await say(holder, resumed
        ? `Decision by ${by} on ${t.id}: "${o.label}". You still hold the claim; continue.`
        : `Decision by ${by} on ${t.id}: "${o.label}" -> ${o.to}. Your claim is released; stop work on ${t.id}.`);
    }
    return t;
  }

  // One create at a time, so two pages or a dispatch race cannot make two Foremen.
  let creating: Promise<string> | null = null;
  const ensureForeman = () => (creating ??= makeForeman().finally(() => { creating = null; }));
  async function makeForeman(): Promise<string> {
    const id = await getForeman();
    if (id !== null && (await bb.sdk.threads.get({ threadId: id }).then((t) => t.archivedAt === null, () => false))) return (foremanId = id);
    const personal = (await bb.sdk.projects.list({ includePersonal: true })).find((p) => p.kind === "personal");
    if (personal === undefined) throw new Error("No personal project to start the Foreman in.");
    const thread = await bb.sdk.threads.spawn({
      projectId: personal.id,
      environment: { type: "host", workspace: { type: "personal" } },
      title: "Foreman",
      prompt: "You are the Foreman of my software factory. Follow the factory-foreman skill.",
      pinned: true,
      model: FOREMAN_MODEL,
    });
    await bb.storage.kv.set("foremanThreadId", (foremanId = thread.id));
    // Live workers keep a parent, so their stuck reports reach the new Foreman.
    for (const threadId of holders) {
      if (!threadId.startsWith("pending-")) await bb.sdk.threads.update({ threadId, parentThreadId: thread.id, parentNotifications: "stuck" }).catch(() => {});
    }
    bb.realtime.publish(CHANGED, {});
    return thread.id;
  }

  /** Clears the Foreman's context; the board comes back through contributeInstructions. */
  async function clearForeman(): Promise<string> {
    const id = await ensureForeman();
    const th = await bb.sdk.threads.get({ threadId: id });
    if (th.status !== "idle" && th.status !== "error") throw new Error("The Foreman is busy; try again when it is idle.");
    await bb.sdk.threads.clearContext({ threadId: id });
    return id;
  }
  bb.agents.contributeInstructions(({ threadId }) => {
    const plan = lastBoard.tickets.find((t) => isPlanner(t, threadId) && t.state === "Plan");
    if (plan) return plannerBrief(plan, lastBoard.tickets);
    if (threadId !== foremanId) return null;
    return [foremanBrief, foremanNote ? `# Handoff note from your last session (${new Date(foremanNote.at).toLocaleString()})\n${foremanNote.text}` : ""].filter(Boolean).join("\n\n") || null;
  });

  /** Sends `ask`, then waits until `savedAt` is after the send and the thread is idle. Throws after 2 min; the caller then does not clear. */
  async function waitForNote(threadId: string, who: string, ask: string, savedAt: () => Promise<number>) {
    const start = Date.now();
    await say(threadId, ask);
    for (;;) {
      const saved = (await savedAt()) >= start;
      const { status } = await bb.sdk.threads.get({ threadId });
      if (saved && (status === "idle" || status === "error")) return;
      if (Date.now() - start > HANDOFF_MS) throw new Error(`${who} did not ${saved ? "go idle" : "save a note"} within 2 min. Its context was not cleared.`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }

  /** Asks the Foreman for a handoff note, waits until it saved one and is idle, then clears its context. */
  async function handoffForeman(): Promise<string> {
    const id = await ensureForeman();
    await waitForNote(id, "The Foreman", `[factory] The human pressed "Handoff + clear Foreman". Save a handoff note for your next session (${NOTE_LINES} lines or fewer: open asks, promises, what to watch) with \`bb factory note --set "<text>"\`. Then end your turn. Your context is cleared after that.`,
      async () => (await bb.storage.kv.get<Note>("foremanNote"))?.at ?? 0);
    return clearForeman();
  }

  /** Same flow for a planner: fresh note on the Plan ticket, then a clear; plannerBrief comes back through contributeInstructions. One at a time per plan. */
  const planHandoffs = new Map<string, Promise<void>>();
  function handoffPlanner(planId: string, why: string): Promise<void> {
    let p = planHandoffs.get(planId);
    if (p === undefined) planHandoffs.set(planId, (p = runPlannerHandoff(planId, why).finally(() => planHandoffs.delete(planId))));
    return p;
  }
  async function runPlannerHandoff(planId: string, why: string) {
    const plan = (await store.read()).tickets.find((t) => t.id === planId);
    const id = plan?.plannerThreadId;
    if (!id || plan.state !== "Plan") return;
    const noteAt = async () => (await store.read()).tickets.find((t) => t.id === planId)?.plannerNote?.at ?? 0;
    await waitForNote(id, `The ${planId} planner`, `[factory] Context clear (${why}). Save a fresh handoff note for your next session (${PLAN_NOTE_LINES} lines or fewer: decisions, open questions, item status) with \`bb factory note ${planId} --set "<text>"\`. Then end your turn. Your context is cleared after that; the note, the item states and the open plan texts come back.`, noteAt);
    await bb.sdk.threads.clearContext({ threadId: id });
    await store.ticket(planId, (x) => void x.log.push({ at: Date.now(), text: `planner context cleared (${why})` }));
  }

  /** Same as `bb plugin build && bb plugin reload factory`. The reload restarts this plugin, so it runs after the reply. */
  async function buildSelf() {
    const r = await capture([process.env.BB_CLI || "bb", "plugin", "build", SELF], SELF);
    if (r.exitCode !== 0) throw new Error(`Build failed. Run \`${RELOAD_COMMAND}\` by hand.\n${r.out.slice(-1500)}`);
  }
  const reloadSoon = () => void setTimeout(() => void bb.sdk.plugins.reload({ pluginId: bb.pluginId }).catch((e) => ((reloading = false), bb.log.warn(`reload: ${e}`))), 500);
  bb.events.on("thread.idle", ({ thread }) => {
    if (archiveLater.delete(thread.id)) void bb.sdk.threads.archive({ threadId: thread.id }).catch(() => {});
    const plan = lastBoard.tickets.find((t) => isPlanner(t, thread.id) && t.state === "Plan");
    // A large planner hands off and clears, like the Foreman below. Returned so the idle handler awaits it.
    if (plan && !planHandoffs.has(plan.id)) {
      return bb.sdk.threads.context({ threadId: thread.id }).then(({ usage }) => {
        if (usage && usage.usedTokens > 0.4 * usage.modelContextWindow) return handoffPlanner(plan.id, "the thread is large");
      }).catch((e) => bb.log.warn(`planner handoff ${plan.id}: ${errText(e)}`));
    }
    if (thread.id !== foremanId) return;
    // Keep the Foreman small: clear it when idle and over 40% of its context window.
    void bb.sdk.threads.context({ threadId: thread.id }).then(({ usage }) => {
      if (usage && usage.usedTokens > 0.4 * usage.modelContextWindow) return clearForeman();
    }).catch((e) => bb.log.warn(`foreman clear: ${e}`));
  });

  /** PR state from gh (copied from chief-of-staff v1 ghPr). */
  const ghRead = (argv: string[]) => (assertReadOnlyGh(argv), capture(argv, homedir()));
  async function ghPr(url: string): Promise<Partial<Output> & { read: PrRead }> {
    const r = await ghRead(["gh", "pr", "view", url, "--json", "state,isDraft,reviewDecision,statusCheckRollup,comments,reviews"]);
    if (r.exitCode !== 0) throw new Error(r.out);
    const check = z.object({ conclusion: z.string().nullish(), status: z.string().nullish(), state: z.string().nullish() });
    const pr = z
      .object({ state: z.string(), isDraft: z.boolean(), reviewDecision: z.string().nullish(), statusCheckRollup: z.array(check.extend({ name: z.string().nullish(), context: z.string().nullish() })).nullish(), comments: z.array(z.any()).nullish(), reviews: z.array(z.any()).nullish() })
      .parse(JSON.parse(r.out.slice(r.out.indexOf("{"))));
    const results = (pr.statusCheckRollup ?? []).map((c) => (c.conclusion || c.state || c.status || "").toUpperCase());
    const checks = results.length === 0
      ? "none"
      : results.some((x) => ["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"].includes(x))
        ? "failing"
        : results.every((x) => ["SUCCESS", "NEUTRAL", "SKIPPED"].includes(x)) ? "passing" : "pending";
    const status = pr.state === "MERGED" ? "merged" : pr.state === "CLOSED" ? "closed" : pr.isDraft ? "draft" : "open";
    return { status, checks, review: pr.reviewDecision ? pr.reviewDecision.toLowerCase() : null, read: readPr(pr as Parameters<typeof readPr>[0]) };
  }

  async function commitStatus(repo: string, sha: string): Promise<Partial<Output> | null> {
    const r = await capture(["git", "branch", "-r", "--contains", sha], repo);
    if (r.exitCode !== 0) return null;
    if (r.out.trim() !== "") return { status: "pushed" };
    const remotes = await capture(["git", "remote"], repo);
    return { status: remotes.out.trim() === "" ? "no remote" : "local" };
  }

  /** Reads pr and commit status from gh and git (each output at most every 10 min unless `only` names its ticket). */
  const checkedAt = new Map<string, number>();
  let shipperPolledAt: number | null = null;
  async function refreshOutputs(only?: string) {
    for (const t of (await store.read()).tickets) {
      if (only !== undefined && t.id !== only) continue;
      for (const [i, o] of t.outputs.entries()) {
        const key = `${t.id}#${i}`;
        if (!refreshDue(t, o)) continue;
        if (only === undefined && Date.now() - (checkedAt.get(key) ?? 0) < PR_TTL) continue;
        checkedAt.set(key, Date.now());
        const s = await (o.kind === "pr" ? ghPr(o.link) : commitStatus(t.repo, o.link)).catch((e) => (bb.log.warn(`output ${key}: ${e}`), null));
        if (s === null) continue;
        if (t.state === "Shipping") shipperPolledAt = Date.now();
        const { read, ...fields } = s as Partial<Output> & { read?: PrRead };
        await store.ticket(t.id, (x) => {
          const y = x.outputs[i];
          if (y === undefined || y.final) return;
          Object.assign(y, fields);
          y.final = isFinal(y);
          if (!settle(x, Date.now()) && read) watchPr(x, y, read, Date.now()); // the Shipping agent: flags only, never changes the PR
        });
      }
    }
  }

  async function state(): Promise<FactoryState> {
    const board = await store.read();
    const ids = new Set(board.tickets.flatMap((t) => [t.claim?.threadId, t.builderThreadId, t.plannerThreadId].filter((x): x is string => !!x && !x.startsWith("pending-"))));
    const threads: FactoryState["threads"] = {};
    await Promise.all([...ids].map(async (threadId) => {
      const th = await bb.sdk.threads.get({ threadId }).catch(() => null);
      if (th) threads[threadId] = { status: th.archivedAt ? "archived" : th.status, title: th.title };
    }));
    const waits = Object.fromEntries(board.tickets.flatMap((t) => { const w = t.state === "Shipping" ? waitsOn(t) : null; return w ? [[t.id, w]] : []; }));
    return { tickets: board.tickets, foremanThreadId: await getForeman(), leaseMs, threads, waits, limits: { pool, active: activeCount(board), needs: NEEDS_LIMIT }, nextPull: nextPull(board, pool), models, shipper: { since: SHIPPER_SINCE, polledAt: shipperPolledAt }, designDocs };
  }

  {
    const b = await store.read();
    for (const t of b.tickets) prev.set(t.id, t.state);
    holders = new Set(b.tickets.flatMap((t) => (t.claim ? [t.claim.threadId] : [])));
    foremanBrief = briefOf(b);
    lastBoard = b;
  }

  /** Who may do a board action: the board (an RPC from a client), the Foreman or the CoS thread (the CLI). */
  const actor = async (ctx: { threadId?: string; experimental_caller?: ExperimentalPluginRpcHandlerContext["experimental_caller"] }, what: string): Promise<Actor> => {
    // An RPC call carries no thread id; the SDK tells only "plugin" from "client" (the app, the bb CLI, agents).
    // shortcut: a same-user agent that drops its thread id looks like the board; no plugin check can stop that (see F-47 report)
    if (ctx.threadId === undefined && ctx.experimental_caller?.kind === "client") return "board";
    if (ctx.threadId !== undefined && ctx.threadId === (await getForeman())) return "Foreman";
    if (ctx.threadId !== undefined && ctx.threadId === (await getCos())) return "CoS";
    throw new Error(`Refused: only the Factory board, the Foreman or the Chief of Staff can ${what}.`);
  };
  const archiveBy = (id: string, archived: boolean, by: Actor) =>
    store.ticket(id, (t) => { const to = setArchived(t, archived, Date.now()); t.log.push({ at: Date.now(), text: `${archived ? "archive" : "unarchive"} by ${by}` }); return to; }); // not "archived ...": archivedFrom reads that line
  /** Dropping a claimed ticket archives its workers, as the Drop card option does. */
  async function moveBy(id: string, to: (typeof MOVE_TO)[number], by: Actor): Promise<string> {
    let holder: string | null = null;
    const t = await store.ticket(id, (t) => { holder = t.claim?.threadId ?? null; moveTicket(t, to, Date.now(), by); return structuredClone(t); });
    if (holder !== null) void archiveWorkers(t, holder);
    return t.state;
  }
  const priorityBy = (id: string, before: string | null, by: Actor) => store.write((b) => prioritize(b, id, before, Date.now(), by));
  const markBy = (id: string, index: number, by: Actor) =>
    store.ticket(id, (t) => (markOutput(t, index, Date.now(), by), t.state));
  bb.rpc.register(rpcContract, {
    state,
    dispatch: async ({ id }, ctx) => ({ threadId: await dispatch(id, true, await actor(ctx, "dispatch")) }),
    decide: async ({ id, index }, ctx) => ({ state: (await decideAndTell(id, index, await actor(ctx, "decide"))).state }),
    evidence_log: async ({ id, evidenceId }) => {
      const e = (await store.read()).tickets.find((t) => t.id === id)?.evidence.find((x) => x.id === evidenceId);
      if (e === undefined) throw new Error("No such evidence.");
      const { storageRootPath } = await bb.sdk.threads.storageLocation({ threadId: e.threadId });
      const file = await insideRoot(storageRootPath, e.logPath);
      return { text: (await readFile(file, "utf8")).slice(-200_000) };
    },
    output_view: async ({ id, index }) => {
      const t = (await store.read()).tickets.find((x) => x.id === id);
      const o = t?.outputs[index];
      if (t === undefined || o === undefined) throw new Error("No such output.");
      return o.kind === "commit" ? showCommit(t.repo, o.link) : readOutputFile(t.repo, join(SELF, docsProject(t.repo), "docs"), o.link);
    },
    set_model: async (a, ctx) => (await setModel(a, await actor(ctx, "set models")), { ok: true }),
    foreman_open: async () => ({ threadId: await ensureForeman() }),
    handoff: async (_, ctx) => (await actor(ctx, "hand off the Foreman"), { threadId: await handoffForeman() }),
    reload: async (_, ctx) => {
      await actor(ctx, "reload");
      await buildSelf();
      reloadSoon();
      return { ok: true };
    },
    set_pool: async ({ size }, ctx) => (await actor(ctx, "set the pool"), { size: await setPool(size) }),
    archive: async ({ id, archived }, ctx) => ({ state: await archiveBy(id, archived, await actor(ctx, "archive")) }),
    mark: async ({ id, index }, ctx) => ({ state: await markBy(id, index, await actor(ctx, "mark")) }),
    move: async ({ id, to }, ctx) => ({ state: await moveBy(id, to, await actor(ctx, "move")) }),
    start_now: async ({ id }, ctx) => {
      const by = await actor(ctx, "start a ticket now");
      await store.write((b) => startNow(b, id, Date.now(), by)); // onChange pumps: the next free slot takes it
      return { ok: true };
    },
    chat: async ({ id, to, text: msg }, ctx) => {
      const by = await actor(ctx, "chat with a ticket's agent");
      const threadId = await store.write((b) => humanChat(b, id, to, msg, Date.now()));
      await say(threadId, `[factory] Message from ${by === "board" ? "the human (Factory board)" : by} on ${id}:\n${msg.trim()}`);
      return { threadId };
    },
    priority: async ({ id, before }, ctx) => (await priorityBy(id, before, await actor(ctx, "set priority")), { ok: true }),
    edit: async ({ id, notify, ...f }, ctx) => {
      const { t, notified } = await editTicket(id, f, await actor(ctx, "edit"), notify === true);
      return { state: t.state, notified };
    },
    edit_draft: async ({ id, key, ...f }, ctx) => {
      const by = await actor(ctx, "edit a draft");
      const repo = f.repo === undefined ? undefined : await checkRepo(f.repo);
      await store.write((b) => editDraft(b, findTicket(b, id), key, { ...f, repo }, Date.now(), by));
      return { ok: true };
    },
    proposal: async ({ id, proposalId, apply }, ctx) => {
      const by = await actor(ctx, "apply or dismiss a planner proposal");
      const { pr, planner } = await store.write((b) => {
        const pr = (apply ? applyProposal : dismissProposal)(b, id, proposalId, Date.now(), by);
        const p = findTicket(b, id).plannerThreadId;
        return { pr, planner: p && !p.startsWith("pending-") ? p : null };
      });
      if (planner) await say(planner, `[factory] The human ${apply ? "applied" : "dismissed"} your edit ${pr.id} (${pr.parts.map((x) => x.id).join(", ")}).${apply ? " The tickets changed; history shows it as by planner, approved by human." : " No ticket changed."}`);
      return { ok: true as const };
    },
    mark_ready: async ({ id }, ctx) => {
      const by = await actor(ctx, "mark drafts ready");
      return { ids: await store.write((b) => markReady(b, findTicket(b, id), Date.now(), by)) };
    },
  });

  // Heartbeat: any event on a claim holder's thread renews its lease (written at most every 30s).
  const lastBeat = new Map<string, number>();
  bb.events.on("experimental_thread.events", ({ thread }) => {
    if (!holders.has(thread.id) || Date.now() - (lastBeat.get(thread.id) ?? 0) < 30_000) return;
    lastBeat.set(thread.id, Date.now());
    void store.write((b) => void b.tickets.forEach((t) => heartbeat(t, thread.id, Date.now())));
  });

  /** Reads the worker thread with the bb SDK. A missing thread reads as idle with no events. */
  async function probe(threadId: string): Promise<Probe> {
    const th = await bb.sdk.threads.get({ threadId }).catch(() => null);
    if (th === null) return { status: "missing", toolRunning: false, newestEventAt: 0, prompt: null };
    const [asks, newest, items] = await Promise.all([
      bb.sdk.threads.interactions.list({ threadId }).catch(() => []),
      bb.sdk.threads.events.list({ threadId, order: "desc", limit: "1" }).catch(() => []),
      bb.sdk.threads.events.list({ threadId, types: ["item/started", "item/completed"], order: "desc", limit: "100" }).catch(() => []),
    ]);
    const done = new Set<string>();
    let toolRunning = false;
    for (const r of items) { // newest first: a start with no later completion is still running
      const id = (r.data as { item?: { id?: string } }).item?.id;
      if (id === undefined) continue;
      if (r.type === "item/completed") done.add(id);
      else if (!done.has(id)) toolRunning = true;
    }
    const ask = asks[0] as { payload?: { kind?: string; reason?: string | null; subject?: { kind?: string; command?: string; toolName?: string | null } } } | undefined;
    const s = ask?.payload?.subject;
    const prompt = ask === undefined ? null : [s?.command ?? s?.toolName ?? s?.kind ?? ask.payload?.kind ?? "prompt", ask.payload?.reason].filter(Boolean).join(" - ").slice(0, 300);
    return { status: th.status, toolRunning, newestEventAt: newest[0]?.createdAt ?? 0, prompt };
  }

  // Stall check: when the lease runs out, read the worker thread first. Busy: renew. Idle: nudge, then park and archive. Prompt: Needs human.
  bb.background.service("stall-ladder", {
    async start(signal) {
      while (!signal.aborted) {
        await ensureForeman().catch((e) => bb.log.warn(`foreman: ${e}`));
        await refreshOutputs().catch((e) => bb.log.warn(`outputs: ${e}`));
        void pump();
        for (const t of (await store.read()).tickets) {
          if (!stallDue(t, Date.now(), leaseMs)) continue;
          const c = t.claim!;
          const a = stallAction(c, await probe(c.threadId));
          if (a.step === "nudge") await say(c.threadId, `Factory nudge: you hold ${t.id} (${c.station}) and have been quiet for ${ago(Date.now() - c.heartbeatAt)}. Continue, or run "bb factory submit ${t.id}" or "bb factory needs ${t.id} ...". If you stay idle ${NUDGE_GRACE_MS / 60_000} more minutes, the ticket is parked.`);
          const applied = await store.ticket(t.id, (x) => {
            if (x.claim?.threadId !== c.threadId || x.claim.nudgedAt !== c.nudgedAt || !stallDue(x, Date.now(), leaseMs)) return false;
            applyStall(x, a, Date.now()); // after the nudge is sent, so its own events count as before this check
            return true;
          });
          if (!applied) continue;
          bb.log.info(`stall check ${t.id} ${c.threadId}: ${a.step} (${a.reason})`);
          if (a.step === "park" && !c.threadId.startsWith("pending-")) {
            await bb.sdk.threads.archive({ threadId: c.threadId }).catch((e) => bb.log.warn(`archive ${c.threadId}: ${e}`)); // archive, never delete: history stays auditable
          }
          if (a.step === "park" || a.step === "needs-human") tell(`${t.id}: stall check ${a.step === "park" ? "parked the ticket and archived the worker" : "sent a permission prompt to Needs human"} (${a.reason}).`);
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 30_000);
          signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
        });
      }
    },
  });

  bb.cli.register({
    name: "factory",
    summary: "Software factory: tickets, stations, evidence gates and Needs human cards",
    commands: [
      { name: "list", summary: "List tickets", usage: "bb factory list [--json]" },
      { name: "show", summary: "Show one ticket with its evidence", usage: "bb factory show <id> [--json]" },
      { name: "add", summary: "Add a ticket (Ready; kind plan starts in Plan)", usage: `bb factory add <title> --repo <path> [--kind <${KINDS.join("|")}>] [--jira <KEY>] [--body <text>] [--project <tag>] [--depends F-3,F-4]` },
      { name: "batch", summary: "Add several Ready tickets with dependencies, all or none", usage: "bb factory batch --item <json>..." },
      { name: "graph", summary: "Show the dependency tree", usage: "bb factory graph [<id>]" },
      { name: "models", summary: "Read-only: model and effort per stage for the columns or one ticket", usage: "bb factory models [<id>] [--json]" },
      { name: "edit", summary: "Change a ticket no worker holds", usage: "bb factory edit <id> [--title <text>] [--body <text>] [--repo <path>] [--jira <KEY>] [--depends <ids>]" },
      { name: "dispatch", summary: "Claim the next station and start its worker", usage: "bb factory dispatch <id>" },
      { name: "evidence", summary: "Record a finished tool call from your own thread as evidence", usage: "bb factory evidence <id> --cmd <command>" },
      { name: "submit", summary: "Pass the station gate", usage: `bb factory submit <id> --note <handoff> --headline "<Done|To do|Waiting on X|Failed>: <one sentence>" [--bullet <fact>]...(max 4)` },
      { name: "reject", summary: "Verifier: send back as rework", usage: "bb factory reject <id> --note <why> [--headline <text> --bullet <fact>...]" },
      { name: "criterion", summary: "Verifier only: pass or fail one acceptance criterion with a reason", usage: `bb factory criterion <id> <n> pass|fail --reason "<one line>"` },
      { name: "needs", summary: "Raise a Needs human card", usage: `bb factory needs <id> --kind <${REASONS.join("|")}> --ask <text> --option "<label>:<state>"... --next <text> --headline "<Done|To do|Waiting on X|Failed>: <one sentence>" [--bullet <fact>]...(max 4)` },
      { name: "ask", summary: "Worker: ask the ticket's planner a question", usage: `bb factory ask <id> --question "<ends with ?>" --why <text>` },
      { name: "answer", summary: "Planner only: answer the worker on an item", usage: `bb factory answer <id> --text <answer>` },
      { name: "output", summary: "Record what the ticket made", usage: `bb factory output <id> <${OUTPUT_KINDS.join("|")}> [<link>] [--reason <text>]` },
      { name: "plan", summary: "Add a Plan ticket for a Jira key", usage: "bb factory plan <JIRA-KEY> --repo <path> [--body <text>]" },
      { name: "draft", summary: "Planner only: store draft items on its Plan ticket (the board marks them ready)", usage: "bb factory draft <plan-id> --item <json>...  (no body line over 300 characters)" },
      { name: "propose", summary: "Planner: propose the breakdown", usage: "bb factory propose <id> --item <json>...  (no acceptance line over 300 characters)" },
      { name: "propose-edit", summary: "Planner only: propose edits to tickets of its plan; the human applies all parts or none", usage: `bb factory propose-edit <plan-id> --part '{"id":"F-n","title"?,"body"?,"acceptance"?:[..],"dependsOn"?:[..]}'... --note <why>` },
      { name: "decide", summary: "Foreman and Chief of Staff only: answer a Needs human card", usage: "bb factory decide <id> <option number>" },
      { name: "mark", summary: "Foreman and Chief of Staff only: mark an output final", usage: "bb factory mark <id> <output number>" },
      { name: "archive", summary: "Foreman and Chief of Staff only: hide a Done or Dropped ticket", usage: "bb factory archive <id>" },
      { name: "unarchive", summary: "Foreman and Chief of Staff only: bring an Archived ticket back", usage: "bb factory unarchive <id>" },
      { name: "move", summary: "Foreman and Chief of Staff only: move a ticket no worker holds (Dropped also stops a held one)", usage: "bb factory move <id> --to <Plan|Ready|Dropped>" },
      { name: "priority", summary: "Foreman and Chief of Staff only: change the start order of Ready tickets", usage: "bb factory priority <id> --first|--before <F-id>" },
      { name: "design", summary: "Show or set a project's design doc URL", usage: "bb factory design <repo-tag> [--set <https-url>]" },
      { name: "pool", summary: "Show or set the pool size (max active workers)", usage: "bb factory pool [<n>]" },
      { name: "foreman", summary: "Show the Foreman", usage: "bb factory foreman" },
      { name: "note", summary: "Show or set the Foreman's handoff note", usage: `bb factory note [<plan-id>] [--set "<text>"]` },
    ],
    async run(argv, ctx) {
      const json = argv.includes("--json");
      const [command, id, ...args] = argv.filter((a) => a !== "--json");
      const ok = (value: unknown, out: string) => ({ exitCode: 0, stdout: json ? JSON.stringify(value) : out });
      const now = Date.now();
      try {
        switch (command) {
          case undefined:
          case "help":
          case "--help":
            return { exitCode: 0, stdout: usage };
          case "list": {
            const { tickets } = await store.read();
            return ok(tickets, tickets.length ? tickets.map((t) => line(t, now, tickets)).join("\n") : "No tickets.");
          }
          case "show": {
            const t = (await store.read()).tickets.find((x) => x.id === id?.toUpperCase());
            if (t === undefined) return { exitCode: 1, stderr: `No ticket ${id}.` };
            return ok(t, `${detail(t, designDocs)}\n\nLog:\n${t.log.map((l) => `  ${new Date(l.at).toLocaleTimeString()} ${l.text}`).join("\n")}`);
          }
          case "add": {
            const f = flags(args, ["repo", "jira", "body", "kind", "project", "depends"]);
            const title = [id ?? "", ...f.rest].join(" ").trim();
            if (title === "" || f.one("repo") === "") break;
            const repo = await checkRepo(f.one("repo"));
            const kind = (f.one("kind") || "code") as Kind;
            if (!KINDS.includes(kind)) throw new Error(`--kind must be one of ${KINDS.join(", ")}.`);
            const projectId = ctx.projectId ?? (await bb.sdk.projects.list({ includePersonal: true })).find((p) => p.kind === "personal")?.id;
            if (projectId === undefined) throw new Error("No project for this ticket.");
            const dependsOn = parseDeps(f.one("depends"));
            const t = await store.write((b) => {
              checkDeps(b.tickets, new Map([[`F-${b.nextId}`, dependsOn]]));
              const t: Ticket = {
                id: `F-${b.nextId++}`, title, kind, ...(dependsOn.length ? { dependsOn } : {}), body: f.one("body"), jira: f.one("jira") || null, repo, ...(f.one("project") ? { projectTag: f.one("project") } : {}), projectId, state: startState(kind),
                claim: null, builderThreadId: null, rework: false, attempts: 0, handoff: "", summary: null, evidence: [], needs: null, outputs: [],
                log: [{ at: now, text: "added" }],
              };
              b.tickets.push(t);
              return t;
            });
            return ok(t, `Added ${line(t, now)}`);
          }
          case "batch": {
            const raw = flags([id ?? "", ...args], ["item"]).all("item");
            if (raw.length === 0) break;
            const items = raw.map((r, i) => {
              try { return JSON.parse(r) as BatchItem & { project?: string }; } catch { throw new Error(`Item ${i + 1} is not valid JSON.`); }
            });
            for (const x of items) {
              if (typeof x.repo !== "string") throw new Error(`Item ${x.key ?? "?"} needs a repo.`);
              x.repo = await checkRepo(x.repo);
              if (x.project) x.projectTag = x.project;
            }
            const projectId = ctx.projectId ?? (await bb.sdk.projects.list({ includePersonal: true })).find((p) => p.kind === "personal")?.id;
            if (projectId === undefined) throw new Error("No project for these tickets.");
            const ids = await store.write((b) => addBatch(b, items, projectId, now));
            return ok(ids, `Added ${Object.entries(ids).map(([k, v]) => `${v} (${k})`).join(", ")}.`);
          }
          case "graph": {
            const { tickets } = await store.read();
            if (id !== undefined && !tickets.some((t) => t.id === id.toUpperCase())) return { exitCode: 1, stderr: `No ticket ${id}.` };
            return ok(tickets.filter((t) => t.dependsOn?.length).map((t) => ({ id: t.id, dependsOn: t.dependsOn, blockedBy: blockedBy(t, tickets) })), graphText(tickets, id?.toUpperCase()));
          }
          case "models": {
            const t = id === undefined ? undefined : (await store.read()).tickets.find((x) => x.id === id.toUpperCase());
            if (id !== undefined && t === undefined) return { exitCode: 1, stderr: `No ticket ${id}.` };
            const rows = STAGES.map((st) => ({ stage: st, ...(t ? resolve(models, t, st) : { ...models.column[st], from: { model: "column", effort: "column" } }) }));
            return ok(rows, rows.map((r) => `${r.stage.padEnd(7)} ${chip(r)}  (model from ${r.from.model}, effort from ${r.from.effort})`).join("\n"));
          }
          case "plan": {
            const f = flags(args, ["repo", "body"]);
            if (!id || !/^[A-Z][A-Z0-9]+-\d+$/.test(id) || !isAbsolute(f.one("repo"))) break;
            const repo = await realpath(f.one("repo"));
            const projectId = ctx.projectId ?? (await bb.sdk.projects.list({ includePersonal: true })).find((p) => p.kind === "personal")?.id;
            if (projectId === undefined) throw new Error("No project for this ticket.");
            const t = await store.write((b) => {
              const t: Ticket = {
                id: `F-${b.nextId++}`, title: `Plan ${id}`, body: f.one("body"), jira: id, repo, projectId, state: "Plan",
                claim: null, builderThreadId: null, rework: false, attempts: 0, handoff: "", summary: null, evidence: [], needs: null, outputs: [],
                log: [{ at: now, text: "added" }],
              };
              b.tickets.push(t);
              return t;
            });
            return ok(t, `Added ${line(t, now)}`);
          }
          case "propose": {
            if (!id) break;
            const items = flags(args, ["item"]).all("item");
            const t = await store.write((b) => { const t = b.tickets.find((x) => x.id === id.toUpperCase()); if (t === undefined) throw new Error(`No ticket ${id}. Run "bb factory list".`); proposePlan(t, ctx.threadId, items, now, b); t.summary = makeSummary("To do: approve the breakdown", [`${items.length} items proposed`], now); return structuredClone(t); });
            return ok(t, `${t.id} is now in Needs human with the breakdown. Stop and wait for the answer.`);
          }
          case "propose-edit": {
            if (!id) break;
            const f = flags(args, ["part", "note"]);
            const pr = await store.write((b) => {
              const r = proposeEdit(b, ctx.threadId, f.all("part"), f.one("note"), now);
              if (r.plan.id !== id.toUpperCase()) throw new Error(`Refused: you plan ${r.plan.id}, not ${id.toUpperCase()}.`);
              return r.proposal;
            });
            return ok(pr, `Proposed ${pr.id} on ${id.toUpperCase()} (${pr.parts.map((x) => x.id).join(", ")}). The human applies or dismisses it in the ticket window; the answer arrives as a message.`);
          }
          case "draft": {
            const raw = flags(args, ["item"]).all("item");
            if (!id || raw.length === 0) break;
            // Resolve each repo before the write, as batch does; bad JSON is left for setDrafts to name.
            const items = await Promise.all(raw.map(async (r) => {
              let o: Record<string, unknown>;
              try { o = JSON.parse(r); } catch { return r; }
              if (typeof o.repo === "string" && o.repo) o.repo = await checkRepo(o.repo);
              return JSON.stringify(o);
            }));
            const drafts = await store.write((b) => setDrafts(b, findTicket(b, id), ctx.threadId, items, now));
            return ok(drafts, `${id.toUpperCase()} has ${drafts.length} draft${drafts.length === 1 ? "" : "s"}: ${drafts.map((d) => d.key).join(", ")}. The board, the Foreman or the CoS marks them ready.`);
          }
          case "edit": {
            if (!id) break;
            const names = ["title", "body", "repo", "jira"] as const;
            const f = flags(args, [...names, "depends", "acceptance"]);
            if (f.rest.length) break;
            const by = await actor(ctx, "edit");
            const { t } = await editTicket(id, { ...Object.fromEntries(names.flatMap((n) => (f.all(n).length ? [[n, f.one(n)]] : []))), ...(f.all("depends").length ? { dependsOn: parseDeps(f.one("depends")) } : {}), ...(f.all("acceptance").length ? { acceptance: f.all("acceptance").filter((a) => a.trim() !== "") } : {}) }, by);
            return ok(t, `Edited ${line(t, now)}`);
          }
          case "design": {
            if (!id) break;
            const f = flags(args, ["set"]);
            if (f.rest.length) break;
            if (f.all("set").length === 0) return ok({ repoTag: id, url: designDocs[id] ?? null }, designDocs[id] ?? `No design doc for ${id}.`);
            const url = checkDesign(f.one("set").trim());
            // A planner may set only its own repo tag; anyone else must be the Foreman or the CoS.
            if (!(await store.read()).tickets.some((t) => t.state === "Plan" && isPlanner(t, ctx.threadId) && repoTagOf(t) === id)) await actor(ctx, `set the design doc (or the planner of an open Plan ticket in ${id})`);
            designDocs = { ...designDocs, [id]: url };
            await bb.storage.kv.set("designDocs", designDocs);
            bb.realtime.publish(CHANGED, {});
            return ok({ repoTag: id, url }, `${id} design doc: ${url}`);
          }
          case "dispatch": {
            if (!id) break;
            const threadId = await dispatch(id, false, await actor(ctx, "dispatch"));
            return ok({ threadId }, `${id.toUpperCase()} dispatched to ${threadId}`);
          }
          case "evidence": {
            const cmd = flags(args, ["cmd"]).one("cmd");
            if (!id || cmd === "") break;
            const e = await recordEvidence(id, cmd, ctx.threadId);
            return { exitCode: 0, stdout: json ? JSON.stringify(e) : `[factory] ${id.toUpperCase()} evidence ${e.id}: exit ${e.exitCode}, sha ${e.sha ?? "-"}, log ${e.logPath}` };
          }
          case "submit":
          case "reject": {
            if (!id) break;
            const f = flags(args, ["note", "headline", "bullet"]);
            const note = f.one("note");
            // A summary is required on submit and optional on reject; it is checked before the ticket moves.
            const summary = command === "submit" || f.one("headline") ? makeSummary(f.one("headline"), f.all("bullet"), now) : null;
            // The plugin's own repo: build now. The submit write sets `reloading`, so no verifier starts before the reload. A failed build is rework.
            const cur = command === "submit" ? (await store.read()).tickets.find((x) => x.id === id.toUpperCase()) : undefined;
            const own = cur?.claim?.station === "build" && cur.claim.threadId === ctx.threadId && cur.repo === dirname(SELF);
            if (own) {
              const r = await capture([process.env.BB_CLI || "bb", "plugin", "build", SELF], SELF);
              if (r.exitCode !== 0) {
                const why = `The plugin build failed before verify. Fix it and submit again.\n${r.out.slice(-1500)}`;
                await store.ticket(id, (t) => {
                  if (t.claim?.threadId !== ctx.threadId) throw new Error(`${t.id} is no longer claimed by you.`);
                  t.state = "Ready"; t.rework = true; t.builderThreadId = ctx.threadId ?? null; t.handoff = `Rework: ${why}`; t.claim = null;
                  t.log.push({ at: now, text: "build failed before verify; sent back to the builder" });
                });
                return { exitCode: 1, stderr: `[factory] ${why}` };
              }
            }
            if (own) reloading = true;
            const t = await store.ticket(id, (t) => {
              if (own) t.log.push({ at: now, text: "reload queued for verify" });
              if (command === "submit") submit(t, ctx.threadId, note, now);
              else reject(t, ctx.threadId, note, now);
              if (summary) t.summary = summary;
              return structuredClone(t);
            }).catch((e) => ((reloading = false), Promise.reject(e)));
            if (own) reloadSoon();
            return ok(t, `${t.id} -> ${t.state}${t.rework ? " (rework for the builder)" : ""}. Your claim is released; you are done with ${t.id}.`);
          }
          case "criterion": {
            const f = flags(args, ["reason"]);
            const [n, verdict] = f.rest;
            if (!id || !n || !verdict || f.rest.length > 2) break;
            const v = await store.ticket(id, (t) => setCriterion(t, ctx.threadId, Number(n), verdict, f.one("reason"), now));
            return ok(v, `${id.toUpperCase()} criterion ${n}: ${verdict} recorded.`);
          }
          case "needs": {
            if (!id) break;
            const f = flags(args, ["kind", "question", "why", "where", "option", "step", "headline", "bullet"]);
            const summary = makeSummary(f.one("headline"), f.all("bullet"), now);
            const options: Option[] = f.all("option").map((raw) => {
              const [label = "", effect = "", to = "", action, ...extra] = raw.split("|").map((x) => x.trim());
              if (!label || !STATES.includes(to as State) || extra.length) throw new Error(`Bad --option "${raw}"; use "<label> | <what happens next> | <Ready|Build|Verify>[ | <action>]".`);
              return { label, effect, to: to as State, ...(action ? { action: action as Action } : {}) };
            });
            const steps = f.all("step");
            const t = await store.write((b) => {
              const t = findTicket(b, id);
              const n = { kind: f.one("kind") as Reason, ask: f.one("question"), why: f.one("why"), where: f.one("where"), options, ...(steps.length ? { steps } : {}) };
              // The item's planner escalates a worker question; it holds no claim on the item.
              if (ctx.threadId !== undefined && planOf(b, t.id)?.plannerThreadId === ctx.threadId) raiseNeeds(t, n, now);
              else workerNeeds(t, ctx.threadId, n, now);
              t.summary = summary;
              return structuredClone(t);
            });
            return ok(t, `${t.id} is now in Needs human. Stop and wait; the human's answer arrives as a message.`);
          }
          case "ask": {
            const f = flags(args, ["question", "why"]);
            if (!id) break;
            const to = await store.write((b) => askPlanner(b, id, ctx.threadId, f.one("question"), f.one("why"), now));
            await say(to, `[factory] Worker question on ${id.toUpperCase()}: ${f.one("question")}\nWhy: ${f.one("why")}\nAnswer with \`bb factory answer ${id.toUpperCase()} --text "<answer>"\`, or escalate with \`bb factory needs ${id.toUpperCase()} ...\` (prod, outward-facing, scope, money, security).`);
            return ok({ to }, `Sent to the ${id.toUpperCase()} planner. End your turn; the answer arrives as a message.`);
          }
          case "answer": {
            const text = flags(args, ["text"]).one("text");
            if (!id) break;
            const to = await store.write((b) => answerWorker(b, id, ctx.threadId, text, now));
            await say(to, `[factory] Planner answer on ${id.toUpperCase()}: ${text}`);
            return ok({ to }, `Answer sent to the ${id.toUpperCase()} worker and logged on the ticket.`);
          }
          case "output": {
            const f = flags(args, ["reason"]);
            const [kind, link = ""] = f.rest;
            if (!id || !kind) break;
            const o = await store.ticket(id, (t) => addOutput(t, ctx.threadId, kind, link, f.one("reason"), now));
            await refreshOutputs(id.toUpperCase());
            return ok(o, `${id.toUpperCase()} output ${o.kind} recorded (${o.status}${o.final ? ", final" : ", the plugin tracks it"}).`);
          }
          case "decide":
          case "mark": {
            const n = Number(args[0]); // 1-based, as "bb factory show" numbers options and outputs
            if (!id || !Number.isInteger(n) || n < 1 || args.length > 1) break;
            const by = await actor(ctx, command);
            const to = command === "decide" ? (await decideAndTell(id, n - 1, by)).state : await markBy(id, n - 1, by);
            return ok({ state: to }, `${id.toUpperCase()} -> ${to}`);
          }
          case "archive":
          case "unarchive": {
            if (!id) break;
            const to = await archiveBy(id, command === "archive", await actor(ctx, command));
            return ok({ state: to }, `${id.toUpperCase()} -> ${to}`);
          }
          case "move": {
            const to = flags(args, ["to"]).one("to") as (typeof MOVE_TO)[number];
            if (!id || !MOVE_TO.includes(to)) break;
            const state = await moveBy(id, to, await actor(ctx, "move"));
            return ok({ state }, `${id.toUpperCase()} -> ${state}`);
          }
          case "priority": {
            const f = flags(args, ["before"]);
            const first = f.rest.length === 1 && f.rest[0] === "--first";
            if (!id || first === !!f.one("before") || (!first && f.rest.length)) break;
            await priorityBy(id, first ? null : f.one("before"), await actor(ctx, "set priority"));
            return ok({ ok: true }, `${id.toUpperCase()} now starts ${first ? "first" : `before ${f.one("before").toUpperCase()}`} among Ready tickets.`);
          }
          case "pool": {
            if (id) { await actor(ctx, "set the pool"); await setPool(Number(id)); }
            return ok({ pool }, `Pool size ${pool}: at most ${pool} active workers; extra Ready tickets wait.`);
          }
          case "note": {
            if (id !== undefined && /^F-\d+$/i.test(id)) {
              const pid = id.toUpperCase();
              if (args.length === 0) {
                const n = (await store.read()).tickets.find((t) => t.id === pid)?.plannerNote ?? null;
                return ok(n, n?.text ?? "No handoff note.");
              }
              const text = args[0] === "--set" && args.length === 2 ? args[1].trim() : "";
              if (text === "") break;
              if (text.split("\n").length > PLAN_NOTE_LINES) throw new Error(`The note has more than ${PLAN_NOTE_LINES} lines. Make it shorter.`);
              const saved = { text, at: Date.now() };
              await store.ticket(pid, (x) => {
                if (!isPlanner(x, ctx.threadId)) throw new Error(`${pid}: only its planner (${x.plannerThreadId ?? "none"}) can set its note.`);
                x.plannerNote = saved;
              });
              return ok(saved, `Handoff note saved on ${pid}. Your next session gets it in its instructions.`);
            }
            if (id === undefined) return ok(foremanNote, foremanNote?.text ?? "No handoff note.");
            const text = id === "--set" ? (args[0] ?? "").trim() : "";
            if (text === "" || args.length > 1) break;
            if (text.split("\n").length > NOTE_LINES) throw new Error(`The note has more than ${NOTE_LINES} lines. Make it shorter.`);
            foremanNote = { text, at: Date.now() };
            await bb.storage.kv.set("foremanNote", foremanNote);
            return ok(foremanNote, "Handoff note saved. Your next session gets it in its instructions.");
          }
          case "foreman": {
            if (id === "--clear") return { exitCode: 1, stderr: "Refused: clear the Foreman on the Factory board." };
            const threadId = await ensureForeman();
            return ok({ threadId }, `The Foreman is ${threadId}.`);
          }
        }
        return { exitCode: 1, stderr: usage };
      } catch (e) {
        return { exitCode: 1, stderr: e instanceof Error ? e.message : String(e) };
      }
    },
  });

  // One-time move of old report links (bb-plugin-factory/docs/ and plugin-factory/docs/) to the per-project path.
  // Runs last: a store write calls onBoard, which needs everything above to exist.
  for (const t of (await store.read()).tickets) {
    const old = /\/bb-plugin-factory\/(plugin-factory\/)?docs\//;
    const to = `/bb-plugin-factory/${docsProject(t.repo)}/docs/`;
    if (t.outputs.some((o) => old.test(o.link) && !o.link.includes(to))) {
      await store.ticket(t.id, (x) => x.outputs.forEach((o) => { o.link = o.link.replace(old, to); }));
    }
  }
}
