// bb-plugin-chief-of-staff — frontend.
//
// One page: the chief-of-staff chat on the left, a board of its child
// threads on the right (Needs you / Running / Idle & done). Thread data comes
// live from bb's own sidebar store; CoS notes come from server.ts over RPC.
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { CSSProperties, DragEvent, FormEvent, MouseEvent, PointerEvent as ReactPointerEvent, ReactNode } from "react";
import {
  definePluginApp,
  experimental_ThreadActionsContextMenu as ThreadActionsContextMenu,
  experimental_ThreadStatusGlyph as ThreadStatusGlyph,
  experimental_useSidebarThreads as useSidebarThreads,
  experimental_usePluginId as usePluginId,
  experimental_useThreadActions as useThreadActions,
  ThreadChat,
  useBbNavigate,
  useRealtime,
  useRpc,
  useSdk,
  type PluginFileOpenerProps,
} from "@get-bb/plugin-sdk/app";
import type { Brief, CosState, rpcContract, ThreadInfo, ThreadPr } from "./server";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

type Thread = ReturnType<typeof useSidebarThreads>["threads"][number];
type Column = "needs" | "running" | "idle";

const BUSY = new Set(["starting", "active", "stopping", "provisioning", "waiting-for-host"]);
const isBusy = (t: Thread) => BUSY.has(t.status) || BUSY.has(t.runtimeStatus);
const isFailed = (t: Thread) => t.status === "error" || t.indicator === "unread-error";

/**
 * needReason: the server's shared "needs the user" rule (escalation, "Waiting on user" status line, or an
 * open question/followup agenda item); bb's live pending prompt is added here.
 * activeKids: busy descendants (children, grandchildren, …); a worker with one counts as running.
 * Only a pending prompt, an escalation or an open question beats running; a followup or a "waiting on
 * user" line waits until the thread and its descendants are idle (a Running card shows it as "Next for you").
 */
function columnOf(t: Thread, state: CosState | null, activeKids = 0): Column {
  const hard = !!state?.threads[t.id]?.escalation || !!state?.questions[t.id]?.length;
  if (t.hasPendingInteraction || hard) return "needs";
  if (isBusy(t) || activeKids > 0) return "running";
  return state?.needs[t.id] !== undefined ? "needs" : "idle";
}


/** CoS state from the server, refetched on every server write. */
function useCosState() {
  const rpc = useRpc<typeof rpcContract>();
  const [state, setState] = useState<CosState | null>(null);
  const refetch = useCallback(() => {
    rpc.call("state_get").then(setState, () => setState(null));
  }, [rpc]);
  useEffect(refetch, [refetch]);
  useRealtime("cos-changed", refetch);
  return { rpc, state };
}

/** The CoS thread's live, visible children, plus every other root thread (for Adopt). */
function useBoard() {
  const { rpc, state } = useCosState();
  const live = useSidebarThreads();
  const cos = state?.cosThreadId ?? null;
  const { children, adoptable } = useMemo(() => {
    const visible = live.threads.filter((t) => !t.isHidden && !t.isArchived);
    return {
      children: visible.filter((t) => cos !== null && t.parentThreadId === cos),
      adoptable: visible
        .filter((t) => t.parentThreadId === null && t.id !== cos)
        .sort((a, b) => b.updatedAt - a.updatedAt),
    };
  }, [live.threads, cos]);
  // Busy descendants per board child, from bb's live list (it includes hidden helper threads too).
  const activeKids = useMemo(() => {
    const kids = new Map<string, Thread[]>();
    for (const t of live.threads) {
      if (t.parentThreadId === null || t.isArchived) continue;
      kids.set(t.parentThreadId, [...(kids.get(t.parentThreadId) ?? []), t]);
    }
    const count = (id: string, seen: Set<string>): number => {
      let n = 0;
      for (const k of kids.get(id) ?? []) {
        if (seen.has(k.id)) continue;
        seen.add(k.id);
        n += (isBusy(k) ? 1 : 0) + count(k.id, seen);
      }
      return n;
    };
    return new Map(children.map((t) => [t.id, count(t.id, new Set([t.id]))]));
  }, [live.threads, children]);
  const cosAlive = cos !== null && live.threads.some((t) => t.id === cos && !t.isArchived);
  return { rpc, state, cos: cosAlive ? cos : null, children, adoptable, live, activeKids };
}

