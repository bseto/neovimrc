// bb-plugin-chief-of-staff — backend.
//
// Stores which thread is the chief of staff (CoS) and a small record per
// worker thread (proxy answers, a one-line summary, an open escalation).
// The board page reads it over RPC; agents write it with `bb chief-of-staff`.
import { execFile } from "node:child_process";
import { readFile, rm, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

/** What the user reads in "Needs you": short context, then numbered questions. Limits keep it concise. */
const briefSchema = z.object({
  happened: z.string().trim().min(1).max(300),
  now: z.string().trim().min(1).max(300),
  questions: z
    .array(
      z.object({
        q: z.string().trim().min(1).max(200),
        options: z.array(z.string().trim().min(1).max(60)).max(5).default([]),
        recommend: z.string().trim().min(1).max(60).optional(),
      }),
    )
    .min(1)
    .max(5),
});
export type Brief = z.infer<typeof briefSchema>;

const threadInfoSchema = z.object({
  answered: z.number(),
  lastAnswer: z.string().optional(),
  summary: z.string().optional(),
  summaryAt: z.number().optional(),
  escalation: z.object({ reason: z.string(), at: z.number() }).optional(),
  brief: briefSchema.extend({ from: z.enum(["worker", "cos"]), at: z.number() }).optional(),
  answersSentAt: z.number().optional(),
});
export type ThreadInfo = z.infer<typeof threadInfoSchema>;

const stateSchema = z.object({
  cosThreadId: z.string().nullable(),
  threads: z.record(z.string(), threadInfoSchema),
  /** Why each board thread needs the user (see needsReason); absent when it does not. */
  needs: z.record(z.string(), z.string()),
  /** Open question-kind agenda items per board thread, oldest first. */
  questions: z.record(
    z.string(),
    z.array(
      z.object({
        id: z.string(),
        text: z.string(),
        context: z.string().optional(),
        recommend: z.string().optional(),
        at: z.number(),
      }),
    ),
  ),
  /** Context usage per board thread (tokens), read when the thread goes idle. */
  context: z.record(z.string(), z.object({ used: z.number(), window: z.number() })),
  /** Live or last worker handoff per board thread (since the plugin started). */
  handoffs: z.record(z.string(), z.object({ step: z.enum(["running", "done", "failed"]), text: z.string(), at: z.number() })),
});
export type CosState = z.infer<typeof stateSchema>;

const prSchema = z.object({
  number: z.number(),
  title: z.string(),
  url: z.string(),
  repo: z.string(),
  state: z.enum(["open", "draft", "closed", "merged"]),
  checks: z.enum(["passing", "failing", "pending", "none"]),
  /** GitHub reviewDecision in lower case (approved, changes_requested, review_required), or null. */
  review: z.string().nullable(),
});
export type ThreadPr = z.infer<typeof prSchema>;

export const rpcContract = defineRpcContract({
  /** The thread's model-written status line; a stale one triggers a background refresh. */
  status_line: {
    input: z.object({ threadId: z.string() }),
    output: z.object({ text: z.string(), at: z.number() }).nullable(),
  },
  /** Open PRs the thread made (created, edited or pushed), with their state from `gh`. */
  thread_prs: {
    input: z.object({ threadId: z.string(), refresh: z.boolean().optional() }),
    output: z.array(prSchema),
  },
  state_get: { input: z.null(), output: stateSchema },
  escalation_clear: {
    input: z.object({ threadId: z.string() }),
    output: z.object({ ok: z.literal(true) }),
  },
  cos_create: { input: z.null(), output: z.object({ threadId: z.string() }) },
  /** Open PRs of the CoS's archived workers, grouped by thread. */
  archived_prs: {
    input: z.object({ refresh: z.boolean().optional() }),
    output: z.array(z.object({ threadId: z.string(), title: z.string(), prs: z.array(prSchema) })),
  },
  /** A user note from a card's "Tell…" box, sent to the CoS and labelled with the card's thread. */
  tell_cos: {
    input: z.object({ threadId: z.string(), text: z.string().trim().min(1).max(4000) }),
    output: z.object({ cosThreadId: z.string(), delivery: z.string() }),
  },
  /** Clears the CoS thread's model context, like `bb thread clear <cos-id>`. */
  cos_clear: { input: z.null(), output: z.object({ threadId: z.string() }) },
  /** Starts "handoff + clear" on a worker; throws the refusal reason. Progress shows in state_get.handoffs. */
  worker_handoff: { input: z.object({ threadId: z.string() }), output: z.object({ ok: z.literal(true) }) },
  answers_submit: {
    input: z.object({
      threadId: z.string(),
      interactionId: z.string().nullable(),
      answers: z
        .array(
          z.object({
            q: z.string().max(200),
            a: z.string().trim().min(1).max(500),
            questionId: z.string().nullable(),
          }),
        )
        .min(1)
        .max(5),
    }),
    output: z.object({ ok: z.literal(true) }),
  },
  resolve_file: {
    input: z.object({
      kind: z.enum(["host", "thread-storage", "workspace"]),
      path: z.string().min(1),
      threadId: z.string().nullable(),
      environmentId: z.string().nullable(),
    }),
    output: z.object({ path: z.string() }),
  },
});

/** Realtime channel the page listens on. */
export const COS_CHANGED = "cos-changed";
const MAX_TEXT = 500;
const AGENDA_KINDS = ["followup", "question", "proposal"] as const;
type AgendaKind = (typeof AGENDA_KINDS)[number];

/** The zone label `date` prints (the user's reference); Node's ICU can name the same offset differently. */
let dateZoneLabel: string | null = null;

/** "YYYY-MM-DD HH:MM TZ" in the machine's local time zone. */
function localTime(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  const tz =
    dateZoneLabel ??
    new Intl.DateTimeFormat("en-US", { timeZoneName: "short" }).formatToParts(d).find((x) => x.type === "timeZoneName")?.value ??
    "";
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())} ${tz}`;
}
const STATUS_MODEL = "claude-haiku-5-5";
const STATUS_VERSION = "3"; // bump when the prompt changes, so cached lines are rewritten once
const STATUS_TAIL = 2500; // characters of the thread's final output the model reads
const BUSY = new Set(["starting", "active", "stopping"]);
/** Rules and decisions live in the bb memory plugin (global scope); the skill has the full commands. */
const MEMORY_HELP = [
  "Memory (bb memory plugin, global scope):",
  "  rules:     bb memory search cos-rule --scope global --limit 100",
  "  decisions: bb memory search cos-decision <topic words> --scope global",
  "  log:       bb memory add --scope global --kind decision --tag cos-decision ... (see the chief-of-staff skill)",
].join("\n");
const MAX_PRS = 40;
/** Strict GitHub PR URL; only these reach `gh`, as one execFile argument. */
const PR_REF =
  /https:\/\/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d{1,7})\b|\b([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9_.-]+) ?#(\d{1,7})\b/g;
const run = promisify(execFile);

/**
 * What one shell command did to PRs: "<pr url>" for `gh pr create` (URL in its output) and `gh pr edit|ready`,
 * "branch:<name>" for each branch a `git push` sent. A `git push -q origin HEAD` names no branch, so it is missed.
 */
export function commandActs(command: string, output: string): string[] {
  const acts: string[] = [];
  // Heredoc bodies are file text (prompts, PR bodies, test code), not commands that ran.
  command = command.replace(/<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2(?=\n|$)/g, "");
  const URL = /https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+\/pull\/\d+/g;
  if (/\bgh pr create\b/.test(command)) for (const m of output.matchAll(URL)) acts.push(m[0]);
  for (const m of command.matchAll(/\bgh pr (?:edit|ready) +(\S+)([^\n;&|]*)/g)) {
    const repo = /(?:-R|--repo)[ =]([A-Za-z0-9-]+\/[A-Za-z0-9_.-]+)/.exec(m[2]!);
    if (/^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+$/.test(m[1]!)) acts.push(m[1]!);
    else if (/^\d+$/.test(m[1]!) && repo) acts.push(`https://github.com/${repo[1]}/pull/${m[1]}`);
  }
  const PUSH = /(?:^|[;&|(\n]\s*)git (?:-C \S+ )?push((?: +[^\s;&|)]+)*)/g; // only at a command start
  const pushes = [...command.matchAll(PUSH)];
  if (pushes.length > 0) {
    // Push output: "   a1b2..c3d4  src -> dst" or " * [new branch]  src -> dst".
    for (const m of output.matchAll(/(?:\.\.\.?\S+|\[new branch\]) +\S+ -> (\S+)/g)) acts.push(`branch:${m[1]}`);
    for (const m of pushes) {
      const args = m[1]!.trim().split(/ +/).filter((a) => /^[\w.\/:+-]+$/.test(a) && !a.startsWith("-"));
      for (const ref of args.slice(1)) {
        const dst = ref.split(":").pop()!.replace(/^\+/, "").replace(/^refs\/heads\//, "");
        if (dst && dst !== "HEAD") acts.push(`branch:${dst}`);
      }
    }
  }
  return acts;
}