function ago(ms: number) {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return "now";
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86400) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86400)}d`;
}

const lastLine = (text: string | null) =>
  text?.split("\n").map((l) => l.trim()).filter(Boolean).at(-1)?.slice(0, 320) ?? null;

// Board colors: a theme may set --cos-needs/-running/-idle/-ok/-bad/-pr (the
// plugin's Moonlight theme does); otherwise bb's semantic tokens are used.
// Glow only in dark mode, where it stays readable.
const BOARD_CSS = `
.cos-board {
  --cos-c-needs: var(--cos-needs, var(--attention, var(--warning)));
  --cos-c-running: var(--cos-running, var(--primary));
  --cos-c-idle: var(--cos-idle, var(--pr-merged, var(--muted-foreground)));
  --cos-c-ok: var(--cos-ok, var(--success));
  --cos-c-bad: var(--cos-bad, var(--destructive-text));
  --cos-c-pr: var(--cos-pr, var(--pr-merged, var(--primary)));
}
.cos-board .cos-tag { border: 1px solid currentColor; border-radius: 4px; padding: 0 5px; }
.dark .cos-board .cos-glow { text-shadow: 0 0 8px color-mix(in srgb, currentColor 75%, transparent); }
.dark .cos-board .cos-tag { text-shadow: 0 0 6px currentColor; box-shadow: 0 0 6px color-mix(in srgb, currentColor 35%, transparent); }
.cos-board .cos-opt { border: 1px solid var(--border); border-radius: 999px; padding: 2px 10px; }
.cos-board .cos-opt[data-rec="true"] { border-color: color-mix(in srgb, var(--cos-c-ok) 60%, transparent); }
.cos-board .cos-opt[aria-pressed="true"] { border-color: var(--cos-c-running); background: color-mix(in srgb, var(--cos-c-running) 22%, transparent); }
.cos-board .cos-sec { font-size: 10px; font-weight: 800; letter-spacing: .12em; text-transform: uppercase; color: var(--muted-foreground); }
@keyframes cos-pulse {
  0%, 100% { box-shadow: 0 0 0 0 transparent; }
  50% { box-shadow: 0 0 20px 3px color-mix(in srgb, var(--cos-ac) 70%, transparent); }
}
.cos-board .cos-card.cos-pulse { border-color: var(--cos-ac); animation: cos-pulse 1.2s ease-in-out infinite; }
@media (prefers-reduced-motion: reduce) {
  .cos-board .cos-card.cos-pulse { animation: none; box-shadow: 0 0 16px 2px color-mix(in srgb, var(--cos-ac) 60%, transparent); }
}
@keyframes cos-attn {
  0%, 100% { box-shadow: 0 0 0 0 transparent; border-color: var(--border); }
  50% { box-shadow: 0 0 26px 6px color-mix(in srgb, var(--cos-c-pr) 85%, transparent); border-color: var(--cos-c-pr); }
}
.cos-board .cos-attn { animation: cos-attn 1.2s ease-in-out infinite; }
@media (prefers-reduced-motion: reduce) {
  .cos-board .cos-attn { animation: none; box-shadow: 0 0 16px 3px color-mix(in srgb, var(--cos-c-pr) 60%, transparent); }
}
.cos-board .cos-prs:not(:has(.cos-pr-group))::after { content: "No open PRs."; color: var(--muted-foreground); }
.cos-board .cos-scroll::-webkit-scrollbar { width: 8px; }
.cos-board .cos-scroll::-webkit-scrollbar-track { background: color-mix(in srgb, var(--muted) 60%, transparent); border-radius: 4px; }
.cos-board .cos-scroll::-webkit-scrollbar-thumb { background: color-mix(in srgb, var(--muted-foreground) 55%, transparent); border-radius: 4px; }
.dark .cos-board .cos-card { box-shadow: 0 0 14px -4px color-mix(in srgb, var(--cos-ac) 55%, transparent); }
`;

const accent = (tone: Column) => ({ "--cos-ac": `var(--cos-c-${tone})` }) as CSSProperties;

const PR_ICON: Record<ThreadPr["state"], string> = {
  open: "GitPullRequestArrow",
  draft: "GitPullRequestDraft",
  closed: "GitPullRequestClosed",
  merged: "GitMerge",
};

// ---- One PR store for the whole page, keyed by thread: the card chips and the "Open PRs" window read it,
// and a refresh writes it once, so they cannot disagree.
type PrEntry = { prs: ThreadPr[]; at: number | null; minute: number | null; loading: boolean; error: string | null };
const EMPTY_PRS: PrEntry = { prs: [], at: null, minute: null, loading: false, error: null };
const prStore = new Map<string, PrEntry>();
const prListeners = new Set<() => void>();
let prVersion = 0;
const subscribePrs = (listener: () => void) => {
  prListeners.add(listener);
  return () => {
    prListeners.delete(listener);
  };
};
function setPrEntry(threadId: string, patch: Partial<PrEntry>) {
  prStore.set(threadId, { ...(prStore.get(threadId) ?? EMPTY_PRS), ...patch });
  prVersion++;
  for (const listener of prListeners) listener();
}
type PrRpc = { call(method: "thread_prs", input: { threadId: string; refresh?: boolean }): Promise<ThreadPr[]> };

/**
 * Fetches one thread's PRs into the store. A normal load is skipped while one is in flight or when this
 * thread was already loaded for the same minute; `refresh` always fetches and bypasses the server's gh cache.
 */
async function fetchPrs(rpc: PrRpc, threadId: string, refresh: boolean, minute?: number) {
  const current = prStore.get(threadId);
  if (!refresh && (current?.loading || (minute !== undefined && current?.minute === minute))) return;
  setPrEntry(threadId, { loading: true, error: null, ...(minute !== undefined ? { minute } : {}) });
  try {
    const prs = await rpc.call("thread_prs", { threadId, refresh });
    setPrEntry(threadId, { prs, at: Date.now(), loading: false });
  } catch (cause) {
    setPrEntry(threadId, { loading: false, error: cause instanceof Error ? cause.message : String(cause) });
    throw cause;
  }
}

/** A thread's entry in the shared PR store; loads it once per minute of thread activity. */
function useThreadPrs(t: Thread): PrEntry {
  const rpc = useRpc<typeof rpcContract>();
  // shortcut: refetch at most once a minute while the thread changes, so a busy thread does not run `gh` on every event.
  const minute = Math.floor(t.updatedAt / 60_000);
  const entry = useSyncExternalStore(subscribePrs, () => prStore.get(t.id) ?? EMPTY_PRS);
  useEffect(() => {
    fetchPrs(rpc, t.id, false, minute).catch(() => {});
  }, [rpc, t.id, minute]);
  return entry;
}

/** Local "hh:mm". */
const hhmm = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/** The thread's PRs: open and draft ones as chips; hover lists all of them. A click opens the PR. */
function PrList({ t }: { t: Thread }) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const { prs, loading: refreshing, error, at } = useThreadPrs(t);
  const refreshFailed = error !== null;
  if (prs.length === 0) return null;
  const active = prs.filter((p) => p.state === "open" || p.state === "draft");
  const done = prs.filter((p) => p.state === "closed" || p.state === "merged");
  const refresh = (event: MouseEvent) => {
    event.stopPropagation();
    fetchPrs(rpc, t.id, true).catch(() => {});
  };
  const open = (url: string) => (event: MouseEvent) => {
    event.stopPropagation();
    navigate.openUrl(url);
  };
  const row = (p: ThreadPr) => (
    <button
      key={p.url}
      type="button"
      onClick={open(p.url)}
      className="flex w-full items-center gap-1.5 rounded px-1.5 py-1 text-left hover:bg-accent"
    >
      <Icon name={PR_ICON[p.state]} className="size-3 shrink-0" aria-hidden />
      <span className="shrink-0 font-semibold">#{p.number}</span>
      <span className="min-w-0 flex-1 truncate">{p.title}</span>
      <span className="shrink-0 text-muted-foreground">
        {p.repo.split("/")[1]} · {p.state}
      </span>
    </button>
  );
  return (
    <div
      className="group relative flex flex-wrap items-center gap-1.5 self-start"
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
    >
      {active.map((p) => (
        <button
          key={p.url}
          type="button"
          onClick={open(p.url)}
          aria-label={`Open PR #${p.number}: ${p.title}`}
          className="cos-tag inline-flex items-center gap-1 text-[11px]"
          style={{ color: "var(--cos-c-pr)" }}
        >
          <Icon name={PR_ICON[p.state]} className="size-3" aria-hidden />#{p.number}
        </button>
      ))}
      {active.length === 0 ? (
        <span tabIndex={0} className="text-[11px] text-muted-foreground">
          {done.length} closed PR{done.length === 1 ? "" : "s"}
        </span>
      ) : null}
      <div className="absolute left-0 top-full z-50 hidden pt-1 group-focus-within:block group-hover:block">
        <div
          role="tooltip"
          className="w-80 max-w-[70vw] rounded-lg border border-border bg-popover p-1.5 text-[11px] text-popover-foreground shadow-lg"
        >
          <div className="flex items-center justify-end gap-2 px-1.5 pb-1">
            {refreshFailed ? <span className="text-destructive">Refresh failed</span> : null}
            {!refreshFailed && at ? <span className="cos-pr-updated text-muted-foreground">updated {hhmm(at)}</span> : null}
            <button
              type="button"
              onClick={refresh}
              disabled={refreshing}
              aria-busy={refreshing}
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-70"
            >
              <span aria-hidden className={cn("inline-block", refreshing && "animate-spin")}>
                ↻
              </span>
              {refreshing ? "Refreshing…" : "Refresh"}
            </button>
          </div>
          {active.length ? <div className="cos-sec px-1.5 pb-0.5">Open & draft</div> : null}
          {active.map(row)}
          {done.length ? <div className="cos-sec px-1.5 pb-0.5 pt-1.5">Closed & merged</div> : null}
          {done.map(row)}
        </div>
      </div>
    </div>
  );
}

type Pending = {
  id: string;
  kind: "approval" | "question" | "other";
  text: string;
  questions?: { id: string; prompt: string; options: string[] }[];
};

/** The thread's first pending interaction and the last line of its output. */
function useCardDetails(t: Thread) {
  const sdk = useSdk();
  const [pending, setPending] = useState<Pending | null>(null);
  const [last, setLast] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    sdk.threads.output({ threadId: t.id }).then(
      (r) => live && setLast(lastLine(r.output)),
      () => {},
    );
    if (!t.hasPendingInteraction) setPending(null);
    else
      sdk.threads.interactions.list({ threadId: t.id }).then(
        (list) => {
          if (!live) return;
          const first = list.find((i) => i.status === "pending");
          if (first === undefined) return setPending(null);
          const p = first.payload as {
            kind: string;
            reason?: string | null;
            questions?: { id: string; prompt: string; options?: { label: string }[] }[];
          };
          setPending(
            p.kind === "approval"
              ? { id: first.id, kind: "approval", text: p.reason ?? "Approval needed" }
              : p.kind === "user_question"
                ? {
                    id: first.id,
                    kind: "question",
                    text: p.questions?.[0]?.prompt ?? "Question",
                    questions: (p.questions ?? []).map((q) => ({
                      id: q.id,
                      prompt: q.prompt,
                      options: (q.options ?? []).map((o) => o.label),
                    })),
                  }
                : { id: first.id, kind: "other", text: "Waiting for input" },
          );
        },
        () => {},
      );
    return () => {
      live = false;
    };
  }, [sdk, t.id, t.hasPendingInteraction, t.updatedAt]);
  return { pending, last };
}

type ShownBrief = {
  happened?: string;
  now?: string;
  questions: { q: string; options: string[]; recommend?: string; id: string | null }[];
  interactionId: string | null;
};

/** The card's brief: the one an agent wrote, else bb's native question with the last known context. */
function shownBrief(info: ThreadInfo | undefined, pending: Pending | null, context: string | null): ShownBrief | null {
  const interactionId = pending?.kind === "question" ? pending.id : null;
  const b: (Brief & { from: string }) | undefined = info?.brief;
  if (b) return { ...b, questions: b.questions.map((q) => ({ ...q, id: null })), interactionId };
  if (pending?.kind !== "question" || !pending.questions?.length) return null;
  return {
    happened: context ?? undefined,
    questions: pending.questions.map((q) => ({ q: q.prompt, options: q.options, id: q.id })),
    interactionId,
  };
}