export default async function plugin(bb: BbPluginApi) {
  dateZoneLabel = await run("date", ["+%Z"]).then((r) => r.stdout.trim() || null, () => null);
  // The "Next for you" summary was removed; drop its stored history once.
  void bb.storage.kv.delete("glance").catch(() => {});

  const getCos = async () => (await bb.storage.kv.get<string>("cosThreadId")) ?? null;
  const getThreads = async () =>
    (await bb.storage.kv.get<Record<string, ThreadInfo>>("threads")) ?? {};

  // Writes run one at a time, so quick back-to-back commands (escalate, then note) cannot overwrite each other.
  let writes: Promise<unknown> = Promise.resolve();
  function serial<T>(fn: () => Promise<T>): Promise<T> {
    const write = writes.then(fn);
    writes = write.catch(() => {});
    return write;
  }
  function patchThread(threadId: string, fn: (info: ThreadInfo) => void): Promise<void> {
    return serial(async () => {
      const threads = await getThreads();
      const info = threads[threadId] ?? { answered: 0 };
      fn(info);
      threads[threadId] = info;
      await bb.storage.kv.set("threads", threads);
      bb.realtime.publish(COS_CHANGED, { threadId });
      scheduleBrief();
    });
  }

  // ---- Agenda: the CoS's own follow-ups and open items (temporary state, so plugin storage, not memory).
  type AgendaItem = {
    id: string;
    text: string;
    kind: AgendaKind;
    threadId?: string;
    /** 1-2 lines the user needs to answer a question without opening the chat. */
    context?: string;
    /** The CoS recommendation for a question. */
    recommend?: string;
    at: number;
    doneAt?: number;
  };
  const itemLine = (i: AgendaItem) =>
    [
      `[${i.id}] ${i.kind}: ${i.text}`,
      i.context ? ` Context: ${i.context}` : "",
      i.recommend ? ` CoS recommends: ${i.recommend}` : "",
      i.threadId ? ` (thread:${i.threadId})` : "",
    ].join("");
  type Agenda = { nextId: number; items: AgendaItem[] };
  const getAgenda = async () => (await bb.storage.kv.get<Agenda>("agenda")) ?? { nextId: 1, items: [] };
  function patchAgenda<T>(fn: (agenda: Agenda) => T): Promise<T> {
    return serial(async () => {
      const agenda = await getAgenda();
      const result = fn(agenda);
      const weekAgo = Date.now() - 7 * 86_400_000;
      agenda.items = agenda.items.filter((item) => item.doneAt === undefined || item.doneAt > weekAgo);
      await bb.storage.kv.set("agenda", agenda);
      bb.realtime.publish(COS_CHANGED, {});
      scheduleBrief();
      return result;
    });
  }

  // ---- Resume brief: rebuilt from live data, injected into the CoS thread when its provider session is built.
  let briefCache = "";
  let briefCos: string | null = null;
  let briefTimer: ReturnType<typeof setTimeout> | null = null;

  async function buildBrief(): Promise<string> {
    const cos = await getCos();
    if (cos === null) return "";
    const [children, infos, lines, agenda] = await Promise.all([
      bb.sdk.threads.list({ parentThreadId: cos, limit: 100 }),
      getThreads(),
      getLines(),
      getAgenda(),
    ]);
    const now = Date.now();
    const out = [
      `# Chief-of-staff resume brief (built ${localTime(now)})`,
      "A snapshot of the board and your agenda, for after a context clear. Run `bb chief-of-staff resume` for a fresh one.",
      "",
      "## Needs the user",
    ];
    const needs = children.filter((t) => needsReason(t, infos[t.id], lines[t.id], agenda) !== null);
    for (const t of needs) {
      const info = infos[t.id];
      const reason = needsReason(t, info, lines[t.id], agenda)!;
      out.push(
        info?.escalation
          ? `- ${t.title ?? t.id} (thread:${t.id}), escalated ${localTime(info.escalation.at)}: ${reason}`
          : `- ${t.title ?? t.id} (thread:${t.id}): ${reason}`,
      );
      info?.brief?.questions.forEach((q, i) =>
        out.push(`  ${i + 1}. ${q.q}${q.options.length ? ` [${q.options.join(" | ")}]` : ""}`),
      );
      for (const q of agenda.items.filter((i) => i.doneAt === undefined && i.threadId === t.id && i.kind === "question")) {
        out.push(`  - ${itemLine(q).replace(` (thread:${t.id})`, "")}`);
      }
      if (info?.answersSentAt) out.push(`  The user sent answers at ${localTime(info.answersSentAt)}: relay, log, resolve.`);
    }
    if (needs.length === 0) out.push("- nothing");
    out.push("", "## Agenda (open)");
    const open = agenda.items.filter((item) => item.doneAt === undefined);
    for (const item of open) out.push(`- ${itemLine(item)}, since ${localTime(item.at)}`);
    if (open.length === 0) out.push("- nothing");
    out.push("", "## Threads");
    for (const t of children) {
      out.push(`- ${t.title ?? t.id} (thread:${t.id}, ${t.status})`);
      const line = lines[t.id];
      if (line) out.push(`  status (${localTime(line.at)}): ${line.text.replace(/\n/g, " / ")}`);
      const note = infos[t.id]?.summary;
      if (note) out.push(`  note: ${note}`);
      const prs = lastPrs.get(t.id) ?? [];
      if (prs.length) out.push(`  open PRs: ${prs.map((p) => `${p.repo}#${p.number} (${p.state})`).join(", ")}`);
    }
    if (children.length === 0) out.push("- none");
    out.push(
      "",
      "## Look up",
      "- Rules: `bb memory search cos-rule --scope global --limit 100`",
      `- Today's decisions: \`bb memory search cos-decision ${localTime(now).slice(0, 10)} --scope global\``,
      "- Agenda: `bb chief-of-staff agenda`",
    );
    const text = out.join("\n");
    return text.length > 6000 ? `${text.slice(0, 5980)}\n… (truncated)` : text;
  }

  async function rebuildBrief(): Promise<string> {
    briefCos = await getCos();
    briefCache = await buildBrief();
    return briefCache;
  }
  /** Coalesces rebuilds: at most one every 2 seconds, however many events arrive. */
  function scheduleBrief() {
    if (briefTimer !== null) return;
    briefTimer = setTimeout(() => {
      briefTimer = null;
      rebuildBrief().catch((cause: unknown) => bb.log.warn(`resume brief failed: ${String(cause)}`));
    }, 2000);
  }
  bb.onDispose(() => {
    if (briefTimer !== null) clearTimeout(briefTimer);
  });
  // Worker resume briefs from `handoff`, by thread id; loaded once, then kept in step with kv.
  type WorkerBrief = { text: string; at: number };
  const workerBriefs = new Map(Object.entries((await bb.storage.kv.get<Record<string, WorkerBrief>>("workerBriefs")) ?? {}));
  const workerBriefText = (b: WorkerBrief) =>
    [
      `# Your resume brief (you wrote it at ${localTime(b.at)}, before a context clear)`,
      "Messages in this chat after that time are newer than the brief.",
      "",
      b.text,
    ].join("\n");
  // Synchronous by contract: the CoS gets the board brief; a worker gets its own handoff brief.
  bb.agents.contributeInstructions(({ threadId }) => {
    if (threadId === briefCos) return briefCache || null;
    const brief = workerBriefs.get(threadId);
    return brief ? workerBriefText(brief) : null;
  });

  // ---- Context usage per board thread: read on idle (bb has no plugin event for usage), cached.
  const contexts = new Map<string, { used: number; window: number }>();
  async function refreshContext(threadId: string) {
    const usage = (await bb.sdk.threads.context({ threadId }).catch(() => null))?.usage;
    if (usage) contexts.set(threadId, { used: usage.usedTokens, window: usage.modelContextWindow });
    else contexts.delete(threadId);
  }
  bb.events.on("thread.idle", ({ thread }) => {
    if (thread.parentThreadId === briefCos && briefCos !== null) {
      void refreshContext(thread.id).then(() => bb.realtime.publish(COS_CHANGED, { threadId: thread.id }));
    }
  });
  bb.events.on("thread.idle", () => scheduleBrief());
  bb.events.on("thread.active", () => scheduleBrief());
  bb.events.on("thread.failed", () => scheduleBrief());
  bb.events.on("thread.archived", () => scheduleBrief());
  bb.events.on("thread.unarchived", () => scheduleBrief());
  bb.events.on("experimental_thread.parentChanged", () => scheduleBrief());
  scheduleBrief();

  /**
   * The one "needs the user" rule, shared by the board column (via state_get) and the resume brief (and so
   * the "Next for you" summary). The page adds bb's live pending-prompt flag on top.
   */
  function needsReason(
    thread: { id: string; status: string },
    info: ThreadInfo | undefined,
    line: StatusLine | undefined,
    agenda: Agenda,
  ): string | null {
    if (info?.escalation) return info.escalation.reason;
    const questions = agenda.items.filter((i) => i.doneAt === undefined && i.threadId === thread.id && i.kind === "question");
    if (questions.length) return `${questions.length} open question${questions.length === 1 ? "" : "s"}`;
    const first = line?.text.split("\n")[0] ?? "";
    // A busy thread is working again, so its "Waiting on user" line is stale until the writer updates it.
    if (!BUSY.has(thread.status) && /^(to do|waiting on (the )?user)\b/i.test(first)) {
      return first.replace(/^(to do|waiting on (the )?user):?\s*/i, "") || "waiting on you";
    }
    const items = agenda.items.filter(
      (i) => i.doneAt === undefined && i.threadId === thread.id && i.kind === "followup",
    );
    return items.length ? items.map((i) => `[${i.id}] ${i.text}`).join("; ") : null;
  }

  async function readState(): Promise<CosState> {
    const cos = await getCos();
    const [threads, lines, agenda, children] = await Promise.all([
      getThreads(),
      getLines(),
      getAgenda(),
      cos === null ? Promise.resolve([]) : bb.sdk.threads.list({ parentThreadId: cos, limit: 100 }),
    ]);
    const needs: Record<string, string> = {};
    const questions: CosState["questions"] = {};
    await Promise.all(children.filter((t) => !contexts.has(t.id)).map((t) => refreshContext(t.id)));
    const context = Object.fromEntries(children.flatMap((t) => (contexts.has(t.id) ? [[t.id, contexts.get(t.id)!]] : [])));
    const handoffState = Object.fromEntries(children.flatMap((t) => (handoffs.has(t.id) ? [[t.id, handoffs.get(t.id)!]] : [])));
    for (const t of children) {
      const reason = needsReason(t, threads[t.id], lines[t.id], agenda);
      if (reason) needs[t.id] = reason;
      const open = agenda.items.filter((i) => i.doneAt === undefined && i.threadId === t.id && i.kind === "question");
      if (open.length) {
        // bb RPC results must be plain JSON: leave out unset fields rather than sending undefined.
        questions[t.id] = open.map(({ id, text, context, recommend, at }) => ({
          id,
          text,
          at,
          ...(context ? { context } : {}),
          ...(recommend ? { recommend } : {}),
        }));
      }
    }
    return { cosThreadId: cos, threads, needs, questions, context, handoffs: handoffState };
  }

  /** Returns the live CoS thread, or spawns one in the personal project and claims it. */
  let creating: Promise<string> | null = null;
  async function ensureCos(): Promise<string> {
    const existing = await getCos();
    if (existing !== null) {
      const thread = await bb.sdk.threads.get({ threadId: existing }).catch(() => null);
      if (thread !== null && thread.archivedAt === null) return existing;
    }
    const projects = await bb.sdk.projects.list({ includePersonal: true });
    const personal = projects.find((p) => p.kind === "personal");
    if (personal === undefined) throw new Error("No personal project to start the chief of staff in.");
    const thread = await bb.sdk.threads.spawn({
      projectId: personal.id,
      environment: { type: "host", workspace: { type: "personal" } },
      title: "Chief of staff",
      prompt: "You are my chief of staff. Follow the chief-of-staff skill.",
    });
    await bb.storage.kv.set("cosThreadId", thread.id);
    bb.realtime.publish(COS_CHANGED, {});
    return thread.id;
  }

  /** The file's absolute path on this machine, from a bb file-opener source. */
  async function resolveFile(input: {
    kind: "host" | "thread-storage" | "workspace";
    path: string;
    threadId: string | null;
    environmentId: string | null;
  }): Promise<string> {
    let file = input.path;
    if (input.kind === "thread-storage") {
      if (input.threadId === null) throw new Error("No thread for this thread-storage file.");
      const { storageRootPath } = await bb.sdk.threads.storageLocation({ threadId: input.threadId });
      file = join(storageRootPath, input.path);
    } else if (input.kind === "workspace") {
      const environmentId =
        input.environmentId ??
        (input.threadId === null
          ? null
          : (await bb.sdk.threads.get({ threadId: input.threadId })).environmentId);
      if (environmentId === null) throw new Error("No workspace for this file.");
      const env = await bb.sdk.environments.get({ environmentId });
      if (env.path === null) throw new Error("The workspace has no path on disk.");
      file = join(env.path, input.path);
    }
    // shortcut: only files on the machine that runs the bb server; a remote host's file fails here.
    if (!isAbsolute(file) || !(await stat(file).then((s) => s.isFile(), () => false))) {
      throw new Error(`Not a file on this machine: ${file}`);
    }
    return file;
  }

  // ---- Status lines: a hidden Haiku thread writes 1-2 lines per thread, cached by last event seq.
  type StatusLine = { seq: string; text: string; at: number };
  const getLines = async () => (await bb.storage.kv.get<Record<string, StatusLine>>("statusLines")) ?? {};
  let statusQueue: Promise<void> = Promise.resolve();
  const queued = new Set<string>();

  /** The reusable hidden summarizer thread (personal workspace, Haiku, low reasoning). */
  async function statusWriter(): Promise<string> {
    const id = await bb.storage.kv.get<string>("statusWriterThreadId");
    if (id) {
      const t = await bb.sdk.threads.get({ threadId: id }).catch(() => null);
      if (t !== null && t.archivedAt === null) return id;
    }
    const personal = (await bb.sdk.projects.list({ includePersonal: true })).find((p) => p.kind === "personal");
    if (personal === undefined) throw new Error("No personal project for the status writer.");
    const t = await bb.sdk.threads.spawn({
      projectId: personal.id,
      environment: { type: "host", workspace: { type: "personal" } },
      providerId: "claude-code",
      model: STATUS_MODEL,
      reasoningLevel: "low",
      visibility: "hidden",
      title: "CoS status writer",
      prompt: "You write short status lines for a kanban board. Never use tools or skills. Reply only: OK",
    });
    await bb.storage.kv.set("statusWriterThreadId", t.id);
    await waitIdle(t.id, null);
    return t.id;
  }

  const latestSeq = async (threadId: string) =>
    (await bb.sdk.threads.events.list({ threadId, order: "desc", limit: "1" }))[0]?.seq?.toString() ?? "0";

  /** Waits until the thread is idle and has new events after `afterSeq` (its turn finished). */
  async function waitIdle(threadId: string, afterSeq: string | null) {
    for (let i = 0; i < 90; i++) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      const t = await bb.sdk.threads.get({ threadId });
      if (BUSY.has(t.status)) continue;
      if (afterSeq === null || Number(await latestSeq(threadId)) > Number(afterSeq)) return;
    }
    throw new Error("Status writer timed out.");
  }

  /** The thread's last two agent messages (oldest first), else its recorded final output. */
  async function lastAgentText(threadId: string): Promise<string> {
    const rows = await bb.sdk.threads.events.list({ threadId, order: "desc", limit: "50", types: ["item/completed"] });
    const texts: string[] = [];
    for (const row of rows) {
      const item = (row.data as { item?: { type?: string; text?: string } } | null)?.item;
      if (item?.type === "agentMessage" && item.text) texts.push(item.text);
      if (texts.length === 2) break;
    }
    if (texts.length) return texts.reverse().join("\n---\n");
    return (await bb.sdk.threads.output({ threadId })).output ?? "";
  }

  /** One prompt to the hidden Haiku writer on a fresh context; returns its reply. Callers run through statusQueue. */
  async function askWriter(text: string): Promise<string> {
    const writer = await statusWriter();
    await bb.sdk.threads.clearContext({ threadId: writer });
    const before = await latestSeq(writer);
    await bb.sdk.threads.send({ threadId: writer, mode: "auto", input: [{ type: "text", mentions: [], text }] });
    await waitIdle(writer, before);
    return (await bb.sdk.threads.output({ threadId: writer })).output ?? "";
  }

  async function writeStatus(threadId: string) {
    const [thread, seq, lines] = await Promise.all([
      bb.sdk.threads.get({ threadId }),
      latestSeq(threadId).then((seq) => `${seq}:v${STATUS_VERSION}`),
      getLines(),
    ]);
    if (lines[threadId]?.seq === seq || BUSY.has(thread.status)) return;
    const output = await lastAgentText(threadId);
    const reply = await askWriter([
            "Write a kanban card status for this agent thread. The reader is a new grad engineer. Do not use tools or skills.",
            "Format, plain text:",
            "Line 1, one short line (max 12 words). If the user must act: \"To do: <verb first>\", for example \"To do: Run 'Sync main branch to stable' in k8s-internal-services\".",
            "  Otherwise one of: \"Working: <what>\" / \"Waiting on <who or what>: <what>\" / \"Done: <result>\" / \"Failed: <why>\".",
            "Then 2 to 4 bullets, each line starting with \"- \": one action or fact each, max 12 words, plain words.",
            "Rules: no thread ids (thr_...), no agenda ids, no markdown except \"- \". Write a PR as \"repo #N (short name)\".",
            "Prefer fewer, shorter bullets; keep every fact the user needs to act.",
            `Thread title: ${thread.title ?? ""}`,
            `bb status: ${thread.status}`,
            "Last agent messages (tail):",
            output.slice(-STATUS_TAIL),
    ].join("\n"));
    // Lead + up to 4 bullets; thread ids are dropped even if the model writes them.
    const text = reply
      .split("\n")
      .map((l) => l.replace(/\s*\(?\bthread:thr_[a-z0-9]+\)?|\bthr_[a-z0-9]+\b/gi, "").trim())
      .filter(Boolean)
      .slice(0, 5)
      .join("\n")
      .slice(0, 600);
    if (text === "") return;
    const all = await getLines();
    all[threadId] = { seq, text, at: Date.now() };
    await bb.storage.kv.set("statusLines", all);
    bb.realtime.publish(COS_CHANGED, { threadId });
    scheduleBrief();
  }

  /** Queues one refresh per thread; jobs run one at a time so the writer has one turn in flight. */
  function queueStatus(threadId: string) {
    if (queued.has(threadId)) return;
    queued.add(threadId);
    statusQueue = statusQueue
      .then(() => writeStatus(threadId))
      .catch((cause: unknown) => bb.log.warn(`status line failed for ${threadId}: ${String(cause)}`))
      .finally(() => queued.delete(threadId));
  }

  /** Clears the stored CoS thread's context; refuses with a readable message while it is busy. */
  async function clearCos(): Promise<string> {
    const cos = await getCos();
    if (cos === null) throw new Error("No chief of staff yet.");
    const thread = await bb.sdk.threads.get({ threadId: cos });
    const busy = "CoS is busy, try again when it is idle.";
    if (BUSY.has(thread.status)) throw new Error(busy);
    try {
      await bb.sdk.threads.clearContext({ threadId: cos });
    } catch (cause) {
      // bb itself refuses a clear unless the thread is idle or failed.
      throw new Error(`${busy} (${cause instanceof Error ? cause.message : String(cause)})`);
    }
    return cos;
  }

  // ---- Worker handoff: the worker writes a resume brief, bb clears its context, the brief is injected
  // into its next provider session (contributeInstructions above), and it continues.
  type Handoff = CosState["handoffs"][string];
  const handoffs = new Map<string, Handoff>(); // live progress per worker, for the card
  const setHandoff = (threadId: string, step: Handoff["step"], text: string) => {
    handoffs.set(threadId, { step, text, at: Date.now() });
    bb.realtime.publish(COS_CHANGED, { threadId });
  };
  const BRIEF_PROMPT = (file: string) =>
    [
      `Write your resume brief to ${file}. Your context will be cleared next, so this brief is all you keep.`,
      "Sections: goal, ticket, open PRs (repo #n + state), branches/worktrees, key files, decisions + why, what you wait on, next steps, known risks.",
      "Max ~6000 chars. Plain markdown. Do not start new work. Reply DONE.",
    ].join("\n");

  /** Waits until a turn that started after `afterSeq` has completed and the thread is idle again. */
  async function waitTurn(threadId: string, afterSeq: string, minutes: number) {
    for (let i = 0; i < minutes * 30; i++) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      const t = await bb.sdk.threads.get({ threadId });
      if (t.status === "error") throw new Error("The thread failed during the turn.");
      if (t.status !== "idle") continue;
      const done = await bb.sdk.threads.events.list({ threadId, afterSeq, types: ["turn/completed"], limit: "1" });
      if (done.length > 0) return;
    }
    throw new Error(`The turn did not finish in ${minutes} min.`);
  }

  /** Background tasks (Claude Code run_in_background etc.) that started and have not completed. */
  async function runningBackgroundTasks(threadId: string): Promise<number> {
    // shortcut: reads the last 100 item events only (one page); a task started before them is missed.
    const rows = await bb.sdk.threads.events.list({
      threadId,
      order: "desc",
      limit: "100",
      types: ["item/started", "item/backgroundTask/completed"],
    });
    const done = new Set<string>();
    let running = 0;
    for (const row of rows) {
      const item = (row.data as { item?: { type?: string; id?: string } } | null)?.item;
      if (item?.type !== "backgroundTask" || !item.id) continue;
      if (row.type === "item/backgroundTask/completed") done.add(item.id);
      else if (!done.has(item.id)) running++; // newest first: a completion is seen before its start
    }
    return running;
  }

  /** Checks the guards and starts the handoff in the background; throws the refusal reason. */
  async function startHandoff(threadId: string): Promise<void> {
    const cos = await getCos();
    if (threadId === cos) throw new Error("The chief of staff has its own clear: use Clear CoS context.");
    const thread = await requireThread(threadId);
    if (thread.archivedAt !== null) throw new Error("The thread is archived.");
    if (handoffs.get(threadId)?.step === "running") throw new Error("A handoff is already running.");
    if (thread.status !== "idle" && thread.status !== "error") throw new Error(`Refused: the thread is ${thread.status}. Run the handoff when it is idle.`);
    const queue = await bb.sdk.threads.queuedMessages.list({ threadId });
    if (queue.length > 0) throw new Error(`Refused: ${queue.length} queued message(s). Send or delete them first.`);
    // A clear stops the provider's background tasks (they end "interrupted"), so wait for them.
    const tasks = await runningBackgroundTasks(threadId);
    if (tasks > 0) throw new Error(`Refused: ${tasks} background task(s) still running. Run the handoff when they finish.`);
    setHandoff(threadId, "running", "Writing brief…");
    void runHandoff(threadId).then(
      (reply) => setHandoff(threadId, "done", `Resumed: ${reply}`),
      (cause: unknown) => setHandoff(threadId, "failed", `Handoff stopped: ${cause instanceof Error ? cause.message : String(cause)}`),
    );
  }

  async function runHandoff(threadId: string): Promise<string> {
    const { storageRootPath } = await bb.sdk.threads.storageLocation({ threadId });
    const file = join(storageRootPath, "handoff.md");
    await rm(file, { force: true }); // a stale brief must not pass for a new one
    let before = await latestSeq(threadId);
    await bb.sdk.threads.send({ threadId, mode: "auto", input: [{ type: "text", mentions: [], text: BRIEF_PROMPT(file) }] });
    await waitTurn(threadId, before, 15);
    const text = (await readFile(file, "utf8").catch(() => "")).trim();
    if (text === "") throw new Error(`no brief at ${file}. The context was kept.`);
    const brief = { text: text.slice(0, 8000), at: Date.now() };
    workerBriefs.set(threadId, brief);
    await serial(async () => {
      const all = (await bb.storage.kv.get<Record<string, WorkerBrief>>("workerBriefs")) ?? {};
      all[threadId] = brief;
      await bb.storage.kv.set("workerBriefs", all);
    });
    setHandoff(threadId, "running", "Clearing…");
    await bb.sdk.threads.clearContext({ threadId });
    contexts.delete(threadId);
    setHandoff(threadId, "running", "Resuming…");
    before = await latestSeq(threadId);
    const resume = `Your context was cleared. Read your resume brief (in your instructions, and at ${file}) and continue; reply with a 2-line status.`;
    await bb.sdk.threads.send({ threadId, mode: "auto", input: [{ type: "text", mentions: [], text: resume }] });
    await waitTurn(threadId, before, 15);
    void refreshContext(threadId);
    return ((await bb.sdk.threads.output({ threadId })).output ?? "").trim().split("\n").slice(0, 2).join(" / ").slice(0, 300);
  }

  bb.rpc.register(rpcContract, {
    state_get: () => readState(),
    cos_clear: async () => ({ threadId: await clearCos() }),
    worker_handoff: async ({ threadId }) => {
      await startHandoff(threadId);
      return { ok: true as const };
    },
    archived_prs: ({ refresh }) => archivedPrs(refresh === true),
    tell_cos: async ({ threadId, text }) => {
      const cos = await getCos();
      if (cos === null) throw new Error("No chief of staff to send this to.");
      const thread = await requireThread(threadId);
      const sent = await bb.sdk.threads.send({
        threadId: cos,
        mode: "auto",
        input: [
          {
            type: "text",
            mentions: [],
            text: `[re thread:${threadId} ${thread.title ?? ""}] (from the user, via the board's Tell box)\n${text}`,
          },
        ],
      });
      return { cosThreadId: cos, delivery: sent.delivery };
    },
    status_line: async ({ threadId }) => {
      const line = (await getLines())[threadId];
      queueStatus(threadId); // cheap no-op inside the job when the seq is unchanged or the thread is busy
      return line ? { text: line.text, at: line.at } : null;
    },
    thread_prs: ({ threadId, refresh }) => {
      // Forced refreshes are rare (a user click), so log each one: it shows one fetch per thread per click.
      if (refresh === true) bb.log.info(`pr refresh ${threadId}`);
      return threadPrs(threadId, refresh === true);
    },
    resolve_file: async (input) => ({ path: await resolveFile(input) }),
    // One spawn at a time, so two open pages cannot create two chiefs of staff.
    cos_create: async () => {
      creating ??= ensureCos().finally(() => {
        creating = null;
      });
      return { threadId: await creating };
    },
    // The user's answers go to the CoS, which relays them, logs them and resolves the card.
    answers_submit: async ({ threadId, interactionId, answers }) => {
      const cos = await getCos();
      if (cos === null) throw new Error("No chief of staff to send the answers to.");
      await requireThread(threadId);
      const lines = answers.map(
        (x, i) => `${i + 1}. ${x.q} → ${x.a}${x.questionId ? ` (questionId ${x.questionId})` : ""}`,
      );
      const relay =
        interactionId === null
          ? `Relay them with: bb thread tell ${threadId} '<answers>'`
          : `The thread waits on interaction ${interactionId}. Relay them with: bb thread interactions answer ${interactionId} ${threadId} --choice <questionId>=<value> (or --text).`;
      await bb.sdk.threads.send({
        threadId: cos,
        mode: "auto",
        input: [
          {
            type: "text",
            mentions: [],
            text: `[answers from the user for thread:${threadId}]\n${lines.join("\n")}\n\n${relay}\nThen log them as a cos-decision memory with basis user (see the chief-of-staff skill), and run: bb chief-of-staff resolve ${threadId}`,
          },
        ],
      });
      await patchThread(threadId, (info) => {
        info.answersSentAt = Date.now();
      });
      return { ok: true as const };
    },
    escalation_clear: async ({ threadId }) => {
      await patchThread(threadId, (info) => {
        delete info.escalation;
      });
      return { ok: true as const };
    },
  });

  // ---- Thread PRs. A thread owns a PR only when it, or a descendant (archived too), made it: ran
  // `gh pr create` (the URL is in the output), `gh pr edit|ready` on it, or `git push` of its head branch.
  // A PR that a thread only mentions is not its PR. An open agenda item with --thread is a hand-over.
  const urlScan = new Map<string, Scan>();
  const prState = new Map<string, { pr: ThreadPr | null; at: number }>(); // null = gh could not read it
  const prHead = new Map<string, string>(); // url -> head branch, from the same gh call
  const prInflight = new Map<string, Promise<ThreadPr | null>>();
  const lastPrs = new Map<string, ThreadPr[]>(); // last open PRs per board thread, for the resume brief
  const PR_TTL = 10 * 60_000;

  const prUrls = (text: string) =>
    [...text.matchAll(PR_REF)].map((m) =>
      m[1] ? `https://github.com/${m[1]}/${m[2]}/pull/${m[3]}` : `https://github.com/${m[4]}/${m[5]}/pull/${m[6]}`,
    );

  /** Per thread: mentioned PR URLs, and acts ("<pr url>" or "branch:<name>") with their latest time. */
  type Scan = { afterSeq?: string; urls: Set<string>; acts: Map<string, number> };
  async function scanThread(threadId: string): Promise<Scan> {
    const entry = urlScan.get(threadId) ?? { urls: new Set<string>(), acts: new Map<string, number>() };
    urlScan.set(threadId, entry);
    const page = 100; // the host caps a page at 100 events
    for (;;) {
      const rows = await bb.sdk.threads.events.list({ threadId, afterSeq: entry.afterSeq, limit: String(page), order: "asc" });
      for (const row of rows) {
        for (const url of prUrls(JSON.stringify(row.data))) entry.urls.add(url);
        const item = row.type === "item/completed" ? (row.data as { item?: Record<string, unknown> }).item : undefined;
        if (item?.type !== "commandExecution" || item.status !== "completed") continue;
        for (const act of commandActs(String(item.command ?? ""), String(item.aggregatedOutput ?? ""))) {
          entry.acts.set(act, Math.max(row.createdAt, entry.acts.get(act) ?? 0));
        }
      }
      if (rows.length > 0) entry.afterSeq = String(rows[rows.length - 1]!.seq);
      if (rows.length < page) break;
    }
    return entry;
  }

  /** The PR URLs a thread's tree made, with the time of the latest act on each. */
  async function madeUrls(threadId: string): Promise<Map<string, number>> {
    const tree = await bb.sdk.threads.experimental_listDescendants({
      threadIds: [threadId],
      includeArchived: true,
      includeHidden: true,
    });
    const ids = [threadId, ...(tree.threads[0]?.descendantIds ?? [])];
    const urls = new Set<string>();
    const acts = new Map<string, number>();
    for (const scan of await Promise.all(ids.map((id) => scanThread(id)))) {
      for (const url of scan.urls) urls.add(url);
      for (const [act, at] of scan.acts) acts.set(act, Math.max(at, acts.get(act) ?? 0));
    }
    const made = new Map([...acts].filter(([act]) => act.startsWith("https://")));
    // A pushed branch maps to a PR through gh's head branch; only PRs the tree mentions are looked up.
    if ([...acts.keys()].some((act) => act.startsWith("branch:"))) {
      await Promise.all(
        [...urls].filter((url) => !made.has(url)).map(async (url) => {
          await lookupPr(url, false);
          const at = acts.get(`branch:${prHead.get(url)}`);
          if (at !== undefined) made.set(url, at);
        }),
      );
    }
    return made;
  }

  /**
   * One owner per PR among the CoS's children (active and archived): an open agenda item with --thread
   * that names the PR wins (the CoS records hand-overs that way); else the thread that acted on it last.
   * Cached for 30 s; a refresh rebuilds it.
   */
  type Owners = { at: number; owners: Map<string, string>; made: Map<string, Map<string, number>> };
  let ownersCache: Owners | null = null;
  let ownersBuild: Promise<Owners> | null = null;
  function prOwners(refresh: boolean): Promise<Owners> {
    // A refresh click fires one call per worker: they share one rebuild (and reuse one under 2 s old).
    const maxAge = refresh ? 2_000 : 30_000;
    if (ownersCache && Date.now() - ownersCache.at < maxAge) return Promise.resolve(ownersCache);
    ownersBuild ??= buildOwners().finally(() => {
      ownersBuild = null;
    });
    return ownersBuild;
  }
  async function buildOwners(): Promise<Owners> {
    const cos = await getCos();
    const kids =
      cos === null
        ? []
        : [
            ...(await bb.sdk.threads.list({ parentThreadId: cos, limit: 100 })),
            ...(await bb.sdk.threads.list({ parentThreadId: cos, archived: true, limit: 100 })),
          ];
    const made = new Map<string, Map<string, number>>();
    await Promise.all(kids.map(async (t) => made.set(t.id, await madeUrls(t.id))));
    const owners = new Map<string, string>();
    for (const [threadId, urls] of made) {
      for (const [url, at] of urls) {
        const current = owners.get(url);
        if (current === undefined || at > (made.get(current)?.get(url) ?? 0)) owners.set(url, threadId);
      }
    }
    const agenda = await getAgenda();
    for (const item of agenda.items) {
      if (item.doneAt !== undefined || !item.threadId) continue;
      for (const url of prUrls(`${item.text} ${item.context ?? ""} ${item.recommend ?? ""}`)) owners.set(url, item.threadId);
    }
    ownersCache = { at: Date.now(), owners, made };
    return ownersCache;
  }

  /** PR URLs a thread owns; a thread that is not a CoS child keeps every PR it made. */
  async function ownedUrls(threadId: string, refresh: boolean): Promise<string[]> {
    const { owners, made } = await prOwners(refresh);
    const own = [...owners].filter(([, owner]) => owner === threadId).map(([url]) => url);
    return made.has(threadId) ? own : [...(await madeUrls(threadId)).keys()];
  }

  /** gh state per URL, cached 10 min (merged/closed and unreadable stay cached); `refresh` re-asks for the rest. */
  async function lookupPr(url: string, refresh: boolean): Promise<ThreadPr | null> {
    const cached = prState.get(url);
    const final = cached && (cached.pr === null || cached.pr.state === "merged" || cached.pr.state === "closed");
    if (cached && (final || (!refresh && Date.now() - cached.at < PR_TTL))) return cached.pr;
    const running = prInflight.get(url);
    if (running) return running;
    const job = ghPr(url)
      .then((pr) => pr, () => null)
      .then((pr) => {
        prState.set(url, { pr, at: Date.now() });
        return pr;
      })
      .finally(() => prInflight.delete(url));
    prInflight.set(url, job);
    return job;
  }

  /** The open and draft PRs a set of URLs points at. */
  async function openPrs(urls: Iterable<string>, refresh: boolean): Promise<ThreadPr[]> {
    // shortcut: at most MAX_PRS lookups per call; raise it if one thread really owns more.
    const prs = await Promise.all([...urls].slice(0, MAX_PRS).map((url) => lookupPr(url, refresh)));
    return prs.filter((p): p is ThreadPr => p !== null && (p.state === "open" || p.state === "draft"));
  }

  async function threadPrs(threadId: string, refresh = false): Promise<ThreadPr[]> {
    await requireThread(threadId);
    const prs = await openPrs(await ownedUrls(threadId, refresh), refresh);
    lastPrs.set(threadId, prs);
    return prs;
  }

  /** Open PRs of the CoS's archived workers, so they do not vanish when a worker is archived. */
  async function archivedPrs(refresh: boolean) {
    const cos = await getCos();
    if (cos === null) return [];
    const archived = await bb.sdk.threads.list({ parentThreadId: cos, archived: true, limit: 100 });
    const groups = await Promise.all(
      archived.map(async (t) => ({ threadId: t.id, title: t.title ?? t.id, prs: await openPrs(await ownedUrls(t.id, false), refresh) })),
    );
    return groups.filter((g) => g.prs.length > 0);
  }

  async function ghPr(url: string): Promise<ThreadPr> {
    const { stdout } = await run(
      "gh",
      ["pr", "view", url, "--json", "number,title,state,isDraft,url,reviewDecision,statusCheckRollup,headRefName"],
      { timeout: 20_000 },
    );
    const check = z.object({ conclusion: z.string().nullish(), status: z.string().nullish(), state: z.string().nullish() });
    const pr = z
      .object({
        number: z.number(),
        title: z.string(),
        state: z.string(),
        isDraft: z.boolean(),
        url: z.string(),
        reviewDecision: z.string().nullish(),
        statusCheckRollup: z.array(check).nullish(),
        headRefName: z.string(),
      })
      .parse(JSON.parse(stdout));
    prHead.set(url, pr.headRefName);
    const state = pr.state === "MERGED" ? "merged" : pr.state === "CLOSED" ? "closed" : pr.isDraft ? "draft" : "open";
    const results = (pr.statusCheckRollup ?? []).map((c) => (c.conclusion || c.state || c.status || "").toUpperCase());
    const checks = results.length === 0
      ? "none"
      : results.some((r) => ["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"].includes(r))
        ? "failing"
        : results.every((r) => ["SUCCESS", "NEUTRAL", "SKIPPED"].includes(r))
          ? "passing"
          : "pending";
    const review = pr.reviewDecision ? pr.reviewDecision.toLowerCase() : null;
    return { number: pr.number, title: pr.title, url: pr.url, repo: url.split("/").slice(3, 5).join("/"), state, checks, review };
  }

  const usage = [
    "Usage:",
    "  bb chief-of-staff status [--json]              Show the CoS thread and the memory commands",
    "  bb chief-of-staff claim                        Make the current thread the chief of staff",
    "  bb chief-of-staff ask --brief '<json>'         (worker) Ask the CoS instead of the user",
    "  bb chief-of-staff ask <question>               (worker) Same, without a brief",
    "  bb chief-of-staff answered <thread-id> <what>  (CoS) Record a proxy answer",
    "  bb chief-of-staff note <thread-id> <summary>   (CoS) Set the card's one-line summary",
    "  bb chief-of-staff escalate <thread-id> <why> [--brief '<json>']  (CoS) Put the card in 'Needs you'",
    "  bb chief-of-staff resolve <thread-id>          (CoS) Clear an escalation and its brief",
    "  bb chief-of-staff resume                       (CoS) Print the resume brief (board, agenda, look-ups)",
    "  bb chief-of-staff clear                        Clear the CoS thread's context (no id needed; it must be idle)",
    "  bb chief-of-staff handoff <thread-id> [--status]  (CoS) Worker writes a brief, context is cleared, it continues",
    "  bb chief-of-staff agenda                       (CoS) List open agenda items",
    "  bb chief-of-staff agenda add <text> [--thread <id>] [--kind followup|question|proposal] [--context <1-2 lines>] [--recommend <text>]",
    "  bb chief-of-staff agenda done <item-id>",
    "",
    'Brief JSON: {"happened":"<=300 chars","now":"<=300 chars","questions":[{"q":"<=200 chars","options":["A","B"],"recommend":"B"}]}',
    "  1-5 questions, up to 5 options each (options may be empty for a free-text answer).",
  ].join("\n");

  /** Takes `--brief <json>` out of args and validates it; throws a readable error. */
  function takeBrief(args: string[]): { brief: Brief | undefined; rest: string[] } {
    const i = args.indexOf("--brief");
    if (i === -1) return { brief: undefined, rest: args };
    const raw = args[i + 1];
    if (raw === undefined) throw new Error("--brief needs a JSON value.");
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      throw new Error("--brief is not valid JSON.");
    }
    const parsed = briefSchema.safeParse(value);
    if (!parsed.success) throw new Error(`Invalid --brief (keep it short):\n${z.prettifyError(parsed.error)}`);
    return { brief: parsed.data, rest: [...args.slice(0, i), ...args.slice(i + 2)] };
  }

  const briefText = (b: Brief) =>
    [
      `What happened: ${b.happened}`,
      `Now: ${b.now}`,
      ...b.questions.map(
        (q, i) =>
          `${i + 1}. ${q.q}${q.options.length ? ` [${q.options.map((o) => (o === q.recommend ? `${o} (recommended)` : o)).join(" | ")}]` : ""}`,
      ),
    ].join("\n");

  const fail = (stderr: string) => ({ exitCode: 1, stderr });
  const ok = (stdout: string) => ({ exitCode: 0, stdout });
  const clip = (text: string) => text.trim().slice(0, MAX_TEXT);

  /** Validates an agent-supplied thread id against bb before we store it. */
  async function requireThread(threadId: string | undefined) {
    if (threadId === undefined || threadId === "") throw new Error("Missing <thread-id>.");
    try {
      return await bb.sdk.threads.get({ threadId });
    } catch {
      throw new Error(`No thread with id ${threadId}.`);
    }
  }

  bb.cli.register({
    name: "chief-of-staff",
    summary: "Chief of staff: the thread that answers and steers your other threads",
    commands: [
      { name: "status", summary: "Show the CoS thread", usage: "bb chief-of-staff status [--json]" },
      { name: "claim", summary: "Make this thread the CoS", usage: "bb chief-of-staff claim" },
      {
        name: "ask",
        summary: "Ask the CoS a question",
        usage: "bb chief-of-staff ask --brief '<json>' | bb chief-of-staff ask <question>",
      },
      {
        name: "answered",
        summary: "Record a proxy answer",
        usage: "bb chief-of-staff answered <thread-id> <what>",
      },
      { name: "note", summary: "Set a card summary", usage: "bb chief-of-staff note <thread-id> <summary>" },
      {
        name: "escalate",
        summary: "Flag a thread for the user",
        usage: "bb chief-of-staff escalate <thread-id> <why> [--brief '<json>']",
      },
      { name: "resolve", summary: "Clear an escalation", usage: "bb chief-of-staff resolve <thread-id>" },
      { name: "resume", summary: "Print the resume brief", usage: "bb chief-of-staff resume" },
      { name: "clear", summary: "Clear the CoS thread's context", usage: "bb chief-of-staff clear" },
      {
        name: "agenda",
        summary: "List, add or finish agenda items",
        usage:
          "bb chief-of-staff agenda [add <text> [--thread <id>] [--kind followup|question|proposal] [--context <text>] [--recommend <text>] | done <item-id>]",
      },
    ],
    async run(argv, ctx) {
      const json = argv.includes("--json");
      const [command, ...args] = argv.filter((arg) => arg !== "--json");
      try {
        switch (command) {
          case undefined:
          case "help":
          case "--help":
            return ok(usage);
          case "status": {
            const state = await readState();
            if (json) return ok(JSON.stringify({ cosThreadId: state.cosThreadId }));
            return ok(
              state.cosThreadId === null
                ? `No chief of staff yet. Run "bb chief-of-staff claim" inside the thread that should be it.\n${MEMORY_HELP}`
                : `Chief of staff: ${state.cosThreadId}\n${MEMORY_HELP}`,
            );
          }
          case "claim": {
            if (ctx.threadId === undefined) return fail("Run claim from inside a bb thread.");
            await bb.storage.kv.set("cosThreadId", ctx.threadId);
            bb.realtime.publish(COS_CHANGED, {});
            scheduleBrief();
            return ok(
              `This thread (${ctx.threadId}) is now the chief of staff.\n${MEMORY_HELP}`,
            );
          }
          case "ask": {
            const { brief, rest } = takeBrief(args);
            const question = brief ? briefText(brief) : clip(rest.join(" "));
            if (question === "") break;
            const cos = await getCos();
            if (cos === null) return fail("No chief of staff. Ask the user directly.");
            if (ctx.threadId === undefined) return fail("Run ask from inside a bb thread.");
            if (ctx.threadId === cos) return fail("You are the chief of staff; ask the user.");
            const caller = await bb.sdk.threads.get({ threadId: ctx.threadId });
            if (caller.originPluginId === "factory") return fail("Factory threads do not ask the chief of staff. Raise a card: bb factory needs <id> ...");
            // Adopt only root threads: re-parenting a subagent would cut off its real parent.
            if (caller.parentThreadId === null) {
              await bb.sdk.threads.update({
                threadId: ctx.threadId,
                parentThreadId: cos,
                parentNotifications: "stuck",
              });
            }
            await bb.sdk.threads.send({
              threadId: cos,
              mode: "auto",
              input: [
                {
                  type: "text",
                  mentions: [],
                  text: `[question from thread:${ctx.threadId}]\n${question}\n\nAnswer with: bb thread tell ${ctx.threadId} '<answer>'`,
                },
              ],
            });
            const from = ctx.threadId;
            if (brief) {
              await patchThread(from, (info) => {
                info.brief = { ...brief, from: "worker", at: Date.now() };
                delete info.answersSentAt;
              });
            } else bb.realtime.publish(COS_CHANGED, { threadId: from });
            return ok(
              "Sent to the chief of staff. End your turn now; the answer arrives as a new message.",
            );
          }
          case "answered": {
            const [threadId, ...rest] = args;
            await requireThread(threadId);
            await patchThread(threadId!, (info) => {
              info.answered += 1;
              const what = clip(rest.join(" "));
              if (what !== "") info.lastAnswer = what;
            });
            return ok(`Recorded a proxy answer for ${threadId}.`);
          }
          case "note": {
            const [threadId, ...rest] = args;
            await requireThread(threadId);
            const summary = clip(rest.join(" "));
            await patchThread(threadId!, (info) => {
              if (summary === "") delete info.summary;
              else info.summary = summary;
              info.summaryAt = Date.now();
            });
            return ok(`Updated the summary for ${threadId}.`);
          }
          case "escalate": {
            const { brief, rest: positional } = takeBrief(args);
            const [threadId, ...rest] = positional;
            await requireThread(threadId);
            const reason = clip(rest.join(" "));
            if (reason === "") return fail("Give a reason: bb chief-of-staff escalate <thread-id> <why>");
            await patchThread(threadId!, (info) => {
              info.escalation = { reason, at: Date.now() };
              if (brief) info.brief = { ...brief, from: "cos", at: Date.now() };
              delete info.answersSentAt;
            });
            return ok(`Escalated ${threadId} to the user.`);
          }
          case "clear": {
            const cos = await clearCos();
            return ok(`Cleared the context of the chief of staff (${cos}). Its next message starts a fresh session with the resume brief.`);
          }
          case "handoff": {
            const [threadId] = args;
            if (!threadId) return fail("Give the thread id: bb chief-of-staff handoff <thread-id>");
            if (!args.includes("--status")) await startHandoff(threadId);
            const h = handoffs.get(threadId);
            if (!h) return ok(`No handoff for ${threadId} since the plugin started.`);
            const ctx = contexts.get(threadId);
            const pct = ctx ? ` Context: ${Math.round((100 * ctx.used) / ctx.window)}%.` : "";
            return ok(`${h.step} (${localTime(h.at)}): ${h.text}${pct}${h.step === "running" ? `\nCheck again: bb chief-of-staff handoff ${threadId} --status` : ""}`);
          }
          case "resume":
            return ok((await rebuildBrief()) || "No chief of staff yet.");
          case "agenda": {
            const [sub, ...rest] = args;
            if (sub === undefined || sub === "list") {
              const open = (await getAgenda()).items.filter((item) => item.doneAt === undefined);
              if (json) return ok(JSON.stringify(open));
              return ok(
                open.length === 0
                  ? "No open agenda items."
                  : open.map((i) => `${itemLine(i)}, since ${localTime(i.at)}`).join("\n"),
              );
            }
            if (sub === "add") {
              const flag = (name: string) => {
                const i = rest.indexOf(name);
                if (i === -1) return undefined;
                const value = rest[i + 1];
                rest.splice(i, 2);
                if (value === undefined) throw new Error(`${name} needs a value.`);
                return value;
              };
              const threadId = flag("--thread");
              const context = flag("--context")?.trim().slice(0, 300) || undefined;
              const recommend = flag("--recommend")?.trim().slice(0, 200) || undefined;
              const kind = flag("--kind") ?? "followup";
              if (!(AGENDA_KINDS as readonly string[]).includes(kind)) throw new Error(`--kind must be one of: ${AGENDA_KINDS.join(", ")}`);
              const text = clip(rest.join(" "));
              if (text === "") return fail("Give the item text: bb chief-of-staff agenda add <text>");
              if (threadId !== undefined) await requireThread(threadId);
              const item = await patchAgenda((agenda) => {
                const added: AgendaItem = {
                  id: `a${agenda.nextId++}`,
                  text,
                  kind: kind as AgendaKind,
                  threadId,
                  context,
                  recommend,
                  at: Date.now(),
                };
                agenda.items.push(added);
                return added;
              });
              return ok(`Added ${itemLine(item)}`);
            }
            if (sub === "done") {
              const [id] = rest;
              if (!id) return fail("Give the item id: bb chief-of-staff agenda done <item-id>");
              const found = await patchAgenda((agenda) => {
                const item = agenda.items.find((i) => i.id === id && i.doneAt === undefined);
                if (item) item.doneAt = Date.now();
                return item !== undefined;
              });
              return found ? ok(`Done [${id}].`) : fail(`No open agenda item ${id}. Run "bb chief-of-staff agenda".`);
            }
            break;
          }
          case "resolve": {
            const [threadId] = args;
            await requireThread(threadId);
            await patchThread(threadId!, (info) => {
              delete info.escalation;
              delete info.brief;
              delete info.answersSentAt;
            });
            return ok(`Cleared the escalation on ${threadId}.`);
          }
        }
      } catch (cause) {
        return fail(cause instanceof Error ? cause.message : String(cause));
      }
      return fail(usage);
    },
  });
}