/** Short context and numbered questions; answers go to the chief of staff, which relays and logs them. */
function BriefPanel({ threadId, brief, sentAt }: { threadId: string; brief: ShownBrief; sentAt?: number }) {
  const rpc = useRpc<typeof rpcContract>();
  const [answers, setAnswers] = useState<Record<number, string>>({});
  const [error, setError] = useState<string | null>(null);
  const set = (i: number, value: string) => setAnswers((prev) => ({ ...prev, [i]: value }));
  const complete = brief.questions.every((_, i) => (answers[i] ?? "").trim() !== "");
  const send = () => {
    rpc
      .call("answers_submit", {
        threadId,
        interactionId: brief.interactionId,
        answers: brief.questions.map((q, i) => ({ q: q.q, a: (answers[i] ?? "").trim(), questionId: q.id })),
      })
      .then(
        () => setError(null),
        (cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)),
      );
  };
  return (
    <div
      className="flex cursor-default flex-col gap-2 text-xs"
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
    >
      {brief.happened || brief.now ? <div className="cos-sec">Brief</div> : null}
      {brief.happened ? (
        <p className="leading-relaxed">
          <span className="font-semibold" style={{ color: "var(--cos-c-running)" }}>What happened: </span>
          {brief.happened}
        </p>
      ) : null}
      {brief.now ? (
        <p className="leading-relaxed">
          <span className="font-semibold" style={{ color: "var(--cos-c-running)" }}>Now: </span>
          {brief.now}
        </p>
      ) : null}
      <div className="cos-sec mt-1">I need you to answer</div>
      <ol className="flex flex-col gap-2.5">
        {brief.questions.map((q, i) => (
          <li key={i} className="flex flex-col gap-1.5">
            <div className="flex gap-2 leading-relaxed">
              <span className="cos-glow min-w-4 font-extrabold" style={{ color: "var(--cos-c-idle)" }}>
                {i + 1}
              </span>
              <span>{q.q}</span>
            </div>
            <div className="ml-6 flex flex-wrap items-center gap-1.5">
              {q.options.map((o) => (
                <button
                  key={o}
                  type="button"
                  className="cos-opt"
                  aria-pressed={answers[i] === o}
                  data-rec={o === q.recommend}
                  disabled={sentAt !== undefined}
                  onClick={() => set(i, o)}
                >
                  {o}
                  {o === q.recommend ? <span style={{ color: "var(--cos-c-ok)" }}> ★</span> : null}
                </button>
              ))}
              <Input
                aria-label={`Answer to question ${i + 1}`}
                placeholder={q.options.length ? "Other…" : "Your answer"}
                value={q.options.includes(answers[i] ?? "") ? "" : (answers[i] ?? "")}
                onChange={(event) => set(i, event.target.value)}
                disabled={sentAt !== undefined}
                className="h-6 w-36 text-xs"
              />
            </div>
          </li>
        ))}
      </ol>
      {sentAt !== undefined ? (
        <p role="status" style={{ color: "var(--cos-c-ok)" }}>
          Answers sent to the chief of staff. It relays them and closes this card.
        </p>
      ) : (
        <div className="flex items-center gap-2">
          <span className="flex-1 text-[11px] text-muted-foreground">
            {brief.questions.some((q) => q.recommend) ? "★ = recommended" : ""}
          </span>
          <Button size="sm" className="h-7 px-3 text-xs" disabled={!complete} onClick={send}>
            Send answers
          </Button>
        </div>
      )}
      {error ? (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/** The model-written status line; refetched when the thread changes or the server publishes. */
function useStatusLine(t: Thread) {
  const rpc = useRpc<typeof rpcContract>();
  const [line, setLine] = useState<{ text: string; at: number } | null>(null);
  const minute = Math.floor(t.updatedAt / 60_000);
  const refetch = useCallback(() => {
    rpc.call("status_line", { threadId: t.id }).then(setLine, () => {});
  }, [rpc, t.id]);
  useEffect(refetch, [refetch, t.status, minute]);
  useRealtime("cos-changed", (payload: unknown) => {
    if ((payload as { threadId?: string } | null)?.threadId === t.id) refetch();
  });
  return line;
}

// ---- Card text in point form: a short lead line, then short bullets. Thread ids are noise for the reader.
const THREAD_REF = /\s*\(?\bthread:thr_[a-z0-9]+\)?|\bthr_[a-z0-9]+\b/gi;
const clean = (s: string) => s.replace(THREAD_REF, "").replace(/\s{2,}/g, " ").replace(/\(\s*\)/g, "").trim();
/** Moves a leading "[a12]" agenda id out of the text, so it can show as a small tag. */
function splitTag(s: string): { tag: string | null; text: string } {
  const m = s.match(/^\[(a\d+)\]\s*/);
  return m ? { tag: m[1]!, text: clean(s.slice(m[0].length)) } : { tag: null, text: clean(s) };
}
/** Status text → lead line + bullets ("- x" lines, or older "Last: x" lines). */
function toPoints(text: string): { lead: string; bullets: string[] } {
  const lines = text.split("\n").map((l) => clean(l)).filter(Boolean);
  const [first = "", ...rest] = lines;
  return { lead: first.replace(/^[-•*]\s*/, ""), bullets: rest.map((l) => l.replace(/^[-•*]\s*/, "")) };
}
/** Question context → 1-3 short bullets: split on " | ", new lines, or sentences when it is one long line. */
function contextBullets(s: string): string[] {
  let parts = clean(s).split(/\s*\|\s*|\n/).filter(Boolean);
  if (parts.length === 1 && parts[0]!.length > 110) parts = parts[0]!.split(/(?<=[.;])\s+/).filter(Boolean);
  return parts;
}

function Points({ lead, tag, bullets }: { lead: string; tag?: string | null; bullets: string[] }) {
  return (
    <div className="flex flex-col gap-1">
      <p className="font-semibold leading-snug text-foreground">
        {tag ? <span className="mr-1 font-mono text-[10px] font-normal text-muted-foreground">[{tag}]</span> : null}
        {lead}
      </p>
      {bullets.length ? (
        <ul className="ml-4 list-disc space-y-0.5 leading-relaxed text-muted-foreground marker:text-muted-foreground/60">
          {bullets.map((b, i) => (
            <li key={i}>{b}</li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/** Archive callbacks by thread id, so a column drop can run bb's own archive action. */
const archivers = new Map<string, () => Promise<void>>();

function Card({
  t,
  info,
  onOpen,
  onDismiss,
  column,
  activeKids,
  highlighted,
  needReason,
  questions,
  ctx,
  handoff,
}: {
  t: Thread;
  info: ThreadInfo | undefined;
  ctx: CosState["context"][string] | undefined;
  handoff: CosState["handoffs"][string] | undefined;
  column: Column;
  activeKids: number;
  highlighted: boolean;
  needReason: string | undefined;
  questions: CosState["questions"][string] | undefined;
  onOpen: () => void;
  onDismiss: () => void;
}) {
  const sdk = useSdk();
  const { pending, last } = useCardDetails(t);
  const status = useStatusLine(t);
  const [dragging, setDragging] = useState(false);
  const [telling, setTelling] = useState(false);
  const [message, setMessage] = useState("");
  const target = useMemo(
    () => ({
      id: t.id,
      projectId: t.projectId,
      parentThreadId: t.parentThreadId,
      parentNotifications: t.parentNotifications,
      archivedAt: t.archivedAt,
      pinnedAt: t.pinnedAt,
      sectionId: t.sectionId,
      isUnread: t.isUnread,
      status: t.status,
      environment:
        t.environment?.id == null ? null : { id: t.environment.id, path: t.environment.path },
    }),
    [t],
  );
  const archive = useThreadActions(target).find(
    (e) => e.pluginId === "bb--core" && e.key.endsWith("/archive"),
  );
  useEffect(() => {
    archivers.set(
      t.id,
      archive ? () => archive.action.run() : () => sdk.threads.archive({ threadId: t.id }).then(() => {}),
    );
    return () => {
      archivers.delete(t.id);
    };
  }, [archive, sdk, t.id]);

  const rpc = useRpc<typeof rpcContract>();
  const [tellState, setTellState] = useState<{ kind: "sending" | "sent" | "error"; text: string } | null>(null);
  // "Tell…" goes to the chief of staff, labelled with this card's thread; the text stays in the box on error.
  const tell = (event: FormEvent) => {
    event.preventDefault();
    const text = message.trim();
    if (text === "" || tellState?.kind === "sending") return;
    setTellState({ kind: "sending", text: "Sending to Chief of Staff…" });
    rpc.call("tell_cos", { threadId: t.id, text }).then(
      (result) => {
        setMessage("");
        setTelling(false);
        setTellState({
          kind: "sent",
          text: result.delivery === "queued" ? "Queued for Chief of Staff ✓ (it is busy)" : "Sent to Chief of Staff ✓",
        });
        setTimeout(() => setTellState((s) => (s?.kind === "sent" ? null : s)), 6000);
      },
      (cause: unknown) =>
        setTellState({ kind: "error", text: `Not sent: ${cause instanceof Error ? cause.message : String(cause)}` }),
    );
  };
  // Handoff + clear: refusals come back from the RPC; progress and the result come back in state.
  const [handoffError, setHandoffError] = useState<string | null>(null);
  const startHandoff = () => {
    if (!window.confirm(`${t.displayTitle}: write brief, clear context, continue. Thread must be idle.`)) return;
    setHandoffError(null);
    rpc.call("worker_handoff", { threadId: t.id }).catch((cause: unknown) =>
      setHandoffError(cause instanceof Error ? cause.message : String(cause)),
    );
  };
  const ctxPct = ctx && ctx.window > 0 ? Math.round((100 * ctx.used) / ctx.window) : null;
  const approve = () => {
    if (pending === null) return;
    sdk.threads.interactions
      .resolve({
        threadId: t.id,
        interactionId: pending.id,
        resolution: { decision: "allow_once", grantedPermissions: null },
      })
      .catch(console.error);
  };
  const stop = (fn: () => void) => (event: { stopPropagation(): void }) => {
    event.stopPropagation();
    fn();
  };

  const brief = column === "needs" ? shownBrief(info, pending, info?.summary ?? last) : null;
  // Main text: what the thread waits on now, else the model's status line, else the last output line.
  const working = isBusy(t)
    ? "Working…"
    : activeKids > 0
      ? `Active (${activeKids} child${activeKids === 1 ? "" : "ren"} running)`
      : null;
  const cardRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (highlighted) cardRef.current?.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "smooth" });
  }, [highlighted]);
  // Lead line: what the user must do now, else what the thread is doing; then the status bullets.
  const statusPoints = status ? toPoints(status.text) : null;
  const soft = needReason && !info?.escalation && !questions?.length ? needReason : null;
  // A soft reason (followup, "waiting on user") leads only in Needs you; a Running card shows it as "Next for you".
  const waiting = soft && column === "needs" ? splitTag(soft) : null;
  const nextForYou = soft && column === "running" ? soft : null;
  const statusLeadIsAsk = !!statusPoints && /^(to do|waiting on (the )?user)\b/i.test(statusPoints.lead);
  const lead: { text: string; tag: string | null } | null = brief
    ? null
    : pending
      ? { text: clean(pending.text), tag: null }
      : info?.escalation
        ? { text: clean(info.escalation.reason), tag: null }
        : waiting
          ? waiting
          : working
            ? { text: working, tag: null }
            : statusPoints
              ? { text: statusPoints.lead, tag: null }
              : last
                ? { text: clean(last), tag: null }
                : null;
  // The status lead becomes a bullet when something else leads, unless it only repeats the ask.
  const bullets = statusPoints
    ? [
        ...(lead && lead.text !== statusPoints.lead && !(statusLeadIsAsk && (waiting || nextForYou || questions?.length))
          ? [statusPoints.lead]
          : []),
        ...statusPoints.bullets,
      ]
    : [];
  const noteNewer = info?.summaryAt !== undefined && (status === null || info.summaryAt > status.at);
  return (
    <ThreadActionsContextMenu thread={target} dragging={dragging}>
      <div
        ref={cardRef}
        role="button"
        tabIndex={0}
        draggable
        onDragStart={(event: DragEvent) => {
          event.dataTransfer.setData("text/plain", t.id);
          setDragging(true);
        }}
        onDragEnd={() => setDragging(false)}
        onClick={onOpen}
        onKeyDown={(event) => event.key === "Enter" && onOpen()}
        className={cn(
          "cos-card flex shrink-0 cursor-pointer flex-col gap-2 rounded-lg border border-l-[3px] border-border bg-card p-4 text-xs hover:border-ring",
          highlighted && "cos-pulse",
        )}
        style={{ borderLeftColor: "var(--cos-ac)" }}
      >
        <div className="flex items-center gap-1.5">
          <ThreadStatusGlyph indicator={t.indicator} size="compact" />
          <span className="cos-glow min-w-0 flex-1 truncate font-semibold text-sm" style={{ color: "var(--cos-ac)" }}>
            {t.displayTitle}
          </span>
          <span className="text-muted-foreground">{ago(t.updatedAt)}</span>
        </div>
        {questions?.length ? (
          <div className="flex flex-col gap-2" onClick={(event) => event.stopPropagation()}>
            <div className="cos-sec">I need you to answer</div>
            <ol className="flex flex-col gap-2">
              {questions.map((q) => (
                <li key={q.id} className="rounded-md border border-border/70 p-2">
                  <p className="font-semibold leading-snug text-foreground">
                    <span className="mr-1 font-mono text-[10px] font-normal text-muted-foreground">[{q.id}]</span>
                    {clean(q.text)}
                  </p>
                  {q.context ? (
                    <ul className="mt-1 ml-4 list-disc space-y-0.5 leading-relaxed text-muted-foreground">
                      {contextBullets(q.context).map((b, i) => (
                        <li key={i}>{b}</li>
                      ))}
                    </ul>
                  ) : null}
                  {q.recommend ? (
                    <p className="mt-1 leading-relaxed">
                      <span className="font-semibold" style={{ color: "var(--cos-c-ok)" }}>
                        CoS recommends:{" "}
                      </span>
                      {clean(q.recommend)}
                    </p>
                  ) : null}
                </li>
              ))}
            </ol>
          </div>
        ) : null}
        {lead ? <Points lead={lead.text} tag={lead.tag} bullets={bullets} /> : null}
        {nextForYou ? (
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            <span className="font-semibold" style={{ color: "var(--cos-c-needs)" }}>
              Next for you:{" "}
            </span>
            {clean(nextForYou)}
          </p>
        ) : null}
        {info?.summary && !brief ? (
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            <span className="font-semibold" style={{ color: "var(--cos-c-idle)" }}>
              CoS note{info.summaryAt ? ` · ${ago(info.summaryAt)}` : ""}
              {noteNewer ? " · newer" : status ? " · older" : ""}:{" "}
            </span>
            {clean(info.summary)}
          </p>
        ) : null}
        {brief ? <BriefPanel threadId={t.id} brief={brief} sentAt={info?.answersSentAt} /> : null}
        <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
          {info?.escalation ? (
            <span
              className="cos-tag inline-flex items-center gap-1"
              style={{ color: "var(--cos-c-bad)" }}
            >
              <span className="max-w-48 truncate">escalated: {info.escalation.reason}</span>
              <button type="button" aria-label="Dismiss escalation" onClick={stop(onDismiss)}>
                ×
              </button>
            </span>
          ) : null}
          {isFailed(t) ? <span className="cos-tag" style={{ color: "var(--cos-c-bad)" }}>✕ failed</span> : null}
          {ctxPct !== null ? (
            <span
              className="cos-tag"
              title={`Context: ${Math.round(ctx!.used / 1000)}k of ${Math.round(ctx!.window / 1000)}k tokens`}
              style={ctxPct > 40 ? { color: "var(--cos-c-warn)" } : undefined}
            >
              ctx {ctxPct}%
            </span>
          ) : null}
        </div>
        <PrList t={t} />
        <div className="flex gap-1" onClick={(event) => event.stopPropagation()}>
          {pending?.kind === "approval" ? (
            <Button size="sm" variant="secondary" className="h-6 px-2 text-xs" onClick={approve}>
              Approve
            </Button>
          ) : null}
          <Button size="sm" variant="ghost" className="h-6 px-2 text-xs" onClick={() => setTelling((v) => !v)}>
            Tell CoS…
          </Button>
          <Button
            size="sm"
            variant="ghost"
            className="h-6 px-2 text-xs"
            disabled={handoff?.step === "running"}
            onClick={startHandoff}
          >
            Handoff + clear
          </Button>
          {tellState ? (
            <span
              role={tellState.kind === "error" ? "alert" : "status"}
              className="self-center text-[11px]"
              style={{ color: tellState.kind === "error" ? "var(--cos-c-bad)" : tellState.kind === "sent" ? "var(--cos-c-ok)" : undefined }}
            >
              {tellState.text}
            </span>
          ) : null}
        </div>
        {handoffError || handoff ? (
          <p
            role={handoffError || handoff?.step === "failed" ? "alert" : "status"}
            className="text-[11px] leading-relaxed"
            style={{
              color:
                handoffError || handoff?.step === "failed"
                  ? "var(--cos-c-bad)"
                  : handoff?.step === "done"
                    ? "var(--cos-c-ok)"
                    : undefined,
            }}
          >
            {handoffError ?? `${handoff!.text}${handoff!.step === "running" ? "" : ` · ${ago(handoff!.at)}`}`}
          </p>
        ) : null}
        {telling ? (
          // Keys stay in the form: the card's own Enter shortcut would open the chat and drop the message.
          <form
            onSubmit={tell}
            onClick={(event) => event.stopPropagation()}
            onKeyDown={(event) => event.stopPropagation()}
            className="flex gap-1"
          >
            <Input
              autoFocus
              value={message}
              onChange={(event) => setMessage(event.target.value)}
              placeholder={`Tell the chief of staff about ${t.displayTitle}`}
              className="h-7 text-xs"
            />
            <Button type="submit" size="sm" className="h-7 px-2 text-xs" disabled={message.trim() === ""}>
              Send
            </Button>
          </form>
        ) : null}
      </div>
    </ThreadActionsContextMenu>
  );
}

function BoardColumn({
  title,
  tone,
  count,
  onDrop,
  children,
  grow = 1,
}: {
  title: string;
  grow?: number;
  tone: Column;
  count: number;
  onDrop?: (threadId: string) => void;
  children: ReactNode;
}) {
  const [over, setOver] = useState(false);
  return (
    <section
      aria-label={title}
      className={cn(
        "flex min-w-0 flex-col gap-2 rounded-lg bg-muted/40 p-2",
        over && "ring-2 ring-ring",
      )}
      style={{ ...accent(tone), flex: `${grow} 1 0%`, minWidth: 300 }}
      onDragOver={
        onDrop &&
        ((event) => {
          event.preventDefault();
          setOver(true);
        })
      }
      onDragLeave={() => setOver(false)}
      onDrop={
        onDrop &&
        ((event) => {
          event.preventDefault();
          setOver(false);
          const id = event.dataTransfer.getData("text/plain");
          if (id) onDrop(id);
        })
      }
    >
      <h2
        className="cos-glow flex items-center justify-between px-1 text-[11px] font-bold uppercase tracking-wider"
        style={{ color: "var(--cos-ac)" }}
      >
        {title}
        <span className="rounded-full bg-muted px-1.5 text-muted-foreground">{count}</span>
      </h2>
      {children}
      {onDrop ? (
        <p className="mt-auto px-1 text-[11px] text-muted-foreground">Drop a card here to archive it.</p>
      ) : null}
    </section>
  );
}

function AdoptPicker({ threads, onAdopt }: { threads: Thread[]; onAdopt: (id: string) => void }) {
  if (threads.length === 0) return null;
  return (
    <select
      aria-label="Adopt a thread into the chief of staff"
      className="h-7 max-w-56 rounded-md border border-input bg-background px-2 text-xs"
      value=""
      onChange={(event) => event.target.value && onAdopt(event.target.value)}
    >
      <option value="">Adopt thread…</option>
      {threads.slice(0, 50).map((t) => (
        <option key={t.id} value={t.id}>
          {t.displayTitle}
        </option>
      ))}
    </select>
  );
}

const CHECKS: Record<ThreadPr["checks"], { label: string; color: string }> = {
  passing: { label: "✓ checks", color: "var(--cos-c-ok)" },
  failing: { label: "✕ checks", color: "var(--cos-c-bad)" },
  pending: { label: "• checks", color: "var(--cos-c-needs)" },
  none: { label: "no checks", color: "var(--muted-foreground)" },
};

/** One PR row: repo#number, title, draft/ready, checks, review; a click opens it. */
function PrRow({ p, from }: { p: ThreadPr; from?: string }) {
  const navigate = useBbNavigate();
  return (
    <button
      type="button"
      onClick={() => navigate.openUrl(p.url)}
      className="flex w-full items-center gap-2 rounded px-1 py-0.5 text-left text-[11px] hover:bg-accent"
    >
      <span className="shrink-0 font-semibold">
        {p.repo.split("/")[1]}#{p.number}
      </span>
      <span className="min-w-0 flex-1 truncate text-muted-foreground">
        {p.title}
        {from ? <span className="ml-1 italic">· from {from}</span> : null}
      </span>
      <span className="shrink-0">{p.state === "draft" ? "draft" : "ready"}</span>
      <span className="shrink-0" style={{ color: CHECKS[p.checks].color }}>
        {CHECKS[p.checks].label}
      </span>
      <span className="shrink-0 text-muted-foreground">{p.review ? p.review.replace(/_/g, " ") : "no review"}</span>
    </button>
  );
}

/** One worker's open and draft PRs; hovering the group highlights the worker's card. */
function WorkerPrGroup({
  t,
  onHover,
  onCount,
}: {
  t: Thread;
  onHover: (id: string | null) => void;
  onCount: (id: string, n: number, sig: string) => void;
}) {
  const navigate = useBbNavigate();
  const { prs } = useThreadPrs(t);
  const open = prs.filter((p) => p.state === "open" || p.state === "draft");
  const sig = open.map((p) => `${p.url}:${p.checks}`).join(",");
  useEffect(() => onCount(t.id, open.length, sig), [onCount, t.id, open.length, sig]);
  useEffect(() => () => onCount(t.id, 0, ""), [onCount, t.id]);
  if (open.length === 0) return null;
  return (
    <div
      className="cos-pr-group rounded-md p-1.5 hover:bg-accent/40"
      style={accent("running")}
      onMouseEnter={() => onHover(t.id)}
      onMouseLeave={() => onHover(null)}
      onFocus={() => onHover(t.id)}
      onBlur={() => onHover(null)}
    >
      <div className="truncate px-1 pb-0.5 text-[11px] font-semibold" style={{ color: "var(--cos-c-pr)" }}>
        {t.displayTitle} ({open.length})
      </div>
      {open.map((p) => (
        <PrRow key={p.url} p={p} />
      ))}
    </div>
  );
}

type PrWindowState = { x: number | null; y: number | null; minimized: boolean };

/** The PR window's position (top-left inside the board; null = bottom-right) and minimized state, per viewer. */
function usePrWindowState(): [PrWindowState, (next: PrWindowState) => void] {
  const key = `${usePluginId()}:pr-window`;
  const [state, setStateRaw] = useState<PrWindowState>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(key) ?? "null") as Partial<PrWindowState> | null;
      if (saved && typeof saved.minimized === "boolean") {
        return {
          x: typeof saved.x === "number" ? saved.x : null,
          y: typeof saved.y === "number" ? saved.y : null,
          minimized: saved.minimized,
        };
      }
    } catch {
      // unreadable or blocked storage: use the default
    }
    return { x: null, y: null, minimized: true };
  });
  const setState = (next: PrWindowState) => {
    setStateRaw(next);
    try {
      localStorage.setItem(key, JSON.stringify(next));
    } catch {
      // private window or blocked storage: lasts until reload
    }
  };
  return [state, setState];
}

/** "Open PRs by worker" as a window floating over the board: drag by the title bar, minimize to a pill. */
function PrWindow({ workers, onHover }: { workers: Thread[]; onHover: (id: string | null) => void }) {
  const [state, setState] = usePrWindowState();
  const boxRef = useRef<HTMLDivElement>(null);
  const [dims, setDims] = useState({ aw: 0, ah: 0, w: 0, h: 0 });
  const [drag, setDrag] = useState<{ x: number; y: number } | null>(null);
  const [counts, setCounts] = useState<Record<string, { n: number; sig: string }>>({});
  const onCount = useCallback((id: string, n: number, sig: string) => {
    setCounts((prev) => (prev[id]?.n === n && prev[id]?.sig === sig ? prev : { ...prev, [id]: { n, sig } }));
  }, []);
  const total = Object.values(counts).reduce((sum, c) => sum + c.n, 0);
  // Refresh: one forced fetch per worker into the shared store; cards and this window re-render from it.
  const rpc = useRpc<typeof rpcContract>();
  useSyncExternalStore(subscribePrs, () => prVersion);
  const entries = workers.map((w) => prStore.get(w.id) ?? EMPTY_PRS);
  // Open PRs of archived workers, minus the ones an active worker already shows.
  const [archived, setArchived] = useState<{
    groups: { threadId: string; title: string; prs: ThreadPr[] }[];
    loading: boolean;
    error: string | null;
    at: number | null;
  }>({ groups: [], loading: false, error: null, at: null });
  const loadArchived = useCallback(
    (refresh: boolean) => {
      setArchived((a) => ({ ...a, loading: true, error: null }));
      rpc.call("archived_prs", { refresh }).then(
        (groups) => setArchived({ groups, loading: false, error: null, at: Date.now() }),
        (cause: unknown) =>
          setArchived((a) => ({ ...a, loading: false, error: cause instanceof Error ? cause.message : String(cause) })),
      );
    },
    [rpc],
  );
  useEffect(() => loadArchived(false), [loadArchived]);
  const activeUrls = new Set(entries.flatMap((e) => e.prs.map((p) => p.url)));
  const archivedRows: { pr: ThreadPr; from: string }[] = [];
  for (const g of archived.groups) {
    for (const pr of g.prs) {
      if (activeUrls.has(pr.url) || archivedRows.some((r) => r.pr.url === pr.url)) continue;
      archivedRows.push({ pr, from: g.title });
    }
  }
  const archivedSig = archivedRows.map((r) => `${r.pr.url}:${r.pr.checks}`).join(",");
  useEffect(() => onCount("__archived", archivedRows.length, archivedSig), [onCount, archivedRows.length, archivedSig]);
  const refreshing = entries.some((e) => e.loading) || archived.loading;
  const errors = entries.filter((e) => e.error !== null).length + (archived.error ? 1 : 0);
  const updated = Math.max(0, archived.at ?? 0, ...entries.map((e) => e.at ?? 0));
  const refreshAll = () => {
    if (refreshing) return;
    for (const w of workers) fetchPrs(rpc, w.id, true).catch(() => {});
    loadArchived(true);
  };
  // " · new" while the open PRs (or their checks) differ from what the viewer last hovered.
  const sig = Object.keys(counts).sort().map((id) => counts[id]!.sig).filter(Boolean).join("|");
  const seenKey = `${usePluginId()}:pr-window-seen`;
  const [seen, setSeen] = useState(() => {
    try {
      return localStorage.getItem(seenKey) ?? "";
    } catch {
      return "";
    }
  });
  const changed = sig !== "" && sig !== seen;
  const markSeen = () => {
    if (!changed) return;
    setSeen(sig);
    try {
      localStorage.setItem(seenKey, sig);
    } catch {
      // blocked storage: the glow returns after a reload
    }
  };

  useEffect(() => {
    const el = boxRef.current;
    const area = el?.parentElement;
    if (!el || !area) return;
    const measure = () => setDims({ aw: area.clientWidth, ah: area.clientHeight, w: el.offsetWidth, h: el.offsetHeight });
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    observer.observe(area);
    measure();
    return () => observer.disconnect();
  }, []);

  // Keep the window inside the board area (8 px margin); null position means bottom-right.
  const clampX = (x: number) => Math.max(8, Math.min(x, dims.aw - dims.w - 8));
  const clampY = (y: number) => Math.max(8, Math.min(y, dims.ah - dims.h - 8));
  const left = drag?.x ?? clampX(state.x ?? dims.aw - dims.w - 16);
  const top = drag?.y ?? clampY(state.y ?? dims.ah - dims.h - 16);

  const startDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if ((event.target as HTMLElement).closest("button")) return;
    event.preventDefault();
    const startX = event.clientX;
    const startY = event.clientY;
    const target = event.currentTarget;
    target.setPointerCapture(event.pointerId);
    let last = { x: left, y: top };
    const move = (e: PointerEvent) => {
      last = { x: clampX(left + e.clientX - startX), y: clampY(top + e.clientY - startY) };
      setDrag(last);
    };
    const up = () => {
      target.removeEventListener("pointermove", move);
      target.removeEventListener("pointerup", up);
      setDrag(null);
      setState({ ...state, x: last.x, y: last.y });
    };
    target.addEventListener("pointermove", move);
    target.addEventListener("pointerup", up);
  };

  return (
    <div
      ref={boxRef}
      className="absolute z-40"
      style={{ left, top, visibility: dims.aw > 0 ? "visible" : "hidden" }}
      aria-label="Open PRs by worker"
    >
      <div
        onMouseEnter={markSeen}
        className={cn(
          "flex w-[420px] max-w-[80vw] flex-col rounded-lg border border-border bg-popover text-xs text-popover-foreground shadow-xl",
          state.minimized && "cos-attn", // always pulse while minimized so it is easy to find
        )}
      >
        <div
          onPointerDown={startDrag}
          className={cn(
            "flex cursor-move select-none items-center gap-2 px-3 py-1.5",
            !state.minimized && "border-b border-border",
          )}
        >
          <span className="cos-sec cos-glow flex-1" style={{ color: "var(--cos-c-pr)" }}>
            Open PRs ({total}){changed ? " · new" : ""}
          </span>
          <span role="status" className={cn("text-[11px]", errors ? "text-destructive" : "text-muted-foreground")}>
            {refreshing
              ? "refreshing…"
              : errors
                ? `${errors} failed`
                : updated
                  ? `updated ${hhmm(updated)}`
                  : ""}
          </span>
          <Button
            size="sm"
            variant="ghost"
            className="h-6 w-6 px-0 text-sm"
            aria-label="Refresh PR states"
            disabled={refreshing}
            onClick={refreshAll}
          >
            <span aria-hidden className={cn("inline-block", refreshing && "animate-spin")}>
              ↻
            </span>
          </Button>
          <Button
            size="sm"
            variant="ghost"
            className="h-6 px-2 text-xs"
            aria-expanded={!state.minimized}
            onClick={() => setState({ ...state, x: left, y: top, minimized: !state.minimized })}
          >
            {state.minimized ? "▴ Restore" : "▾ Minimize"}
          </Button>
        </div>
        {/* The body stays mounted while minimized, so the count and the change glow stay live. */}
        <div className={cn("cos-prs cos-scroll max-h-80 overflow-y-auto p-2", state.minimized && "hidden")}>
          {workers.map((t) => (
            <WorkerPrGroup key={t.id} t={t} onHover={onHover} onCount={onCount} />
          ))}
          {archivedRows.length ? (
            <div className="cos-pr-group rounded-md p-1.5">
              <div className="truncate px-1 pb-0.5 text-[11px] font-semibold text-muted-foreground">
                Archived threads ({archivedRows.length})
              </div>
              {archivedRows.map((r) => (
                <PrRow key={r.pr.url} p={r.pr} from={r.from} />
              ))}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function ChiefOfStaffPage() {
  const sdk = useSdk();
  const { rpc, state, cos, children, adoptable, live, activeKids } = useBoard();
  const [highlight, setHighlight] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [clearNote, setClearNote] = useState<string | null>(null);
  const clearCos = () => {
    if (!window.confirm("Clear the chief of staff's context? It restarts with the resume brief.")) return;
    setClearNote("Clearing…");
    rpc.call("cos_clear").then(
      () => setClearNote("Context cleared."),
      (cause: unknown) => setClearNote(cause instanceof Error ? cause.message : String(cause)),
    );
  };
  const [createError, setCreateError] = useState<string | null>(null);
  const infos = state?.threads ?? {};

  // An escalation stays until `bb chief-of-staff resolve` (or the user's × on the card) clears it.

  // No chief of staff: the server spawns one and claims it. It returns the
  // existing one if it is still alive, so a re-run cannot make a second.
  const needsCos = state !== null && live.status === "ready" && cos === null;
  useEffect(() => {
    if (!needsCos || createError !== null) return;
    rpc.call("cos_create").catch((cause: unknown) => {
      setCreateError(cause instanceof Error ? cause.message : String(cause));
    });
  }, [needsCos, createError, rpc]);

  if (state === null || live.status === "loading") {
    return <div className="p-5 text-sm text-muted-foreground">Loading…</div>;
  }
  if (cos === null) {
    return (
      <div className="mx-auto flex max-w-md flex-col items-center gap-3 p-8 text-center text-sm">
        {createError === null ? (
          <p role="status" className="text-muted-foreground">
            Starting your chief of staff…
          </p>
        ) : (
          <>
            <p role="alert" className="text-destructive">
              Could not start a chief of staff: {createError}
            </p>
            <Button onClick={() => setCreateError(null)}>Try again</Button>
          </>
        )}
      </div>
    );
  }

  const by: Record<Column, Thread[]> = { needs: [], running: [], idle: [] };
  const needs = state.needs;
  const columns = new Map(children.map((t) => [t.id, columnOf(t, state, activeKids.get(t.id))]));
  for (const t of children) by[columns.get(t.id)!].push(t);
  for (const list of Object.values(by)) list.sort((a, b) => b.updatedAt - a.updatedAt);
  const open = openId === null ? null : children.find((t) => t.id === openId) ?? null;

  const card = (t: Thread) => (
    <Card
      key={t.id}
      t={t}
      column={columns.get(t.id)!}
      needReason={needs[t.id]}
      questions={state.questions[t.id]}
      activeKids={activeKids.get(t.id) ?? 0}
      highlighted={highlight === t.id}
      info={infos[t.id]}
      ctx={state.context[t.id]}
      handoff={state.handoffs[t.id]}
      onOpen={() => setOpenId(t.id)}
      onDismiss={() => rpc.call("escalation_clear", { threadId: t.id }).catch(() => {})}
    />
  );
  const empty = (text: string) => <p className="px-1 text-[11px] text-muted-foreground">{text}</p>;

  return (
    <div className="cos-board flex h-full min-h-0 flex-1">
      <style>{BOARD_CSS}</style>
      <div className="flex min-h-0 w-[38%] min-w-[320px] flex-col border-r border-border">
        <ThreadChat threadId={cos} variant="compact" className="min-h-0 flex-1" />
      </div>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {open ? (
          <>
            <div className="flex items-center gap-2 border-b border-border px-3 py-2 text-sm">
              <Button size="sm" variant="ghost" className="h-7 px-2" onClick={() => setOpenId(null)}>
                <Icon name="ArrowLeft" className="size-4" />
                Board
              </Button>
              <span className="truncate font-medium">{open.displayTitle}</span>
            </div>
            <ThreadChat key={open.id} threadId={open.id} className="min-h-0 flex-1" />
          </>
        ) : (
          <>
            <div className="flex items-center justify-end gap-2 px-3 pt-3">
              {clearNote ? <span role="status" className="text-xs text-muted-foreground">{clearNote}</span> : null}
              <Button
                size="sm"
                variant="ghost"
                className="h-7 px-2 text-xs"
                disabled={live.threads.some((t) => t.id === cos && isBusy(t))}
                onClick={clearCos}
              >
                Clear CoS context
              </Button>
              <AdoptPicker
                threads={adoptable}
                onAdopt={(threadId) => {
                  sdk.threads
                    .update({ threadId, parentThreadId: cos, parentNotifications: "stuck" })
                    .catch(console.error);
                }}
              />
            </div>
            <div className="relative flex min-h-0 flex-1">
            {/* Scroll box > row: the row is as tall as its tallest column (and at least the view),
                and every column stretches to it, so all column backgrounds end on one line. */}
            <div className="min-h-0 flex-1 overflow-auto">
            <div className="flex min-h-full gap-2 p-3">
              <BoardColumn title="Needs you" tone="needs" count={by.needs.length}>
                {by.needs.length ? by.needs.map(card) : empty("Nothing waiting on you.")}
              </BoardColumn>
              <BoardColumn title="Running" tone="running" count={by.running.length}>
                {by.running.length ? by.running.map(card) : empty("No threads running.")}
              </BoardColumn>
              <BoardColumn
                title="Idle / done"
                tone="idle"
                count={by.idle.length}
                onDrop={(id) => {
                  archivers.get(id)?.().catch(console.error);
                }}
              >
                {by.idle.length ? by.idle.map(card) : empty("No idle threads.")}
              </BoardColumn>
            </div>
            </div>
            <PrWindow workers={children} onHover={setHighlight} />
            </div>
          </>
        )}
      </div>
    </div>
  );
}

const NVIM_EXTENSIONS = [
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "json", "jsonc", "lua", "py", "go", "rs", "rb",
  "java", "kt", "c", "h", "cpp", "hpp", "swift", "sh", "bash", "zsh", "fish", "tf",
  "tfvars", "hcl", "yaml", "yml", "toml", "ini", "conf", "cfg", "env", "md", "mdx",
  "txt", "sql", "graphql", "proto", "css", "scss", "html", "vue", "svelte", "xml", "csv", "log",
];

/** Files already auto-opened this session, so a remounted tab does not open nvim again. */
const autoOpened = new Set<string>();

/** File opener: opens the file in Neovim in a bb terminal tab, and keeps bb's preview below. */
function NeovimOpener({ path, source, experimental_lineRange, Original }: PluginFileOpenerProps) {
  const rpc = useRpc<typeof rpcContract>();
  const sdk = useSdk();
  const navigate = useBbNavigate();
  const [status, setStatus] = useState("Opening in Neovim…");
  const open = useCallback(() => {
    setStatus("Opening in Neovim…");
    const line = experimental_lineRange?.startLineNumber;
    (async () => {
      const { path: file } = await rpc.call("resolve_file", {
        kind: source.kind,
        path,
        threadId: source.threadId,
        environmentId: source.environmentId,
      });
      const scope =
        source.environmentId !== null
          ? { kind: "environment" as const, environmentId: source.environmentId }
          : source.threadId !== null
            ? { kind: "thread" as const, threadId: source.threadId }
            : null;
      if (scope === null) throw new Error("No thread or workspace to open a terminal in.");
      // A login shell gives nvim the user's PATH (LSPs, formatters); argv and "$@" keep the path unparsed.
      const terminal = await sdk.terminals.create({
        scope,
        cols: 120,
        rows: 40,
        title: `nvim ${file.split("/").at(-1)}`,
        start: {
          mode: "argv",
          argv: ["/bin/zsh", "-lc", 'exec nvim "$@"', "nvim", ...(line ? [`+${line}`] : []), "--", file],
        },
      });
      await navigate.experimental_openTerminal({ terminalId: terminal.id });
    })().then(
      () => setStatus("Opened in Neovim in a terminal tab."),
      (cause: unknown) =>
        setStatus(`Could not open in Neovim: ${cause instanceof Error ? cause.message : String(cause)}`),
    );
  }, [rpc, sdk, navigate, path, source.kind, source.threadId, source.environmentId, experimental_lineRange]);
  useEffect(() => {
    const key = `${source.kind}:${source.environmentId ?? source.threadId}:${path}`;
    // A new line target always opens; an untargeted remount (tab switch, app restart) does not.
    if (experimental_lineRange == null && autoOpened.has(key)) return;
    autoOpened.add(key);
    open();
  }, [open, experimental_lineRange, path, source.kind, source.environmentId, source.threadId]);
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div role="status" className="flex items-center gap-2 border-b border-border px-3 py-1.5 text-xs text-muted-foreground">
        <span className="min-w-0 flex-1 truncate">{status}</span>
        <Button size="sm" variant="ghost" className="h-6 px-2 text-xs" onClick={open}>
          Open again
        </Button>
      </div>
      <div className="min-h-0 flex-1">
        <Original />
      </div>
    </div>
  );
}

/** Rail badge: how many cards are in "Needs you". */
function useNeedsYouBadge() {
  const { state, children, activeKids } = useBoard();
  const count = children.filter((t) => columnOf(t, state, activeKids.get(t.id)) === "needs").length;
  return count === 0
    ? null
    : { count, tone: "warning" as const, label: `${count} thread${count === 1 ? "" : "s"} need you` };
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "chief-of-staff",
    title: "Chief of staff",
    icon: "Columns2",
    path: "board",
    component: ChiefOfStaffPage,
    experimental_useBadge: useNeedsYouBadge,
  });
  app.slots.fileOpener({
    id: "neovim",
    title: "Neovim (terminal)",
    extensions: NVIM_EXTENSIONS,
    component: NeovimOpener,
  });
});
