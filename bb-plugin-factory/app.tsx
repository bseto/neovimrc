// Factory v2 page: a Board of tickets by state, and a Floor of pixel villagers at their stations.
import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import type { CSSProperties, FormEvent, PointerEvent as ReactPointerEvent, ReactNode } from "react";
import { definePluginApp, Markdown, ThreadChat, useBbNavigate, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { FactoryState, Output, rpcContract, Ticket } from "./server";
import type { ChangeBy, ChangeField, Draft, Proposal } from "./lib/factory";
import { draftGraph, joinPlan, splitPlan } from "./lib/drafts";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { archivedFrom, artifactIndex, criteriaVersion, stampAt, toDo } from "./lib/stamp";
import { blockedBy } from "./lib/deps";
import { chip, designOf, EFFORTS, jiraUrl, MODELS, modelLabel, outputLinkLabel, projectKey, repoTagOf, resolve, STAGE_LABEL, STAGES } from "./lib/models";
import type { Stage } from "./lib/models";
import { clampBox, defaultBox, MIN_H, MIN_W, parseBox } from "./lib/chatbox";
import type { Box } from "./lib/chatbox";
import { useIsCompactViewport } from "@/components/ui/hooks/use-compact-viewport";

const COL_STAGE: Partial<Record<string, Stage>> = { Plan: "plan", Build: "build", Verify: "verify", Shipping: "ship" };
const COL_VAR: Record<string, string> = { Plan: "plan", Ready: "ready", Build: "build", Verify: "verify", "Needs human": "needs", Shipping: "ship", Done: "done", Archived: "ready" };
const Corners = () => <>{["tl", "tr", "bl", "br"].map((c) => <i key={c} className={`fx-c ${c}`} aria-hidden />)}</>;
const HINT: Record<string, string> = { Ready: "Click a card to open it", "Needs human": "Agent holds its slot until you answer", Done: "Newest first", Archived: "Hidden from the board" };
const COLUMNS = ["Plan", "Ready", "Build", "Verify", "Needs human", "Shipping", "Done"] as const;

function useFactory() {
  const rpc = useRpc<typeof rpcContract>();
  const [data, setData] = useState<FactoryState | null>(null);
  // Fetch and action errors stay apart: a good poll clears only the fetch error.
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const report = useCallback((e: unknown) => setActionError(e instanceof Error ? e.message : String(e)), []);
  const refetch = useCallback(() => {
    rpc.call("state").then((s) => { setData(s); setFetchError(null); }, (e: unknown) => setFetchError(e instanceof Error ? e.message : String(e)));
  }, [rpc]);
  useEffect(() => {
    refetch();
    const timer = setInterval(refetch, 15_000); // keeps lease ages and villager states current
    return () => clearInterval(timer);
  }, [refetch]);
  useRealtime("factory-changed", refetch);
  return { rpc, data, fetchError, actionError, dismiss: () => setActionError(null), report, refetch };
}

type Villager = "working" | "idle" | "stuck" | "waiting";

function villagerState(t: Ticket, s: FactoryState, now: number): Villager | null {
  if (t.claim === null) return null;
  if (t.state === "Needs human") return "waiting";
  const status = s.threads[t.claim.threadId]?.status;
  if (status === "error" || t.claim.nudgedAt !== null || now - t.claim.heartbeatAt >= s.leaseMs) return "stuck";
  return status === "idle" || status === "archived" ? "idle" : "working";
}

const commitOf = (t: Ticket) => t.outputs.find((o) => o.kind === "commit")?.link.slice(0, 7);
const ago = (ms: number) => (ms < 90_000 ? `${Math.max(0, Math.round(ms / 1000))}s` : ms < 5_400_000 ? `${Math.round(ms / 60_000)}m` : `${Math.round(ms / 3_600_000)}h`);
// Board look copied from the v1 chief-of-staff board (BOARD_CSS in bb-plugin-chief-of-staff/app.tsx).
// Glow only in dark mode, where it stays readable; cos-pulse glows in both themes.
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
.cos-board .cos-sec { font-size: 10px; font-weight: 800; letter-spacing: .12em; text-transform: uppercase; color: var(--muted-foreground); }
@keyframes cos-pulse {
  0%, 100% { box-shadow: 0 0 0 0 transparent; }
  50% { box-shadow: 0 0 20px 3px color-mix(in srgb, var(--cos-ac) 70%, transparent); }
}
.cos-board .cos-card.cos-pulse { border-color: var(--cos-ac); animation: cos-pulse 1.2s ease-in-out infinite; }
@media (prefers-reduced-motion: reduce) {
  .cos-board .cos-card.cos-pulse { animation: none; box-shadow: 0 0 16px 2px color-mix(in srgb, var(--cos-ac) 60%, transparent); }
}
@keyframes cos-hl { 0%, 60% { box-shadow: 0 0 0 3px var(--cos-ac); } 100% { box-shadow: 0 0 0 3px transparent; } }
.cos-board .cos-card.cos-hl { animation: cos-hl 2s ease-out forwards; }
.dark .cos-board .cos-card { box-shadow: 0 0 14px -4px color-mix(in srgb, var(--cos-ac) 55%, transparent); }
`;

// Mockup look (Software Factory v2, Industry design system tokens copied; no external font loads).
// Scoped under .fx: it forces the dark palette so the board looks the same in any bb theme.
const FX_CSS = `
.fx {
  --fx-plan:#e5c07b; --fx-ready:#b794f6; --fx-build:#7aa2f7; --fx-verify:#5ed3e6; --fx-needs:#ff8c52; --fx-ship:#f78fb3; --fx-done:#b5e06a;
  --fx-mark:#7c7f98; --fx-head:"Barlow Condensed","Arial Narrow","Roboto Condensed",system-ui,sans-serif; --fx-mono:ui-monospace,Menlo,monospace;
  --background:#1e2031; --foreground:#e4e6f0; --card:#25273a; --muted:#2b2d42; --muted-foreground:#9396ae; --border:#383b52; --input:#4a4d66; --secondary:#2b2d42; --secondary-foreground:#e4e6f0; --state-hover:#2b2d42;
  color:#e4e6f0; background-color:#1e2031;
  background-image:linear-gradient(#2a2c40 1px,transparent 1px),linear-gradient(90deg,#2a2c40 1px,transparent 1px); background-size:24px 24px;
}
.fx .fx-c { position:absolute; width:11px; height:11px; color:var(--fx-mark); pointer-events:none; z-index:1; }
.fx .fx-c::before,.fx .fx-c::after { content:""; position:absolute; background:currentColor; }
.fx .fx-c::before { left:5px; top:0; width:1px; height:100%; }
.fx .fx-c::after { top:5px; left:0; width:100%; height:1px; }
.fx .fx-c.tl { top:-6px; left:-6px; } .fx .fx-c.tr { top:-6px; right:-6px; } .fx .fx-c.bl { bottom:-6px; left:-6px; } .fx .fx-c.br { bottom:-6px; right:-6px; }
.fx .fx-mono { font-family:var(--fx-mono); }
.fx .fx-label { font-family:var(--fx-mono); font-size:11px; font-weight:700; letter-spacing:.14em; text-transform:uppercase; }
.fx .fx-count { font-family:var(--fx-mono); font-size:10px; background:#383b52; color:#c3c5d6; padding:1px 6px; }
.fx .fx-title { font-family:var(--fx-head); font-weight:700; font-size:16px; line-height:1.15; }
/* Board cards only: macOS ships DIN/Avenir Next Condensed, narrower than the Arial Narrow fallback, so titles fit 1-2 lines. */
.fx .fx-title.fx-ctitle { font-family:"Barlow Condensed","DIN Condensed","Avenir Next Condensed",var(--fx-head); font-weight:600; font-size:15px; }
.fx .fx-tag { border:1px solid #4a4d66; padding:0 5px; font-size:10px; color:#c3c5d6; }
.fx .fx-bar { height:2px; background:#383b52; } .fx .fx-bar > i { display:block; height:100%; background:var(--cos-ac); }
.fx .cos-card, .fx .fx-col { border-radius:0; }
/* Ticket description: the host Markdown renders a fenced block as a bare <code> (no <pre>), so make it a block that scrolls. */
.fx .fx-desc [data-markdown-preview] > code { display:block; white-space:pre; overflow-x:auto; padding:8px 10px; margin:0 0 8px; }
`;

type Tone = "needs" | "running" | "idle" | "ok" | "bad" | "pr";
const TONE: Record<(typeof COLUMNS)[number] | "Archived", Tone> = { Plan: "running", Ready: "idle", Build: "running", Verify: "running", "Needs human": "needs", Shipping: "pr", Done: "ok", Archived: "idle" };
const accent = (tone: Tone) => ({ "--cos-ac": `var(--cos-c-${tone})` }) as CSSProperties;
const colAccent = (col: string) => ({ "--cos-ac": `var(--fx-${COL_VAR[col]})` }) as CSSProperties;

function Chip({ children, className }: { children: ReactNode; className?: string }) {
  return <span className={cn("rounded px-1.5 py-0.5 text-[10px] font-medium", className)}>{children}</span>;
}

function EvidenceRow({ t, e }: { t: Ticket; e: Ticket["evidence"][number] }) {
  const rpc = useRpc<typeof rpcContract>();
  const [log, setLog] = useState<string | null>(null);
  const pass = e.exitCode === 0;
  return (
    <li>
      <button
        type="button"
        className="flex w-full items-center gap-1.5 rounded px-1 text-left text-[11px] hover:bg-state-hover"
        onClick={() => (log === null ? rpc.call("evidence_log", { id: t.id, evidenceId: e.id }).then((r) => setLog(r.text), (x) => setLog(String(x))) : setLog(null))}
        title={`log sha256 ${e.logHash.slice(0, 12)} · sha ${e.sha ?? "-"}`}
      >
        <Icon name={pass ? "CircleCheck" : "CircleX"} className={cn("size-3 shrink-0", pass ? "text-green-500" : "text-destructive")} />
        <span className="shrink-0 text-muted-foreground">{e.station}</span>
        <code className="min-w-0 flex-1 truncate">{e.command}</code>
        <span className="shrink-0 text-muted-foreground">exit {e.exitCode}</span>
      </button>
      {log === null ? null : <pre className="mt-1 max-h-48 overflow-auto rounded bg-muted p-2 text-[10px] leading-tight">{log.slice(-6000)}</pre>}
    </li>
  );
}

/** One line for all evidence: the latest run per station decides pass or fail. */
/** The newest run per station decides; a code ticket counts only the repo's fixed check (same rule as the gate). */
function evidenceLine(t: Ticket): string {
  const stations = [...new Set(t.evidence.map((e) => e.station))];
  const code = (t.kind ?? "code") === "code";
  const last = stations.map((st) => t.evidence.filter((e) => e.station === st).at(-1)!);
  if (code && last.some((e) => e.check !== true)) return `✗ not the repo check (${stations.join(", ")})`;
  return `${last.every((e) => e.exitCode === 0) ? (code ? "✓ check passes" : "✓ tests pass") : (code ? "✗ check fails" : "✗ tests fail")} (${stations.join(", ")})`;
}

const PR = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)$/;

/** One chip per output; a PR shows repo #n, state, CI and review from gh. */
function OutputChip({ o }: { o: Output }) {
  const m = o.kind === "pr" ? PR.exec(o.link) : null;
  const bad = o.checks === "failing" || o.review === "changes_requested";
  const label = m
    ? [`${m[1].split("/")[1]} #${m[2]}`, o.status, o.checks && o.checks !== "none" ? `CI ${o.checks === "passing" ? "✓" : o.checks === "failing" ? "✗" : "…"}` : null, o.review ? o.review.replace("_", " ") : null].filter(Boolean).join(" · ")
    : o.kind === "none" ? `none: ${o.reason ?? ""}` : `${o.kind} · ${o.kind === "commit" ? o.link.slice(0, 7) : o.link.split("/").at(-1)} · ${o.status}`;
  const cls = cn("inline-block max-w-full truncate rounded px-1.5 py-0.5 align-middle text-[10px] font-medium", bad ? "bg-destructive/15 text-destructive" : o.final ? "bg-green-600/15 text-green-700 dark:text-green-400" : "bg-secondary");
  return m || /^https?:\/\//.test(o.link)
    ? <a href={o.link} target="_blank" rel="noreferrer" className={cls} title={o.link} onClick={(e) => e.stopPropagation()}>{label}</a>
    : <span className={cls} title={o.link || o.reason}>{label}</span>;
}

/** The worker's headline; else one derived from state (old tickets, live claims, stall cards). No thread ids. */
function headline(t: Ticket, s: FactoryState): string {
  if (t.claim && (t.state === "Plan" || t.state === "Build" || t.state === "Verify")) return `Working: ${{ plan: "planning", build: "building", verify: "verifying" }[t.claim.station]} ${t.title}`;
  if (t.summary) return t.summary.headline;
  if (t.needs) return `Waiting on user: ${t.needs.ask}`;
  if (t.state === "Dropped") return `Dropped: ${t.title}`;
  if (t.parked && t.state !== "Done") return `To do: press Start to restart ${t.title}`;
  if (t.state === "Ready") return t.rework ? `Waiting on builder: rework ${t.title}` : `To do: ${toDo(t.body) || t.title}`;
  if (t.state === "Verify") return `Waiting on verifier: ${t.title}`;
  if (t.state === "Shipping") return `Waiting on ${s.waits[t.id] === "Byron" ? "user" : "others"}: ship ${t.title}`;
  return `${t.state}: ${t.title}`;
}

type Fields = { title: string; body: string; repo: string; jira: string; acceptance: string[] };

/** Edits an unclaimed ticket; the server refuses if a worker claimed it meanwhile. */
function EditForm({ t, act, done }: { t: Ticket; act: Actions; done: () => void }) {
  const [f, setF] = useState({ title: t.title, body: t.body, repo: t.repo, jira: t.jira ?? "", acceptance: (t.acceptance ?? []).join("\n") });
  const field = (k: keyof typeof f) => ({ value: f[k], onChange: (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value }) });
  return (
    <form className="flex flex-col gap-1.5" onSubmit={(e) => { e.preventDefault(); act.edit(t.id, { ...f, acceptance: f.acceptance.split("\n") }).then(done, () => {}); }}>
      <div className="cos-sec">Edit ticket</div>
      <Input aria-label="Title" placeholder="Title" required {...field("title")} />
      <textarea aria-label="Body" placeholder="Body" rows={4} className="w-full rounded-md border border-input bg-transparent px-2 py-1 text-xs" {...field("body")} />
      <textarea aria-label="Acceptance criteria, one per line" placeholder="Acceptance criteria · one per line" rows={3} className="w-full rounded-md border border-input bg-transparent px-2 py-1 text-xs" {...field("acceptance")} />
      <Input aria-label="Repo" placeholder="/absolute/path/to/repo" required {...field("repo")} />
      <Input aria-label="Jira key" placeholder="Jira key (optional)" {...field("jira")} />
      <div className="flex gap-1.5">
        <Button type="submit" size="sm" variant="secondary" className="flex-1">Save</Button>
        <Button type="button" size="sm" variant="ghost" onClick={done}>Cancel</Button>
      </div>
    </form>
  );
}

/** The ticket window's direct edit: title, description, criteria. Skips the planner, so it warns and can send the planner the diff. */
function DirectEdit({ t, planner, rpc, report, refetch, done }: { t: Ticket; planner: boolean; rpc: Rpc; report: (e: unknown) => void; refetch: () => void; done: () => void }) {
  const [f, setF] = useState({ title: t.title, body: t.body, acceptance: (t.acceptance ?? []).join("\n") });
  const [notify, setNotify] = useState(true);
  const [saving, setSaving] = useState(false);
  const field = (k: keyof typeof f) => ({ id: `de-${k}`, value: f[k], onChange: (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value }) });
  const box = "w-full border border-input bg-background/40 px-3 py-2.5 text-[13px] leading-relaxed focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";
  const label = "text-[12px] text-muted-foreground";
  const save = (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);
    rpc.call("edit", { id: t.id, title: f.title, body: f.body, acceptance: f.acceptance.split("\n"), notify: planner && notify }).then(() => { refetch(); done(); }, report).finally(() => setSaving(false));
  };
  return (
    <form className="flex flex-col gap-3" onSubmit={save}>
      <div role="note" className="flex flex-col gap-2 border border-dashed px-3 py-2.5 text-[12px] leading-relaxed" style={{ borderColor: "var(--fx-needs)" }}>
        <p><span className="font-semibold" style={{ color: "var(--fx-needs)" }}>Not recommended.</span> Direct edits skip the planner, so it will not know why the ticket changed. For changes to scope or approach, ask in the chat instead.</p>
        {planner ? (
          <label className="flex items-center gap-2">
            <Checkbox checked={notify} onCheckedChange={(v) => setNotify(v === true)} className="data-[state=checked]:border-[#7aa2f7] data-[state=checked]:bg-[#7aa2f7]" />
            Tell the planner what I changed when I save
          </label>
        ) : null}
      </div>
      <label htmlFor="de-title" className={label}>Title</label>
      <input required className={box} {...field("title")} />
      <label htmlFor="de-body" className={label}>Description</label>
      <textarea rows={5} className={box} {...field("body")} />
      <label htmlFor="de-acceptance" className={label}>Acceptance criteria · one per line</label>
      <textarea rows={5} className={box} {...field("acceptance")} />
      <div className="flex items-center justify-end gap-2">
        <button type="button" className="px-3 py-1.5 text-[13px] font-bold text-muted-foreground hover:text-foreground" style={{ fontFamily: "var(--fx-head)" }} onClick={done}>Discard</button>
        <Button type="submit" size="sm" variant="outline" className="rounded-none font-bold" style={{ fontFamily: "var(--fx-head)" }} disabled={saving}>Save edits</Button>
      </div>
    </form>
  );
}

/** Text with `code` parts; each code part gets a copy button. */
function CopyText({ text }: { text: string }) {
  return (
    <>
      {text.split(/(`[^`]+`)/).map((part, i) => {
        if (!/^`[^`]+`$/.test(part)) return <span key={i}>{part}</span>;
        const code = part.slice(1, -1);
        return (
          <span key={i} className="inline-flex max-w-full items-center gap-0.5 rounded bg-muted px-1 align-middle">
            <code className="break-all text-[11px]">{code}</code>
            <button type="button" aria-label={`Copy ${code}`} title="Copy" className="shrink-0 rounded p-0.5 text-muted-foreground hover:bg-state-hover hover:text-foreground" onClick={() => void navigator.clipboard.writeText(code)}>
              <Icon name="Copy" className="size-3" />
            </button>
          </span>
        );
      })}
    </>
  );
}

// Scroll to the blocking card, focus it and ring it for 2 s. Returns false when it is not on the board.
function showCard(id: string): boolean {
  const el = document.querySelector<HTMLElement>(`[data-ticket-id="${id}"]`);
  if (!el) return false;
  el.scrollIntoView({ behavior: "smooth", block: "center", inline: "center" });
  el.focus({ preventScroll: true });
  el.classList.remove("cos-hl");
  void el.offsetWidth; // restart the animation on a repeat click
  el.classList.add("cos-hl");
  setTimeout(() => el.classList.remove("cos-hl"), 2000);
  return true;
}

/** A Needs human card: question, why, where, steps and the option buttons. The board card and the ticket window show it. */
function NeedsBlock({ t, n, now, act }: { t: Ticket; n: NonNullable<Ticket["needs"]>; now: number; act: Actions }) {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="cos-sec">Question</div>
      <div className="font-semibold leading-snug text-foreground"><CopyText text={n.ask} /></div>
      {n.why ? (
        <>
          <div className="cos-sec">Why</div>
          <div className="leading-snug text-muted-foreground"><CopyText text={n.why} /></div>
        </>
      ) : null}
      <div className="cos-sec">Where we are</div>
      <div className="leading-snug text-muted-foreground"><CopyText text={n.where ?? n.next ?? ""} /></div>
      {n.steps?.length ? (
        <ol className="ml-4 list-decimal space-y-0.5 leading-relaxed text-foreground marker:text-muted-foreground">
          {n.steps.map((step, i) => <li key={i}><CopyText text={step} /></li>)}
        </ol>
      ) : null}
      <div className="cos-sec">Options</div>
      {n.options.map((o, i) => (
        <Button key={i} size="sm" variant={o.action ? "secondary" : "outline"} className="h-auto flex-col items-start gap-0.5 py-1 text-left" onClick={() => act.decide(t.id, i)}>
          <span className="flex min-w-0 items-center gap-1 whitespace-normal font-semibold">{o.action ? <Icon name="Play" className="size-3 shrink-0" /> : null}{o.label}</span>
          <span className="min-w-0 whitespace-normal font-normal text-muted-foreground">{o.effect ?? `→ ${o.to}`}</span>
        </Button>
      ))}
      <div className="text-[11px] text-muted-foreground">Asked {ago(now - n.at)} ago</div>
    </div>
  );
}

function TicketCard({ t, s, now, act, openTicket, fold }: { t: Ticket; s: FactoryState; now: number; act: Actions; openTicket: (id: string) => void; fold?: { open: boolean; toggle: () => void } }) {
  const stage = stageOf(t);
  const navigate = useBbNavigate();
  const [open, setOpen] = useState(t.state === "Needs human");
  const [showEvidence, setShowEvidence] = useState(false);
  const [showHandoff, setShowHandoff] = useState(false);
  const art = artifactIndex(t);
  const workers = [...new Set([t.builderThreadId, t.claim?.threadId, ...t.evidence.map((e) => e.threadId)])].filter((x): x is string => !!x && !x.startsWith("pending-"));
  const [editing, setEditing] = useState(false);
  const [hint, setHint] = useState<string | null>(null);
  const canEdit = t.claim === null && (t.state === "Ready" || t.state === "Needs human" || (t.parked === true && t.state !== "Done" && t.state !== "Archived" && t.state !== "Dropped"));
  const canDispatch = (t.state === "Plan" || t.state === "Ready" || t.state === "Verify") && t.claim === null;
  const live = t.state === "Needs human" || ((t.state === "Build" || t.state === "Verify") && t.claim !== null);
  return (
    <div
      data-ticket-id={t.id}
      tabIndex={-1}
      className={cn("cos-card relative flex min-w-0 shrink-0 flex-col gap-2 border border-border bg-card text-xs hover:border-ring", t.state === "Done" && !open ? "p-2" : "p-3", live && "cos-pulse", t.state === "Dropped" && "opacity-50")}
    >
      <Corners />
      {t.jira ? <JiraLink k={t.jira} className={cn("absolute z-10 text-[10px]", t.state === "Done" && !open ? "right-2 top-2" : "right-3 top-3")} /> : null}
      <button type="button" aria-haspopup="dialog" onClick={() => openTicket(t.id)} className="flex min-w-0 flex-col gap-1 text-left">
        <span className="flex w-full min-w-0 items-center gap-1.5">
          <span className="fx-mono shrink-0 text-[11px] text-muted-foreground">{t.id}</span>
          <span className="fx-tag shrink-0">{t.kind ?? "code"}</span>
          <span className="flex-1" />
          {t.jira ? <span aria-hidden className="fx-mono invisible shrink-0 px-1.5 text-[10px]">{t.jira}</span> : null}
        </span>
        <span className="fx-title fx-ctitle w-full" style={{ color: "var(--cos-ac)" }}>{t.title}</span>
        {t.state === "Done" && !open ? null : (
          <span className="fx-mono text-[10px] text-muted-foreground" title="Last change">
            {t.claim ? `working ${ago(now - t.claim.since)}` : stampAt(t) === null ? "-" : `${t.state === "Ready" ? "Queued" : t.state === "Done" ? "Done" : "Changed"} ${ago(now - stampAt(t)!)}${t.state === "Ready" ? "" : " ago"}`}
          </span>
        )}
        {t.state === "Done" && !open ? null : <span className={cn("w-full leading-snug text-foreground", t.state === "Ready" && !t.summary ? "line-clamp-3" : "truncate font-semibold")}>{headline(t, s)}</span>}
      </button>
      <div className="flex min-w-0 flex-wrap items-center gap-1 text-[10px]">
        <span className="inline-flex border border-input">
          <span className="px-1.5 py-0.5">{repoTagOf(t)}</span>
          {t.projectTag ? <span className="border-l border-input bg-muted px-1.5 py-0.5">{t.projectTag}</span> : null}
        </span>
        {t.state === "Done" ? t.outputs.filter((o) => o.kind === "commit").map((o, i) => <span key={i} className="fx-mono bg-secondary px-1.5 py-0.5" style={{ color: o.status === "local" ? "var(--fx-ship)" : "var(--cos-ac)" }} title={`Commit ${o.status}`}>{o.link.slice(0, 7)} · {o.status}</span>) : null}
        {Object.keys(t.models ?? {}).map((st) => <span key={st} className="border border-dashed px-1.5 py-0.5" style={{ color: "var(--cos-ac)", borderColor: "var(--cos-ac)" }}>Override: {STAGE_LABEL[st as Stage] ?? st}</span>)}
        {stage ? <span className="text-muted-foreground" title="Resolved: ticket > project > repo > column">{chip(resolve(s.models, t, stage))}</span> : null}
        {t.id === s.nextPull.id ? <span className="border px-1.5 py-0.5" style={{ color: "var(--cos-ac)", borderColor: "var(--cos-ac)" }} title="The next ticket a free slot pulls">Next</span> : null}
        {(t.state === "Plan" || t.state === "Ready") && blockedBy(t, s.tickets).length ? (
          <span className="border px-1.5 py-0.5" style={{ color: "var(--fx-needs)", borderColor: "var(--fx-needs)" }} title="Starts when these are Done">
            Blocked by{" "}
            {blockedBy(t, s.tickets).map((id, i) => (
              <span key={id}>
                {i ? ", " : null}
                <button type="button" aria-label={`Show ${id}`} className="underline hover:no-underline" onClick={(e) => { e.stopPropagation(); setHint(showCard(id) ? null : `${id} is ${s.tickets.find((x) => x.id === id)?.state === "Archived" ? "archived" : "not on the board"}`); }}>{id}</button>
              </span>
            ))}
          </span>
        ) : null}
        {hint ? <span className="text-muted-foreground" role="status">{hint}</span> : null}
        {fold && t.drafts?.length ? <button type="button" aria-expanded={fold.open} className="border px-1.5 py-0.5 hover:bg-state-hover" style={{ color: "var(--fx-plan)", borderColor: "var(--fx-plan)" }} onClick={fold.toggle}>{t.drafts.length} draft{t.drafts.length === 1 ? "" : "s"} {fold.open ? "▴" : "▾"}</button> : null}
        <button type="button" aria-expanded={open} aria-label={open ? "Hide card details" : "Show card details"} className="ml-auto px-1 text-muted-foreground hover:text-foreground" onClick={() => setOpen(!open)}>{open ? "▴" : "▾"}</button>
      </div>
      {t.claim ? <div className="fx-bar" title={`${t.claim.station} station`}><i style={{ width: `${({ plan: 33, build: 66, verify: 100 } as const)[t.claim.station]}%` }} /></div> : null}
      {art >= 0 && (t.state === "Done" || t.state === "Archived") ? <OutputLink t={t} i={art} act={act} label={outputLinkLabel(t.outputs[art].kind)} /> : null}
      {t.outputs.length && !(t.state === "Done" && !open) ? (
        <div className="flex min-w-0 flex-wrap items-center gap-1">
          {t.outputs.map((o, i) => (
            <span key={i} className="contents">
              <OutputChip o={o} />
              {o.kind === "commit" ? <button type="button" className="text-[10px] font-medium text-primary hover:underline" onClick={() => act.view(t.id, i)}>View commit</button> : null}
            </span>
          ))}
        </div>
      ) : null}
      {open ? (
        <div className="flex min-w-0 flex-col gap-2 border-t border-border pt-2">
          {t.summary?.bullets.length ? (
            <ul className="ml-4 list-disc space-y-0.5 leading-relaxed text-muted-foreground marker:text-muted-foreground/60">
              {t.summary.bullets.map((b, i) => <li key={i}>{b}</li>)}
            </ul>
          ) : null}
          {t.needs ? <NeedsBlock t={t} n={t.needs} now={now} act={act} /> : null}
          {t.evidence.length ? (
            <div>
              <button type="button" aria-expanded={showEvidence} onClick={() => setShowEvidence(!showEvidence)} className="text-[11px] font-medium hover:underline" style={{ color: evidenceLine(t).startsWith("✓") ? "var(--cos-c-ok)" : "var(--cos-c-bad)" }}>
                {evidenceLine(t)}
              </button>
              {showEvidence ? <ul className="mt-1 space-y-0.5">{t.evidence.map((e) => <EvidenceRow key={e.id} t={t} e={e} />)}</ul> : null}
            </div>
          ) : null}
          {t.outputs.map((o, i) => (o.final ? null : (
            <Button key={i} size="sm" variant="outline" className="w-full" onClick={() => act.mark(t.id, i)}>
              Mark {o.kind} {o.kind === "pr" ? "applied" : o.kind === "jira" ? "posted" : "done"}
            </Button>
          )))}
          {t.handoff || t.outputs.length || t.evidence.length || workers.length ? (
            <div>
              <button type="button" aria-expanded={showHandoff} onClick={() => setShowHandoff(!showHandoff)} className="cos-sec hover:underline">
                {showHandoff ? "▾" : "▸"} Handoff details
              </button>
              {showHandoff ? (
                <div className="mt-1 flex flex-col gap-1.5">
                  <div className="whitespace-pre-wrap break-words text-[11px] leading-relaxed text-muted-foreground">{t.handoff || "No handoff note."}</div>
                  {t.outputs.some((o) => o.kind !== "none") ? <div className="cos-sec">Outputs</div> : null}
                  {t.outputs.map((o, i) => (o.kind === "none" ? null : <OutputLink key={i} t={t} i={i} act={act} label={`${o.kind}: ${o.kind === "commit" ? o.link.slice(0, 7) : o.link.split("/").at(-1)}`} />))}
                  {workers.length ? <div className="cos-sec">Workers</div> : null}
                  {workers.map((w) => (
                    <Button key={w} size="sm" variant="ghost" className="h-auto w-fit px-1 py-0.5 text-[11px]" onClick={() => navigate.toThread(w)}>
                      <Icon name="UserRound" className="size-3" /> Open worker <span className="fx-mono text-muted-foreground">{s.threads[w]?.title ?? w}</span>
                    </Button>
                  ))}
                  {t.evidence.length ? <div className="cos-sec">Evidence</div> : null}
                  {t.evidence.length ? <ul className="space-y-0.5">{t.evidence.map((e) => <EvidenceRow key={e.id} t={t} e={e} />)}</ul> : null}
                </div>
              ) : null}
            </div>
          ) : null}
          {editing && canEdit ? <EditForm t={t} act={act} done={() => setEditing(false)} /> : null}
          <div className="flex flex-wrap gap-1.5">
            {canEdit && !editing ? (
              <Button size="sm" variant="ghost" className="h-auto px-1 py-0.5 text-[11px]" onClick={() => setEditing(true)}>
                <Icon name="Pencil" className="size-3" /> Edit
              </Button>
            ) : null}
            {t.claim && !t.claim.threadId.startsWith("pending-") ? (
              <Button size="sm" variant="ghost" className="h-auto px-1 py-0.5 text-[11px]" onClick={() => navigate.toThread(t.claim!.threadId)}>
                <Icon name="UserRound" className="size-3" /> Open worker
              </Button>
            ) : null}
            {t.state === "Done" || t.state === "Dropped" || t.state === "Archived" ? (
              <Button size="sm" variant="secondary" className="w-full" onClick={() => act.archive(t.id, t.state !== "Archived")}>
                <Icon name="Archive" className="size-3.5" />
                {t.state !== "Archived" ? "Archive" : `Move back to ${archivedFrom(t)}`}
              </Button>
            ) : null}
            {canDispatch ? (
              <Button size="sm" variant="secondary" className="w-full" onClick={() => act.dispatch(t.id)}>
                <Icon name="Play" className="size-3.5" />
                {t.state === "Plan" ? "Start planner now" : t.state === "Ready" ? (t.rework ? "Send back to builder now" : "Start builder now") : "Start verifier now"}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

type Target = { kind: "column"; stages: Stage[]; title: string } | { kind: "repo"; key: string } | { kind: "project"; key: string } | { kind: "ticket"; id: string };
/** The stage a ticket's column maps to; Ready tickets will start Build. Other columns have no setting. */
const stageOf = (t: Ticket): Stage | null => ({ Plan: "plan", Ready: "build", Build: "build", Verify: "verify", Shipping: "ship" } as Record<string, Stage>)[t.state] ?? null;
const SELECT = "min-h-8 w-full rounded-md border border-input bg-background px-2 py-1 text-xs";

/** A ticket's Jira key as a link to the issue, in a new tab. */
const JiraLink = ({ k, className }: { k: string; className?: string }) => (
  <a href={jiraUrl(k)} target="_blank" rel="noreferrer" title={`Open ${k} in Jira`} className={cn("fx-mono shrink-0 bg-secondary px-1.5 text-primary hover:underline", className)} onClick={(e) => e.stopPropagation()}>{k}</a>
);

/** A link to one output: a web link opens in the browser; a file or commit opens the in-board viewer. */
function OutputLink({ t, i, act, label }: { t: Ticket; i: number; act: Actions; label: string }) {
  const o = t.outputs[i];
  const cls = "w-fit max-w-full truncate text-left text-[11px] font-medium text-primary hover:underline";
  if (/^https?:\/\//.test(o.link)) return <a href={o.link} target="_blank" rel="noreferrer" className={cls} onClick={(e) => e.stopPropagation()}>{label} ↗</a>;
  return o.kind === "jira" ? <span className="text-[11px] text-muted-foreground">{label}</span> : <button type="button" className={cls} title={o.link} onClick={() => act.view(t.id, i)}>{label}</button>;
}

/** Side drawer that shows one output: Markdown formatted, other text and commits in monospace. */
function OutputViewer({ id, index, close }: { id: string; index: number; close: () => void }) {
  const rpc = useRpc<typeof rpcContract>();
  const [v, setV] = useState<{ title: string; format: "markdown" | "text"; text: string } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => void rpc.call("output_view", { id, index }).then(setV, (e) => setErr(e instanceof Error ? e.message : String(e))), [rpc, id, index]);
  return (
    <>
      <div className="absolute inset-0 z-40 bg-black/50" onClick={close} />
      <aside role="dialog" aria-label="Output viewer" className="cos-board absolute inset-y-0 right-0 z-50 flex w-[720px] max-w-full flex-col border-l border-border bg-background shadow-xl">
        <div className="flex items-start gap-2 border-b border-border px-4 py-3">
          <div className="min-w-0">
            <div className="cos-sec">{id} output</div>
            <h3 className="truncate text-base font-semibold">{v?.title ?? (err ? "Cannot open" : "Loading…")}</h3>
          </div>
          <Button size="sm" variant="ghost" className="ml-auto" aria-label="Close" onClick={close}><Icon name="X" className="size-4" /></Button>
        </div>
        <div className="min-h-0 flex-1 overflow-auto px-4 py-3">
          {err !== null ? <p role="alert" className="whitespace-pre-wrap text-sm text-destructive">{err}</p>
            : v === null ? null
            : v.format === "markdown" ? <Markdown content={v.text} />
            : <pre className="whitespace-pre text-[11px] leading-snug">{v.text}</pre>}
        </div>
      </aside>
    </>
  );
}

/** Side drawer: per-stage model and effort for a column, repo, project or ticket. Blank means inherit. The board, the Foreman or the CoS may edit it (set_model). */
function SettingsDrawer({ s, target, rpc, report, refetch, close }: { s: FactoryState; target: Target; rpc: ReturnType<typeof useRpc<typeof rpcContract>>; report: (e: unknown) => void; refetch: () => void; close: () => void }) {
  const t = target.kind === "ticket" ? s.tickets.find((x) => x.id === target.id) : undefined;
  const own = (st: Stage) => (target.kind === "column" ? s.models.column[st] : target.kind === "repo" ? s.models.repos[target.key]?.[st] : target.kind === "project" ? s.models.projects[target.key]?.[st] : t?.models?.[st]) ?? {};
  const stages = target.kind === "column" ? target.stages : STAGES;
  const scope = target.kind;
  const key = target.kind === "column" ? "" : target.kind === "ticket" ? target.id : target.key;
  const title = target.kind === "column" ? target.title : target.kind === "ticket" ? `${target.id} ${t?.title ?? ""}` : target.key;
  const set = (stage: Stage, field: "model" | "effort", value: string) => void rpc.call("set_model", { scope, key, stage, field, value: value === "" ? null : value }).then(refetch, report);
  return (
    <>
      <div className="absolute inset-0 z-40 bg-black/50" onClick={close} />
      <aside role="dialog" aria-label="Model and effort" className="cos-board absolute inset-y-0 right-0 z-50 flex w-[420px] max-w-full flex-col border-l border-border bg-background shadow-xl">
        <div className="flex items-start gap-2 border-b border-border px-4 py-3">
          <div className="min-w-0">
            <div className="cos-sec">{scope === "column" ? "Column defaults" : `${scope} defaults`}</div>
            <h3 className="truncate text-base font-semibold">{title}</h3>
          </div>
          <Button size="sm" variant="ghost" className="ml-auto" aria-label="Close" onClick={close}><Icon name="X" className="size-4" /></Button>
        </div>
        <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-4 py-3">
          <div className="grid grid-cols-[64px_minmax(0,1.3fr)_minmax(0,1fr)] gap-2 text-[11px] text-muted-foreground"><span>Stage</span><span>Model</span><span>Effort</span></div>
          {stages.map((st) => {
            const o = own(st);
            const r = t ? resolve(s.models, t, st) : null;
            return (
              <div key={st} className="flex flex-col gap-1 border-t border-border pt-2">
                <div className="grid grid-cols-[64px_minmax(0,1.3fr)_minmax(0,1fr)] items-center gap-2">
                  <span className="text-sm font-semibold">{STAGE_LABEL[st]}</span>
                  <select aria-label={`${STAGE_LABEL[st]} model`} className={SELECT} value={o.model ?? ""} onChange={(e) => set(st, "model", e.target.value)}>
                    {scope === "column" ? null : <option value="">Inherit</option>}
                    {MODELS.map((m) => <option key={m} value={m}>{modelLabel(m)}</option>)}
                  </select>
                  <select aria-label={`${STAGE_LABEL[st]} effort`} className={SELECT} value={o.effort ?? ""} onChange={(e) => set(st, "effort", e.target.value)}>
                    {scope === "column" ? null : <option value="">Inherit</option>}
                    {EFFORTS.map((x) => <option key={x} value={x}>{x}</option>)}
                  </select>
                </div>
                {r ? <span className="pl-[72px] text-[11px] text-muted-foreground">{chip(r)} · model from {r.from.model}, effort from {r.from.effort}</span> : null}
              </div>
            );
          })}
          <div className="mt-2 flex flex-col gap-1">
            <span className="cos-sec">Which setting wins</span>
            <div className="flex flex-wrap items-center gap-1 text-[11px]">
              {["ticket", "project", "repo", "column"].map((l, i) => (
                <span key={l} className="flex items-center gap-1">
                  {i ? <span className="text-muted-foreground">›</span> : null}
                  <span className={cn("rounded px-1.5 py-0.5", l === scope ? "bg-primary font-medium text-primary-foreground" : "border border-border text-muted-foreground")}>{l}</span>
                </span>
              ))}
            </div>
          </div>
        </div>
        <div className="flex justify-end border-t border-border px-4 py-3"><Button size="sm" onClick={close}>Done</Button></div>
      </aside>
    </>
  );
}

/** Footer: one chip group per repo tag with its project tags and ticket counts. A square marks custom defaults. */
function ReposStrip({ s, open }: { s: FactoryState; open: (t: Target) => void }) {
  const live = s.tickets.filter((t) => t.state !== "Archived" && t.state !== "Dropped");
  const repos = [...new Set(live.map(repoTagOf))].sort();
  const mark = <i title="Has custom defaults" className="inline-block size-1.5 shrink-0" style={{ background: "var(--fx-build)" }} />;
  const chip = "flex items-center gap-1.5 whitespace-nowrap px-2.5 py-1.5 hover:bg-[#2b2d42]";
  return (
    <footer className="-mx-3 mt-2 flex shrink-0 items-center gap-3 border-t border-border bg-[#1a1c2b] px-3 py-2 md:-mx-5 md:px-5">
      <span className="fx-label shrink-0 text-muted-foreground">Repos &amp; projects</span>
      <button type="button" className="fx-mono shrink-0 border border-[#4a4d66] bg-[#2b2d42] px-2.5 py-1.5 text-[11px] font-bold" onClick={() => open({ kind: "column", stages: [...STAGES], title: "All columns" })}>Column defaults</button>
      <div className="flex min-w-0 flex-1 items-center gap-2 overflow-x-auto">
        {repos.map((r) => {
          const projects = [...new Set(live.filter((t) => repoTagOf(t) === r && t.projectTag).map((t) => t.projectTag!))].sort();
          return (
            <span key={r} className="inline-flex shrink-0 items-stretch border border-[#4a4d66] text-xs">
              <button type="button" className={chip} onClick={() => open({ kind: "repo", key: r })}>
                <Icon name="Folder" className="size-3" />{r}<span className="text-muted-foreground">{live.filter((t) => repoTagOf(t) === r).length}</span>{s.models.repos[r] ? mark : null}
              </button>
              {projects.map((p) => (
                <button key={p} type="button" className={cn(chip, "border-l border-[#4a4d66]")} onClick={() => open({ kind: "project", key: projectKey(r, p) })}>
                  {p}<span className="text-muted-foreground">{live.filter((t) => repoTagOf(t) === r && t.projectTag === p).length}</span>{s.models.projects[projectKey(r, p)] ? mark : null}
                </button>
              ))}
            </span>
          );
        })}
      </div>
      <span className="hidden shrink-0 text-[11px] text-muted-foreground md:block">Found in {live.length} tickets · {mark} custom defaults</span>
    </footer>
  );
}

/** Small panel under a column header: the column's default model and effort (the settings ticket's rpc). */
function ColumnPanel({ s, stage, rpc, report, refetch }: { s: FactoryState; stage: Stage; rpc: ReturnType<typeof useRpc<typeof rpcContract>>; report: (e: unknown) => void; refetch: () => void }) {
  const cur = s.models.column[stage];
  const set = (field: "model" | "effort", value: string) => void rpc.call("set_model", { scope: "column", key: "", stage, field, value }).then(refetch, report);
  return (
    <div role="group" aria-label={`${STAGE_LABEL[stage]} column settings`} className="flex flex-col gap-1 border border-input bg-background p-2 text-[11px]">
      <span className="fx-label text-muted-foreground">Default model</span>
      <select aria-label="Default model" className={SELECT} value={cur.model} onChange={(e) => set("model", e.target.value)}>{MODELS.map((m) => <option key={m} value={m}>{modelLabel(m)}</option>)}</select>
      <select aria-label="Default effort" className={SELECT} value={cur.effort} onChange={(e) => set("effort", e.target.value)}>{EFFORTS.map((x) => <option key={x} value={x}>{x}</option>)}</select>
    </div>
  );
}

/** A Plan ticket's drafts as child cards in chain order, each with Mark ready (board RPC mark_ready with a key). */
function DraftCards({ plan, openDraft, rpc, report, refetch }: { plan: Ticket; openDraft: (planId: string, key: string) => void; rpc: Rpc; report: (e: unknown) => void; refetch: () => void }) {
  const drafts = plan.drafts ?? [];
  const keys = new Set(drafts.map((d) => d.key));
  const [busy, setBusy] = useState<string | null>(null);
  const order = draftGraph(drafts).nodes;
  return (
    <div role="list" aria-label={`${plan.id} drafts`} className="ml-3 flex min-w-0 shrink-0 flex-col gap-2 border-l border-dashed pl-2" style={{ borderColor: "var(--fx-plan)" }}>
      {order.map((n, i) => {
        const d = drafts.find((x) => x.key === n.key)!;
        const deps = d.dependsOn ?? [];
        const dep = deps.find((k) => keys.has(k));
        const mark = () => { setBusy(d.key); rpc.call("mark_ready", { id: plan.id, key: d.key }).then(refetch, report).finally(() => setBusy(null)); };
        return (
          <div key={d.key} role="listitem" tabIndex={0} aria-label={`Draft ${i + 1} of ${order.length}: ${d.title}`} onClick={() => openDraft(plan.id, d.key)} onKeyDown={(e) => { if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); openDraft(plan.id, d.key); } }}
            className="cos-card relative flex min-w-0 cursor-pointer flex-col gap-1 border border-dashed bg-card p-2 text-xs hover:border-ring" style={{ borderColor: "var(--fx-plan)" }}>
            <span className="flex min-w-0 flex-wrap items-center gap-1.5">
              <span className="fx-tag shrink-0" style={{ color: "var(--fx-plan)", borderColor: "var(--fx-plan)" }}>Draft</span>
              <span className="fx-mono shrink-0 text-[11px] text-muted-foreground">{i + 1}/{order.length}</span>
              <span className="fx-tag shrink-0">{d.kind}</span>
            </span>
            <span className="fx-title break-words" style={{ color: "var(--cos-ac)" }}>{d.title}</span>
            {deps.length ? <span className="fx-mono break-words text-[10px] text-muted-foreground">after: {deps.join(", ")}</span> : null}
            <button type="button" disabled={!!dep || busy === d.key} title={dep ? `Mark ${dep} ready first` : `Make ${d.key} a Ready ticket`} className="w-fit border px-1.5 py-0.5 text-[10px] font-semibold hover:bg-state-hover disabled:cursor-not-allowed disabled:opacity-50" style={{ color: "var(--fx-plan)", borderColor: "var(--fx-plan)" }} onClick={(e) => { e.stopPropagation(); mark(); }}>
              {busy === d.key ? "Marking…" : "Mark ready"}
            </button>
          </div>
        );
      })}
    </div>
  );
}

// Each column scrolls on its own; narrow screens scroll the row sideways.
function BoardView({ s, now, act, showArchived, openTicket, openDraft, rpc, report, refetch }: { s: FactoryState; now: number; act: Actions; showArchived: boolean; openTicket: (id: string) => void; openDraft: (planId: string, key: string) => void; rpc: ReturnType<typeof useRpc<typeof rpcContract>>; report: (e: unknown) => void; refetch: () => void }) {
  const [panel, setPanel] = useState<string | null>(null);
  const [folded, setFolded] = useState<Set<string>>(new Set()); // Plan ids with drafts hidden; unfolded by default
  const fold = (id: string) => ({ open: !folded.has(id), toggle: () => setFolded((f) => { const n = new Set(f); if (!n.delete(id)) n.add(id); return n; }) });
  return (
    <div className="cos-board flex h-full min-h-0 snap-x snap-mandatory items-stretch gap-2 overflow-x-auto overflow-y-hidden p-2">
      <style>{BOARD_CSS}</style>
      {(showArchived ? [...COLUMNS, "Archived" as const] : COLUMNS).map((col) => {
        const items = s.tickets.filter((t) => t.state === col || (col === "Done" && t.state === "Dropped")); // Dropped shows greyed under Done
        if (col === "Done") items.sort((a, b) => (stampAt(b) ?? 0) - (stampAt(a) ?? 0)); // newest first
        const count = col === "Needs human" ? `${items.length}/${s.limits.needs}` : String(items.length);
        const st = COL_STAGE[col];
        return (
          <section key={col} aria-label={col} style={colAccent(col)} className={cn("fx-col relative flex min-h-0 shrink-0 snap-start flex-col gap-2 border border-border bg-background/60 p-2", "min-w-[150px] flex-1 basis-0", col === "Plan" && "border-dashed")}>
            <Corners />
            <h2 className={"flex shrink-0 items-center gap-2 px-1"} style={{ color: "var(--cos-ac)" }}>
              <span className={"fx-label"}>{col}</span>
              <span className="fx-count">{count}</span>
              {st ? (
                <button type="button" aria-label={`${col} column settings`} aria-expanded={panel === col} className="ml-auto p-1 text-muted-foreground hover:text-foreground" onClick={() => setPanel(panel === col ? null : col)}>
                  <Icon name="SlidersHorizontal" className="size-3.5" />
                </button>
              ) : null}
            </h2>
            <div className="flex shrink-0 flex-wrap items-center gap-1 px-1 text-[11px] text-muted-foreground">
              {st ? <span className="fx-tag text-foreground">{chip(s.models.column[st])}</span> : HINT[col] ? <span>{HINT[col]}</span> : null}
              {col === "Plan" ? <span className="border border-dashed px-1.5 text-[10px]" style={{ color: "var(--cos-ac)", borderColor: "var(--cos-ac)" }}>Outside pool</span> : null}
            </div>
            {st && panel === col ? <ColumnPanel s={s} stage={st} rpc={rpc} report={report} refetch={refetch} /> : null}
            <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overflow-x-hidden px-1.5 py-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
              {items.map((t) => col === "Plan" && t.drafts?.length ? (
                <Fragment key={t.id}>
                  <TicketCard t={t} s={s} now={now} act={act} openTicket={openTicket} fold={fold(t.id)} />
                  {fold(t.id).open ? <DraftCards plan={t} openDraft={openDraft} rpc={rpc} report={report} refetch={refetch} /> : null}
                </Fragment>
              ) : <TicketCard key={t.id} t={t} s={s} now={now} act={act} openTicket={openTicket} />)}
            </div>
          </section>
        );
      })}
    </div>
  );
}

type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;
const LANES = [
  { col: "Build", label: "Building", stage: "build" as Stage, noun: "agent" },
  { col: "Verify", label: "Verifying", stage: "verify" as Stage, noun: "agent" },
  { col: "Shipping", label: "Shipping", stage: "ship" as Stage, noun: "agent" },
  { col: "Needs human", label: "Waiting on you", stage: null, noun: "agent" },
] as const;

/** One worker: ticket, current step (last log line), time spent, model and effort. Never time left. */
function AgentCard({ t, s, now, col }: { t: Ticket; s: FactoryState; now: number; col: string }) {
  const navigate = useBbNavigate();
  const v = villagerState(t, s, now);
  const stage = stageOf(t);
  const threadId = t.claim?.threadId ?? "";
  const step = t.log.at(-1)?.text.replace(/\s*thr_\w+/g, "") || headline(t, s); // no thread ids on the board
  const spent = t.claim ? `${v === "waiting" ? "holding slot" : v === "stuck" ? "stuck" : "working"} ${ago(now - t.claim.since)}` : "no worker";
  return (
    <div className={cn("cos-card relative flex min-w-0 flex-col gap-1.5 border border-border bg-card p-3 text-xs", v === "stuck" && "border-destructive")} style={colAccent(col)}>
      <Corners />
      <div className="flex min-w-0 gap-2">
        <span className="relative grid size-10 shrink-0 place-items-center border" style={{ borderColor: "var(--cos-ac)", color: "var(--cos-ac)" }} aria-hidden>
          <Icon name="Bot" className="size-5" />
          {v === "waiting" ? <i className="absolute -right-1.5 -top-1.5 grid size-3.5 place-items-center text-[9px] font-bold not-italic text-black" style={{ background: "var(--fx-needs)" }}>?</i> : null}
        </span>
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex flex-wrap items-center gap-x-2">
            <span className="fx-mono whitespace-nowrap text-[11px] text-muted-foreground">{t.id}</span>
            <span className="fx-tag">{t.claim?.station ?? t.kind ?? "code"}</span>
            <span className="flex-1" />
            <span className="fx-mono whitespace-nowrap text-[10px]" style={{ color: v === "stuck" ? "var(--cos-c-bad)" : "var(--cos-ac)" }}>{spent}</span>
          </div>
          <button type="button" disabled={!threadId || threadId.startsWith("pending-")} onClick={() => navigate.toThread(threadId)} className="fx-title truncate text-left" style={{ color: "var(--cos-ac)" }} title={t.title}>{t.title}</button>
        </div>
      </div>
      <div className="line-clamp-2 text-foreground" title={step}>{step}</div>
      {t.claim ? <div className="fx-bar"><i style={{ width: `${({ plan: 33, build: 66, verify: 100 } as const)[t.claim.station]}%` }} /></div> : null}
      <div className="fx-mono text-[10px] text-muted-foreground">{stage ? chip(resolve(s.models, t, stage)) : "no model · holds slot"} · {repoTagOf(t)}</div>
    </div>
  );
}

/** The one Shipping agent: read-only, outside the pool. Lists what it watches and flags only failures and new comments. */
function ShipperCard({ s, now }: { s: FactoryState; now: number }) {
  const watched = s.tickets.filter((t) => t.state === "Shipping" || (t.state === "Needs human" && t.needs?.from === "Shipping"));
  const prOf = (t: Ticket) => t.outputs.find((o) => o.kind === "pr");
  return (
    <div className="cos-card relative flex min-w-0 flex-col gap-1.5 border border-border bg-card p-3 text-xs" style={colAccent("Shipping")}>
      <Corners />
      <div className="flex flex-wrap items-center gap-x-2">
        <span className="fx-mono whitespace-nowrap text-[11px] text-muted-foreground">watcher</span>
        <span className="fx-tag">read-only</span>
        <span className="flex-1" />
        <span className="fx-mono whitespace-nowrap text-[10px]" style={{ color: "var(--cos-ac)" }}>watching {ago(now - s.shipper.since)}</span>
      </div>
      <div className="fx-title" style={{ color: "var(--cos-ac)" }}>Shipping agent</div>
      <div className="text-foreground">{watched.length ? `Watches ${watched.length} ticket${watched.length === 1 ? "" : "s"}. Flags CI failures and new comments only.` : "Nothing in Shipping to watch."}</div>
      <ul className="flex flex-col gap-1">
        {watched.map((t) => {
          const o = prOf(t);
          const m = o ? PR.exec(o.link) : null;
          const bad = t.state === "Needs human" || o?.checks === "failing";
          return (
            <li key={t.id} className="flex min-w-0 items-center gap-1.5">
              <span className="fx-mono shrink-0 text-[10px] text-muted-foreground">{t.id}</span>
              <span className="min-w-0 flex-1 truncate" title={t.title}>{t.title}</span>
              <span className="fx-tag shrink-0" style={bad ? { color: "var(--cos-c-bad)", borderColor: "var(--cos-c-bad)" } : undefined}>{bad ? "flagged" : m ? `#${m[2]}${o?.checks === "passing" ? " ✓" : ""}` : t.outputs[0]?.kind ?? "-"}</span>
            </li>
          );
        })}
      </ul>
      <div className="fx-bar"><i style={{ width: "100%" }} /></div>
      <div className="fx-mono text-[10px] text-muted-foreground">{chip(s.models.column.ship)} · outside pool · {s.shipper.polledAt ? `last read ${ago(now - s.shipper.polledAt)} ago` : "no read yet"}</div>
    </div>
  );
}

// Floor: Ready stack, one lane per station with a card per worker, Shipped stack. Pool size: board, Foreman or CoS only (the rpc checks).
function FloorView({ s, now, rpc, report, refetch }: { s: FactoryState; now: number; rpc: Rpc; report: (e: unknown) => void; refetch: () => void }) {
  const [panel, setPanel] = useState<string | null>(null);
  const ready = s.tickets.filter((t) => t.state === "Ready");
  const done = s.tickets.filter((t) => t.state === "Done").sort((a, b) => (stampAt(b) ?? 0) - (stampAt(a) ?? 0));
  const next = s.tickets.find((t) => t.id === s.nextPull.id);
  const last = done[0];
  const { pool, active } = s.limits;
  const setPool = (n: number) => { if (n >= 1 && n <= 50) void rpc.call("set_pool", { size: n }).then(refetch, report); };
  const stack = (label: string, count: number, col: string, body: ReactNode) => (
    <div className="flex min-w-0 shrink-0 flex-col gap-2 md:w-[200px] md:shrink-0" style={colAccent(col)}>
      <div className="flex items-baseline justify-between"><span className="fx-label" style={{ color: "var(--cos-ac)" }}>{label}</span><span className="fx-head text-2xl font-bold" style={{ fontFamily: "var(--fx-head)", color: "var(--cos-ac)" }}>{count}</span></div>
      <div className="cos-card relative flex min-h-[150px] flex-col gap-1.5 border bg-card p-3 text-xs" style={{ borderColor: "var(--cos-ac)", boxShadow: "4px 4px 0 -1px var(--background), 4px 4px 0 0 var(--cos-ac), 8px 8px 0 -1px var(--background), 8px 8px 0 0 var(--cos-ac)" }}>
        <Corners />{body}
      </div>
    </div>
  );
  return (
    <div className="cos-board flex flex-col gap-3 p-2" aria-label="Floor">
      <style>{BOARD_CSS}</style>
      <div className="flex flex-wrap items-baseline gap-3">
        <h2 className="text-xl font-bold" style={{ fontFamily: "var(--fx-head)" }}>Floor</h2>
        <span className="text-xs text-muted-foreground">{pool} slots · {active} working</span>
        <span className="flex-1" />
        <span className="flex items-center gap-1" aria-hidden>{Array.from({ length: Math.min(pool, 12) }, (_, i) => <i key={i} className="block h-3 w-3" style={{ background: i < active ? "var(--fx-build)" : "var(--border)" }} />)}</span>
        <span className="text-xs text-muted-foreground">Agents in parallel</span>
        <span role="group" aria-label="Agents in parallel" className="inline-flex items-center border border-input">
          <button type="button" aria-label="Fewer agents" disabled={pool <= 1} className="px-3 py-1 hover:bg-state-hover disabled:opacity-40" onClick={() => setPool(pool - 1)}>−</button>
          <span className="fx-mono min-w-8 px-2 text-center text-sm font-bold" aria-live="polite">{pool}</span>
          <button type="button" aria-label="More agents" disabled={pool >= 50} className="px-3 py-1 hover:bg-state-hover disabled:opacity-40" onClick={() => setPool(pool + 1)}>+</button>
        </span>
      </div>
      <div className="flex flex-col gap-4 md:flex-row md:items-start">
        {stack("Ready stack", ready.length, "Ready", next ? (
          <>
            <div className="fx-label text-[10px] text-muted-foreground">Next pull <span className="fx-mono float-right">{next.id}</span></div>
            <div className="fx-title text-lg" style={{ color: "var(--cos-ac)" }}>{next.title}</div>
            <span className="fx-tag w-fit">{repoTagOf(next)}</span>
            <div className="mt-auto text-muted-foreground">{s.nextPull.why}</div>
          </>
        ) : <div className="m-auto text-muted-foreground">{s.nextPull.why}</div>)}
        <div className="grid min-w-0 flex-1 grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-4">
          {LANES.map((l) => {
            const items = l.col === "Shipping" ? [] : s.tickets.filter((t) => t.state === l.col && t.claim !== null);
            const agents = l.col === "Shipping" ? 1 : items.length;
            // Shipping says "1 · N watched": the full noun overflows a ~185px lane (F-69).
            const count = l.col === "Shipping" ? `${agents} · ${s.tickets.filter((t) => t.state === "Shipping" || (t.state === "Needs human" && t.needs?.from === "Shipping")).length} watched` : `${agents} ${l.noun}${agents === 1 ? "" : "s"}`;
            return (
              <section key={l.col} aria-label={l.label} style={colAccent(l.col)} className="fx-col relative flex min-w-0 flex-col gap-2 border border-border bg-background/60 p-2">
                <Corners />
                <h3 className="flex items-center gap-x-1.5 whitespace-nowrap px-1" style={{ color: "var(--cos-ac)" }}>
                  <span className="inline-block h-2.5 w-2.5 shrink-0" style={{ background: "var(--cos-ac)" }} />
                  <span className="fx-title text-base">{l.label}</span>
                  <span className="text-[10px] text-muted-foreground">{count}</span>
                </h3>
                <div className="flex items-center px-1">
                  <span className="fx-tag text-[11px] text-foreground">{l.stage ? chip(s.models.column[l.stage]) : "No model · holds slot"}</span>
                  {l.stage ? (
                    <button type="button" aria-label={`${l.label} lane settings`} aria-expanded={panel === l.col} className="ml-auto p-1 text-muted-foreground hover:text-foreground" onClick={() => setPanel(panel === l.col ? null : l.col)}>
                      <Icon name="SlidersHorizontal" className="size-3.5" />
                    </button>
                  ) : null}
                </div>
                {l.stage && panel === l.col ? <ColumnPanel s={s} stage={l.stage} rpc={rpc} report={report} refetch={refetch} /> : null}
                <div className="flex flex-col gap-3 p-1">
                  {l.col === "Shipping" ? <ShipperCard s={s} now={now} /> : items.length ? items.map((t) => <AgentCard key={t.id} t={t} s={s} now={now} col={l.col} />) : <span className="px-1 text-[11px] text-muted-foreground">No agents</span>}
                </div>
              </section>
            );
          })}
        </div>
        {stack("Shipped", done.length, "Done", last ? (
          <>
            <div className="fx-label text-[10px] text-muted-foreground">Latest <span className="fx-mono float-right">{last.id}</span></div>
            <div className="fx-title text-lg" style={{ color: "var(--cos-ac)" }}>{last.title}</div>
            {commitOf(last) ? <span className="fx-tag mt-auto w-fit" style={{ color: "var(--cos-ac)" }}>commit · {commitOf(last)}</span> : null}
          </>
        ) : <div className="m-auto text-muted-foreground">Nothing shipped</div>)}
      </div>
    </div>
  );
}


/** Ready queue order, as nextDispatches takes it: rework first, then board order. */
const queuePos = (t: Ticket, s: FactoryState) => s.tickets.filter((x) => x.state === "Ready").sort((a, b) => Number(b.rework) - Number(a.rework)).indexOf(t) + 1;
const WIN_STAGES = ["build", "verify", "ship"] as const;
const WIN_SELECT = "min-h-9 w-full border border-input bg-background px-2 text-xs";

/** The large ticket window (a full-screen sheet on a phone). Left: details, model per stage, same-plan tickets. Right: agent panel (later tickets). */
const BY_VAR: Record<ChangeBy, string> = { board: "needs", CoS: "needs", human: "needs", planner: "plan", worker: "build", Foreman: "verify", foreman: "verify" };
const FIELD_LABEL: Record<ChangeField, string> = { title: "Title", description: "Description", acceptance: "Criteria", dependsOn: "Depends on", models: "Model", design: "Design doc" };
const when = (at: number) => new Date(at).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

/** The criteria version Verify checked, next to its verdict; flags criteria that changed after it started. */
function VerifyBadge({ v, now }: { v: NonNullable<Ticket["verify"]>; now: number }) {
  const color = v.verdict === "passed" ? "var(--fx-done)" : v.verdict === "rejected" ? "var(--cos-c-bad)" : "var(--fx-verify)";
  return (
    <span className="text-[11px]" title={`Verify started ${when(v.at)}`}>
      <span style={{ color }}>Verify {v.verdict ?? "checking"}</span>
      <span className="text-muted-foreground"> · checked v{v.version}</span>
      {v.version !== now ? <span style={{ color: "var(--fx-needs)" }}> · criteria changed since</span> : null}
    </span>
  );
}

/** Who changed title, description, criteria, dependencies or models, newest first. Criteria rows carry their version. */
function History({ t, sec }: { t: Ticket; sec: string }) {
  let v = 1;
  const rows = (t.history ?? []).map((h) => ({ ...h, v: h.field === "acceptance" ? ++v : null })).reverse();
  const flat = (x: string) => x.replace(/\n+/g, " · ") || "none";
  return (
    <section className="flex flex-col">
      <h3 className={cn(sec, "border-b border-border pb-2")}>History <span className="ml-1 normal-case tracking-normal text-muted-foreground">{rows.length} change{rows.length === 1 ? "" : "s"}</span></h3>
      <ol className="flex flex-col">
        {rows.map((h, i) => (
          <li key={i} className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 border-b border-border px-2 py-2 text-[12px] md:flex-nowrap">
            <span className="fx-mono w-28 shrink-0 text-[11px] text-muted-foreground">{when(h.at)}</span>
            <span className={cn("shrink-0 font-semibold", h.approvedBy ? "w-40" : "w-14")} style={{ color: `var(--fx-${BY_VAR[h.by]})` }}>{h.by}{h.approvedBy ? <span className="font-normal text-muted-foreground"> (approved by {h.approvedBy})</span> : null}</span>
            <span className="w-24 shrink-0 text-muted-foreground">{FIELD_LABEL[h.field]}{h.v ? ` v${h.v}` : ""}</span>
            <span className="flex w-full min-w-0 items-baseline gap-1.5 md:w-auto md:flex-1" title={`${h.before}\n→\n${h.after}`}>
              <span className="min-w-0 max-w-[45%] shrink-0 truncate text-muted-foreground line-through">{flat(h.before)}</span>
              <span aria-label="changed to" className="shrink-0 text-muted-foreground">→</span>
              <span className="min-w-0 flex-1 truncate">{flat(h.after)}</span>
            </span>
          </li>
        ))}
      </ol>
    </section>
  );
}

const liveThread = (id: string | null | undefined) => (id && !id.startsWith("pending-") ? id : null);

/** Right side of the ticket window: chat with the claim holder, or the planner (tab), or the Shipping agent's status. Sends go through the chat RPC, which logs them on the ticket. */
/** A chat timeline that opens at the newest message and follows new ones while the user stays near the bottom. */
function StickyTimeline({ threadId }: { threadId: string }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = box.current;
    const inner = el?.firstElementChild;
    if (!el || !inner) return;
    let stick = true;
    const onScroll = () => { stick = el.scrollHeight - el.scrollTop - el.clientHeight < 80; };
    const ro = new ResizeObserver(() => { if (stick) el.scrollTop = el.scrollHeight; });
    el.addEventListener("scroll", onScroll);
    ro.observe(inner);
    return () => { ro.disconnect(); el.removeEventListener("scroll", onScroll); };
  }, []);
  return (
    <div ref={box} className="min-h-[240px] flex-1 overflow-y-auto md:min-h-0">
      <div><ThreadChat threadId={threadId} variant="timeline" layout="document" /></div>
    </div>
  );
}

const DRAFT_ASK = "Draft the items for this plan now with `bb factory draft`. I will review them on the board.";
const PROMPTS = ["Split this into smaller tickets", "Why this approach?", "Tighten the acceptance criteria"];
const PART_LABEL = { title: "title", body: "description", acceptance: "criteria", dependsOn: "depends on", design: "design doc" } as const;
const lines = (v: unknown) => (Array.isArray(v) ? v : String(v ?? "").split("\n")).filter((x) => x !== "");

/** A planner's edit proposal: a diff per ticket (siblings too). Apply changes all parts or none; the server refuses a cycle or a held ticket. */
function ProposalCard({ p, plan, s, current, rpc, report, refetch }: { p: Proposal; plan: Ticket; s: FactoryState; current: string; rpc: Rpc; report: (e: unknown) => void; refetch: () => void }) {
  const [busy, setBusy] = useState(false);
  const act = (apply: boolean) => { setBusy(true); rpc.call("proposal", { id: plan.id, proposalId: p.id, apply }).then(refetch, report).finally(() => setBusy(false)); };
  return (
    <div className="flex flex-col gap-2 border border-dashed p-3 text-[12px]" style={{ borderColor: "var(--fx-plan)" }} aria-label={`Proposed edit ${p.id}`}>
      <span className="fx-label text-[10px]" style={{ color: "var(--fx-plan)" }}>Proposed edit · {p.id}{p.parts.length > 1 ? ` · ${p.parts.length} tickets` : ""}</span>
      {p.note ? <p>{p.note}</p> : null}
      {p.parts.map((part) => {
        const t = s.tickets.find((x) => x.id === part.id);
        return (
          <div key={part.id} className="flex flex-col gap-1 border-t border-border pt-2">
            <span className="flex min-w-0 gap-2"><span className="fx-mono text-muted-foreground">{part.id}</span><span className="min-w-0 flex-1 truncate">{t?.title}</span><span className="shrink-0 text-muted-foreground">{part.id === current ? "This ticket" : "Sibling"}</span></span>
            {(Object.keys(PART_LABEL) as (keyof typeof PART_LABEL)[]).filter((k) => part[k] !== undefined).map((k) => {
              const before = lines(t?.[k]);
              const after = lines(part[k]);
              return (
                <div key={k} className="fx-mono flex flex-col text-[11px] leading-relaxed">
                  <span className="text-muted-foreground">{PART_LABEL[k]}</span>
                  {before.filter((x) => !after.includes(x)).map((x, i) => <span key={`-${i}`} className="break-words" style={{ color: "var(--cos-c-bad)" }}>- {x}</span>)}
                  {after.filter((x) => !before.includes(x)).map((x, i) => <span key={`+${i}`} className="break-words" style={{ color: "var(--fx-done)" }}>+ {x}</span>)}
                  {after.length === 0 ? <span className="text-muted-foreground">(now empty)</span> : before.every((x) => after.includes(x)) && after.every((x) => before.includes(x)) ? <span className="text-muted-foreground">(order only)</span> : null}
                </div>
              );
            })}
          </div>
        );
      })}
      <div className="flex items-center gap-3 pt-1">
        <Button size="sm" variant="outline" className="rounded-none" style={{ borderColor: "var(--fx-plan)", color: "var(--fx-plan)" }} disabled={busy} onClick={() => act(true)}>Apply</Button>
        <button type="button" className="text-[11px] font-semibold text-muted-foreground hover:text-foreground disabled:opacity-50" disabled={busy} onClick={() => act(false)}>Dismiss</button>
      </div>
    </div>
  );
}

function AgentPanel({ t, s, plan, act, rpc, report, refetch }: { t: Ticket; s: FactoryState; plan: Ticket | undefined; act: Actions; rpc: Rpc; report: (e: unknown) => void; refetch: () => void }) {
  const worker = liveThread(t.claim?.threadId) ? t.claim : null;
  // The server is the authority (chatTargets); this mirrors it so the tab only shows when the send can work.
  const planner = liveThread(t.plannerThreadId) ?? (plan?.state === "Plan" ? liveThread(plan.plannerThreadId) : null);
  // An archived planner still shows its chat, read-only.
  const plannerAny = planner ?? liveThread(t.plannerThreadId ?? plan?.plannerThreadId);
  const [tab, setTab] = useState<"worker" | "planner">(worker || !plannerAny ? "worker" : "planner");
  const input = useRef<HTMLInputElement>(null);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const view = worker && plannerAny ? tab : worker ? "worker" : plannerAny ? "planner" : null;
  const to = view === "planner" ? (planner ? "planner" : null) : view;
  const showPlanner = view === "planner" ? plannerAny : null;
  const threadId = to === "worker" ? worker!.threadId : showPlanner;
  const owner = t.state === "Plan" ? t : plan;
  const proposals = showPlanner && owner ? (owner.proposals ?? []).filter((p) => owner === t || p.parts.some((x) => x.id === t.id)) : [];
  const shipping = to === null && !showPlanner && t.state === "Shipping";
  const now = Date.now();
  const station = worker?.station;
  const post = (msg: string, after?: () => void) => {
    if (to === null || !msg.trim()) return;
    setSending(true);
    rpc.call("chat", { id: t.id, to, text: msg }).then(() => { after?.(); refetch(); }, report).finally(() => setSending(false));
  };
  const send = (e: FormEvent) => { e.preventDefault(); post(text, () => setText("")); };
  const status = threadId ? s.threads[threadId]?.status ?? "starting" : null;
  const head = to === "worker" && station
    ? { name: `${STAGE_LABEL[station]} worker`, color: `var(--fx-${station})`, sub: `${chip(resolve(s.models, t, station))} · ${status} · holds the ticket for ${ago(now - worker!.since)}` }
    : showPlanner
      ? {
          name: "Planner", color: "var(--fx-plan)",
          sub: status === "archived" || !planner ? "Archived" : `Alive · ${t.state === "Plan" ? "plans this ticket" : `wrote this ticket ${ago(now - (t.log[0]?.at ?? now))} ago`} · holds the ${owner?.id ?? t.id} context`,
        }
      : shipping
        ? { name: "Shipping agent", color: "var(--fx-ship)", sub: `${chip(s.models.column.ship)} · read-only · ${s.shipper.polledAt ? `last read ${ago(now - s.shipper.polledAt)} ago` : "no read yet"}` }
        : { name: "No agent", color: "var(--muted-foreground)", sub: "Nothing holds this ticket now." };
  return (
    <aside aria-label="Agent panel" className="flex min-h-[420px] min-w-0 flex-col border-t border-border bg-background/40 md:min-h-0 md:border-t-0">
      <div className="flex shrink-0 items-center gap-3 border-b border-border px-4 py-3">
        <span className="grid size-9 shrink-0 place-items-center border" style={{ borderColor: head.color, color: head.color }}><Icon name="Bot" className="size-4" /></span>
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-base font-bold" style={{ fontFamily: "var(--fx-head)", color: head.color }}>{head.name}</span>
          <span className="truncate text-[11px] text-muted-foreground">{head.sub}</span>
        </div>
        {worker && plannerAny ? (
          <span role="tablist" aria-label="Chat with" className="inline-flex shrink-0 border border-input text-[11px]">
            {(["worker", "planner"] as const).map((k) => (
              <button key={k} type="button" role="tab" aria-selected={tab === k} className={cn("px-2 py-1 capitalize", tab === k ? "bg-secondary font-semibold" : "text-muted-foreground hover:text-foreground")} onClick={() => setTab(k)}>{k}</button>
            ))}
          </span>
        ) : null}
      </div>
      {t.needs ? <div className="max-h-[45%] shrink-0 overflow-y-auto border-b border-border p-4 text-xs"><NeedsBlock t={t} n={t.needs} now={now} act={act} /></div> : null}
      {threadId ? <StickyTimeline key={threadId} threadId={threadId} /> : (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-[12px] text-muted-foreground">
          {shipping ? (
            <>
              <span>The Shipping agent watches this ticket's PR. It flags CI failures and new comments. It takes no messages.</span>
              {t.outputs.map((o, i) => <OutputChip key={i} o={o} />)}
            </>
          ) : <span className="max-w-[280px]">No chat: no worker holds this ticket now. The chat opens when a worker claims it.</span>}
        </div>
      )}
      {proposals.length && owner ? (
        <div className="flex shrink-0 flex-col gap-3 border-t border-border p-3 md:max-h-[50%] md:overflow-y-auto">
          {proposals.map((p) => <ProposalCard key={p.id} p={p} plan={owner} s={s} current={t.id} rpc={rpc} report={report} refetch={refetch} />)}
        </div>
      ) : null}
      {to === "planner" ? (
        <div className="flex shrink-0 flex-wrap gap-2 border-t border-border px-3 pt-3">
          {t.state === "Plan" ? <button type="button" disabled={sending} className="border px-2 py-1 text-[11px] font-semibold hover:bg-state-hover disabled:opacity-50" style={{ borderColor: "var(--fx-plan)", color: "var(--fx-plan)" }} onClick={() => post(DRAFT_ASK)}>Draft items</button> : null}
          {PROMPTS.map((q) => <button key={q} type="button" className="border border-input px-2 py-1 text-[11px] hover:bg-state-hover" onClick={() => { setText(q); input.current?.focus(); }}>{q}</button>)}
        </div>
      ) : null}
      {to ? (
        <form onSubmit={send} className={cn("flex shrink-0 gap-2 p-3", to !== "planner" && "border-t border-border")}>
          <Input ref={input} aria-label={`Message the ${to === "worker" ? head.name.toLowerCase() : "planner"}`} className="h-10 flex-1 rounded-none" placeholder={to === "planner" ? "Ask the planner to change this ticket…" : `Tell the ${head.name.toLowerCase()} something…`} value={text} onChange={(e) => setText(e.target.value)} disabled={sending} />
          <Button type="submit" aria-label="Send" className="size-10 shrink-0 rounded-none p-0" disabled={sending || !text.trim()}><Icon name="ArrowUp" className="size-4" /></Button>
        </form>
      ) : null}
    </aside>
  );
}

/** Focuses X when the dialog opens for an id; Escape calls the latest close. App passes a new close each render, so a dep on it would steal focus on every board refresh. */
function useDialogClose(id: string, close: () => void) {
  const closeRef = useRef<HTMLButtonElement>(null);
  const onClose = useRef(close);
  onClose.current = close;
  useEffect(() => closeRef.current?.focus(), [id]);
  useEffect(() => {
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") onClose.current(); };
    window.addEventListener("keydown", esc);
    return () => window.removeEventListener("keydown", esc);
  }, []);
  return closeRef;
}

function TicketWindow({ s, id, act, rpc, report, refetch, compact, open, items, close }: { s: FactoryState; id: string; act: Actions; rpc: Rpc; report: (e: unknown) => void; refetch: () => void; compact: boolean; open: (id: string) => void; items: (id: string) => void; close: () => void }) {
  const t = s.tickets.find((x) => x.id === id);
  const closeRef = useDialogClose(id, close);
  const [editing, setEditing] = useState(false);
  if (t === undefined) return null;
  const col = t.state === "Dropped" ? "Done" : t.state;
  const plan = s.tickets.find((p) => p.id === t.planId) ?? s.tickets.find((p) => p.items?.includes(t.id));
  const siblings = plan ? s.tickets.filter((x) => x.planId === plan.id || plan.items?.includes(x.id)) : [];
  const blocked = blockedBy(t, s.tickets);
  const design = designOf(t, s.designDocs);
  const ready = t.state === "Ready";
  const canEdit = t.claim === null && (ready || t.state === "Needs human" || (t.parked === true && t.state !== "Done" && t.state !== "Archived" && t.state !== "Dropped"));
  const call = (p: Promise<unknown>) => void p.then(refetch, report);
  const setModel = (stage: Stage, field: "model" | "effort", value: string) => call(rpc.call("set_model", { scope: "ticket", key: t.id, stage, field, value: value === "" ? null : value }));
  const reset = () => call((async () => { for (const st of WIN_STAGES) for (const f of ["model", "effort"] as const) if (t.models?.[st]?.[f] !== undefined) await rpc.call("set_model", { scope: "ticket", key: t.id, stage: st, field: f, value: null }); })());
  const sec = "fx-label text-[12px] text-foreground";
  return (
    <>
      <div className="absolute inset-0 z-40 bg-black/60" onClick={close} />
      <div role="dialog" aria-modal="true" aria-label={`${t.id} ${t.title}`} style={colAccent(col)}
        className={cn("cos-board absolute z-50 flex flex-col border border-border bg-card text-sm shadow-2xl", compact ? "inset-x-0 bottom-0 top-12" : "left-1/2 top-1/2 h-[min(800px,calc(100%-48px))] w-[min(1180px,calc(100%-48px))] -translate-x-1/2 -translate-y-1/2")}>
        {compact ? null : <Corners />}
        <header className="flex shrink-0 items-start gap-3 border-b border-border px-4 pb-3 pt-4 md:px-5">
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            <div className="flex min-w-0 flex-wrap items-center gap-2 text-[11px]">
              <span className="fx-mono text-muted-foreground">{t.id}</span>
              {t.jira ? <JiraLink k={t.jira} className="py-0.5" /> : null}
              <span className="border px-1.5 py-0.5" style={{ color: "var(--cos-ac)", borderColor: "var(--cos-ac)" }}>{t.state}{ready ? ` · #${queuePos(t, s)} in queue` : ""}</span>
              <span className="inline-flex border border-input">
                <span className="px-1.5 py-0.5">{repoTagOf(t)}</span>
                {t.projectTag ? <span className="border-l border-input bg-muted px-1.5 py-0.5">{t.projectTag}</span> : null}
              </span>
              {t.state === "Plan" && (t.drafts?.length || t.items?.length) ? <button type="button" className="border px-1.5 py-0.5 font-semibold hover:bg-state-hover" style={{ borderColor: "var(--fx-plan)", color: "var(--fx-plan)" }} onClick={() => items(t.id)}>Items · {t.drafts?.length ?? 0} draft{t.drafts?.length === 1 ? "" : "s"}</button> : null}
              {design ? <a href={design} target="_blank" rel="noreferrer" title={design} className="border border-input px-1.5 py-0.5 font-semibold hover:bg-state-hover hover:underline">Design doc ↗</a> : null}
              {plan ? <span className="text-muted-foreground">Planned in <button type="button" className="hover:underline" style={{ color: "var(--fx-plan)" }} onClick={() => open(plan.id)}>{plan.id} · {plan.title}</button></span> : null}
            </div>
            <h2 className="text-2xl font-bold leading-tight md:text-3xl" style={{ fontFamily: "var(--fx-head)", color: "var(--cos-ac)" }}>{t.title}</h2>
          </div>
          <button ref={closeRef} type="button" aria-label="Close" className="p-1 text-muted-foreground hover:text-foreground" onClick={close}><Icon name="X" className="size-5" /></button>
        </header>
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto md:grid md:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)] md:overflow-hidden">
          <div className="flex min-w-0 flex-col gap-6 px-4 py-5 md:overflow-y-auto md:border-r md:border-border md:px-5">
            <section className="flex flex-col gap-3">
              <div className="flex items-center">
                <h3 className={sec}>Details</h3>
                {canEdit && !editing ? <button type="button" className="ml-auto flex items-center gap-1 text-[11px] font-semibold text-muted-foreground hover:text-foreground" onClick={() => setEditing(true)}><Icon name="Pencil" className="size-3" /> Edit directly</button> : null}
              </div>
              {editing && canEdit ? <DirectEdit t={t} planner={(liveThread(t.plannerThreadId) ?? (plan?.state === "Plan" ? liveThread(plan.plannerThreadId) : null)) !== null} rpc={rpc} report={report} refetch={refetch} done={() => setEditing(false)} /> : <>
              {t.body.trim() ? <div className="fx-desc min-w-0 text-[13px] leading-relaxed"><Markdown content={t.body} /></div> : <p className="text-muted-foreground">No description.</p>}
              <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                <span className="fx-label text-[10px] text-muted-foreground">Acceptance criteria · Verify checks these · v{criteriaVersion(t)}</span>
                {t.verify ? <VerifyBadge v={t.verify} now={criteriaVersion(t)} /> : null}
              </div>
              {t.acceptance?.length ? (
                <ul className="flex flex-col gap-2">
                  {t.acceptance.map((a, i) => {
                    const v = t.verify?.criteria?.[i];
                    const c = v ? (v.pass ? "var(--fx-done)" : "var(--cos-c-bad)") : "#7aa2f7";
                    return (
                      <li key={i} className="flex items-start gap-2.5 text-[13px]">
                        <span role="img" aria-label={v ? (v.pass ? "pass" : "fail") : "not checked"} className="mt-0.5 grid size-3.5 shrink-0 place-items-center border text-[10px] font-bold leading-none" style={{ borderColor: c, color: c }}>{v ? (v.pass ? "✓" : "✗") : null}</span>
                        <span className="min-w-0 break-words">{a}{v ? <span className="block text-[12px]" style={{ color: c }}>{v.pass ? "Pass" : "Fail"}: <span className="text-muted-foreground">{v.reason}</span></span> : null}</span>
                      </li>
                    );
                  })}
                </ul>
              ) : <p className="text-[12px] text-muted-foreground">None on this ticket.</p>}
              </>}
            </section>
            {t.state === "Done" || t.state === "Archived" || t.state === "Dropped" ? null : (
              <section className="flex flex-col">
                <div className="flex items-center border-b border-border pb-2">
                  <h3 className={sec}>Model per stage</h3>
                  {t.models && WIN_STAGES.some((st) => t.models?.[st]) ? <button type="button" className="ml-auto text-[11px] font-semibold text-muted-foreground hover:text-foreground" onClick={reset}>Reset to inherited</button> : null}
                </div>
                {WIN_STAGES.map((st) => {
                  const o = t.models?.[st] ?? {};
                  const r = resolve(s.models, { ...t, models: undefined }, st); // what it inherits
                  const own = o.model !== undefined || o.effort !== undefined;
                  return (
                    <div key={st} className="grid grid-cols-[64px_minmax(0,1.4fr)_minmax(0,1fr)] items-center gap-2 border-b border-border py-2.5 md:grid-cols-[80px_minmax(0,1.4fr)_minmax(0,1fr)_minmax(0,1fr)]">
                      <span className="text-base font-bold" style={{ fontFamily: "var(--fx-head)", color: `var(--fx-${COL_VAR[STAGE_LABEL[st]]})` }}>{STAGE_LABEL[st]}</span>
                      <select aria-label={`${STAGE_LABEL[st]} model`} className={WIN_SELECT} value={o.model ?? ""} onChange={(e) => setModel(st, "model", e.target.value)}>
                        <option value="">Inherit · {modelLabel(r.model)}</option>
                        {MODELS.map((m) => <option key={m} value={m}>{modelLabel(m)}</option>)}
                      </select>
                      <select aria-label={`${STAGE_LABEL[st]} effort`} className={WIN_SELECT} value={o.effort ?? ""} onChange={(e) => setModel(st, "effort", e.target.value)}>
                        <option value="">Inherit · {r.effort}</option>
                        {EFFORTS.map((x) => <option key={x} value={x}>{x}</option>)}
                      </select>
                      <span className="col-span-3 text-[11px] text-muted-foreground md:col-span-1">{own ? "Set here" : `Inherited from ${r.from.model === "column" ? "column default" : r.from.model}`}</span>
                    </div>
                  );
                })}
              </section>
            )}
            {t.history?.length ? <History t={t} sec={sec} /> : null}
            {plan ? (
              <section className="flex flex-col gap-1">
                <h3 className={sec}>From the same plan <span className="ml-1 normal-case tracking-normal text-muted-foreground">{plan.id} · {siblings.length} ticket{siblings.length === 1 ? "" : "s"}</span></h3>
                {siblings.map((x) => (
                  <button key={x.id} type="button" disabled={x.id === t.id} onClick={() => open(x.id)} className={cn("flex min-w-0 items-center gap-3 border-b border-border px-2 py-2.5 text-left text-[13px] hover:bg-state-hover disabled:hover:bg-transparent", x.id === t.id && "bg-muted")}>
                    <span className="fx-mono w-12 shrink-0 text-[11px] text-muted-foreground">{x.id}</span>
                    <span className="min-w-0 flex-1 truncate">{x.title}</span>
                    <span className="shrink-0 text-[11px]" style={x.id === t.id ? undefined : { color: `var(--fx-${COL_VAR[x.state === "Dropped" ? "Done" : x.state] ?? "ready"})` }}>{x.id === t.id ? "This ticket" : x.state}</span>
                  </button>
                ))}
              </section>
            ) : null}
          </div>
          <AgentPanel key={t.id} t={t} s={s} plan={plan} act={act} rpc={rpc} report={report} refetch={refetch} />
        </div>
        {ready ? (
          <footer className="flex shrink-0 flex-wrap items-center gap-2 border-t border-border px-4 py-3 md:px-5">
            <button type="button" className="text-[13px] font-bold hover:underline" style={{ fontFamily: "var(--fx-head)" }} onClick={() => call(rpc.call("move", { id: t.id, to: "Plan" }))}>Send back to Plan</button>
            <button type="button" className="text-[13px] font-bold hover:underline" style={{ fontFamily: "var(--fx-head)", color: "var(--cos-c-bad)" }} onClick={() => call(rpc.call("move", { id: t.id, to: "Dropped" }))}>Drop</button>
            <span className="flex-1" />
            <span className="w-full text-right text-[11px] text-muted-foreground md:w-auto" role={blocked.length ? "status" : undefined} style={blocked.length ? { color: "var(--fx-needs)" } : undefined}>
              {blocked.length ? `Blocked by ${blocked.join(", ")}` : "Start now jumps the queue and takes the next free slot"}
            </span>
            <Button size="sm" variant="outline" className="rounded-none" disabled={queuePos(t, s) === 1} onClick={() => call(rpc.call("priority", { id: t.id, before: null }))}>Move to front</Button>
            <Button size="sm" className="rounded-none" disabled={blocked.length > 0} onClick={() => call(rpc.call("start_now", { id: t.id }))}><Icon name="Play" className="size-3.5" /> Start now</Button>
          </footer>
        ) : null}
        {t.state === "Done" || t.state === "Dropped" || t.state === "Archived" ? (
          <footer className="flex shrink-0 flex-wrap items-center gap-2 border-t border-border px-4 py-3 md:px-5">
            <span className="flex-1" />
            <Button size="sm" variant="outline" className="rounded-none" onClick={() => act.archive(t.id, t.state !== "Archived")}>
              <Icon name="Archive" className="size-3.5" />
              {t.state !== "Archived" ? "Archive" : `Move back to ${archivedFrom(t)}`}
            </Button>
          </footer>
        ) : null}
      </div>
    </>
  );
}

/** Read view of one Plan draft: rendered plan text, repo, kind, dependsOn, design link; Mark ready and Edit (Items page). */
function DraftWindow({ s, planId, draftKey, rpc, report, refetch, compact, open, items, close }: { s: FactoryState; planId: string; draftKey: string; rpc: Rpc; report: (e: unknown) => void; refetch: () => void; compact: boolean; open: (id: string) => void; items: (id: string) => void; close: () => void }) {
  const plan = s.tickets.find((x) => x.id === planId);
  const drafts = plan?.drafts ?? [];
  const d = drafts.find((x) => x.key === draftKey);
  const closeRef = useDialogClose(`${planId}/${draftKey}`, close);
  const [busy, setBusy] = useState(false);
  const gone = plan === undefined || d === undefined;
  useEffect(() => { if (gone) close(); }, [gone]); // the draft was marked ready or removed on a refetch
  if (gone) return null;
  const order = draftGraph(drafts).nodes;
  const deps = d.dependsOn ?? [];
  const dep = deps.find((k) => drafts.some((x) => x.key === k));
  const design = d.design || designOf(plan, s.designDocs);
  const mark = () => { setBusy(true); rpc.call("mark_ready", { id: plan.id, key: d.key }).then(() => { refetch(); close(); }, report).finally(() => setBusy(false)); };
  const btn = "border px-2.5 py-1 text-xs font-semibold hover:bg-state-hover disabled:cursor-not-allowed disabled:opacity-50";
  return (
    <>
      <div className="absolute inset-0 z-40 bg-black/60" onClick={close} />
      <div role="dialog" aria-modal="true" aria-label={`Draft ${d.key} ${d.title}`} style={colAccent("Plan")}
        className={cn("cos-board absolute z-50 flex flex-col border border-dashed bg-card text-sm shadow-2xl", compact ? "inset-x-0 bottom-0 top-12" : "left-1/2 top-1/2 h-[min(800px,calc(100%-48px))] w-[min(900px,calc(100%-48px))] -translate-x-1/2 -translate-y-1/2")}>
        {compact ? null : <Corners />}
        <header className="flex shrink-0 items-start gap-3 border-b border-border px-4 pb-3 pt-4 md:px-5">
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            <div className="flex min-w-0 flex-wrap items-center gap-2 text-[11px]">
              <span className="fx-mono text-muted-foreground">{plan.id}</span>
              <span className="fx-tag" style={{ color: "var(--fx-plan)", borderColor: "var(--fx-plan)" }}>Draft</span>
              <span className="fx-mono text-muted-foreground">{order.findIndex((n) => n.key === d.key) + 1}/{order.length}</span>
              <span className="fx-tag">{d.kind}</span>
              <span className="border border-input px-1.5 py-0.5" title={d.repo}>{repoTagOf(d)}</span>
              {design ? <a href={design} target="_blank" rel="noreferrer" title={design} className="border border-input px-1.5 py-0.5 font-semibold hover:bg-state-hover hover:underline">Design doc ↗</a> : null}
            </div>
            <h2 className="break-words text-2xl font-bold leading-tight md:text-3xl" style={{ fontFamily: "var(--fx-head)", color: "var(--cos-ac)" }}>{d.title}</h2>
            {deps.length ? <span className="fx-mono break-words text-[11px] text-muted-foreground">after: {deps.join(", ")}</span> : null}
          </div>
          <button ref={closeRef} type="button" aria-label="Close" className="p-1 text-muted-foreground hover:text-foreground" onClick={close}><Icon name="X" className="size-5" /></button>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-5 md:px-5">
          {d.body.trim() ? <div className="fx-desc min-w-0 break-words text-[13px] leading-relaxed"><Markdown content={d.body} /></div> : <p className="text-muted-foreground">No plan text.</p>}
        </div>
        <footer className="flex shrink-0 flex-wrap items-center gap-2 border-t border-border px-4 py-3 md:px-5">
          <button type="button" disabled={!!dep || busy} title={dep ? `Mark ${dep} ready first` : `Make ${d.key} a Ready ticket`} className={btn} style={{ color: "var(--fx-plan)", borderColor: "var(--fx-plan)" }} onClick={mark}>{busy ? "Marking…" : "Mark ready"}</button>
          <button type="button" className={cn(btn, "border-input")} onClick={() => items(plan.id)}>Edit</button>
          <span className="ml-auto text-[11px] text-muted-foreground">Planned in <button type="button" className="hover:underline" style={{ color: "var(--fx-plan)" }} onClick={() => open(plan.id)}>{plan.id} · {plan.title}</button></span>
        </footer>
      </div>
    </>
  );
}

const DRAFT_KINDS: Draft["kind"][] = ["code", "research", "review", "plan", "doc"];
type DraftForm = { title: string; kind: Draft["kind"]; repo: string; project: string; plan: string; checks: string; deps: string };
const formOf = (d: Draft): DraftForm => { const p = splitPlan(d.body); return { title: d.title, kind: d.kind, repo: d.repo, project: d.project ?? "", plan: p.plan, checks: p.checks.join("\n"), deps: (d.dependsOn ?? []).join(", ") }; };
const depsOf = (s: string) => [...new Set(s.split(",").map((x) => x.trim()).filter(Boolean).map((x) => (/^f-\d+$/i.test(x) ? x.toUpperCase() : x)))];

/** Drafts in topological order with arrows from each dependency to its dependent. A cycle is red. */
function MiniGraph({ drafts }: { drafts: { key: string; title: string; dependsOn?: string[] }[] }) {
  const { nodes, edges, cycle } = draftGraph(drafts);
  const W = 128, H = 30, GX = 44, GY = 10;
  const at = new Map(nodes.map((n) => [n.key, { x: n.level * (W + GX), y: n.row * (H + GY) }]));
  const width = (Math.max(0, ...nodes.map((n) => n.level)) + 1) * (W + GX) - GX;
  const height = (Math.max(0, ...nodes.map((n) => n.row)) + 1) * (H + GY) - GY;
  const bad = "var(--cos-c-bad)";
  return (
    <div className="overflow-x-auto border border-border bg-background/40 p-3">
      <svg role="img" aria-label={`Dependency graph of ${nodes.length} drafts`} width={width + 8} height={height + 4 + (cycle ? H : 0)} className="block text-[11px]">
        <defs>
          {[["ok", "var(--fx-plan)"], ["bad", bad]].map(([id, c]) => (
            <marker key={id} id={`fx-arrow-${id}`} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0 L8,4 L0,8 z" fill={c} /></marker>
          ))}
        </defs>
        {edges.map((e) => {
          const a = at.get(e.to)!, b = at.get(e.from)!; // dependency -> dependent
          const x1 = a.x + W, y1 = a.y + H / 2, x2 = b.x, y2 = b.y + H / 2;
          const back = x2 <= x1; // only in a cycle: route the curve below the boxes (the svg gets H extra height)
          const d = back ? `M${x1},${y1} C${x1 + 30},${y1 + H} ${x2 - 30},${y2 + H} ${x2},${y2}` : `M${x1},${y1} C${(x1 + x2) / 2},${y1} ${(x1 + x2) / 2},${y2} ${x2},${y2}`;
          return <path key={`${e.from}<${e.to}`} d={d} fill="none" stroke={e.bad ? bad : "var(--fx-plan)"} strokeWidth={e.bad ? 2 : 1.25} markerEnd={`url(#fx-arrow-${e.bad ? "bad" : "ok"})`} />;
        })}
        {nodes.map((n) => {
          const p = at.get(n.key)!;
          const title = drafts.find((d) => d.key === n.key)?.title ?? "";
          return (
            <g key={n.key} transform={`translate(${p.x},${p.y})`}>
              <title>{`${n.key}: ${title}`}</title>
              <rect width={W} height={H} fill="var(--card)" stroke={n.bad ? bad : "var(--border)"} strokeWidth={n.bad ? 2 : 1} />
              <text x={8} y={H / 2 + 4} fill={n.bad ? bad : "currentColor"} className="fx-mono">{n.key.length > 16 ? `${n.key.slice(0, 15)}…` : n.key}</text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

/** One editable draft. Save sends only the changed fields; the server checks the whole set again and refuses a bad edit. */
function DraftCard({ d, form, setForm, rpc, planId, refetch }: { d: Draft; form: DraftForm; setForm: (f: DraftForm | null) => void; rpc: Rpc; planId: string; refetch: () => void }) {
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const orig = formOf(d);
  const dirty = (Object.keys(orig) as (keyof DraftForm)[]).some((k) => form[k] !== orig[k]);
  const field = (k: Exclude<keyof DraftForm, "kind">) => ({ id: `dr-${d.key}-${k}`, value: form[k], onChange: (e: { target: { value: string } }) => setForm({ ...form, [k]: e.target.value }) });
  const box = "w-full border border-input bg-background/40 px-2.5 py-2 text-[12px] leading-relaxed focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";
  const label = "text-[11px] text-muted-foreground";
  const save = (e: FormEvent) => {
    e.preventDefault();
    const body = form.plan !== orig.plan || form.checks !== orig.checks ? joinPlan(form.plan, form.checks.split("\n")) : undefined;
    setSaving(true);
    setErr(null);
    rpc.call("edit_draft", { id: planId, key: d.key, title: form.title, kind: form.kind, repo: form.repo, project: form.project, dependsOn: depsOf(form.deps), body })
      .then(() => { setForm(null); refetch(); }, (x) => setErr(x instanceof Error ? x.message : String(x))).finally(() => setSaving(false));
  };
  return (
    <form id={`draft-${d.key}`} aria-label={`Draft ${d.key}`} onSubmit={save} className="flex flex-col gap-2 border bg-background/30 p-3" style={{ borderColor: dirty ? "var(--fx-needs)" : "var(--border)" }}>
      <div className="flex items-center gap-2">
        <span className="fx-mono text-[11px]" style={{ color: "var(--fx-plan)" }}>{d.key}</span>
        {dirty ? <span className="text-[11px]" style={{ color: "var(--fx-needs)" }}>Not saved</span> : null}
      </div>
      <label htmlFor={`dr-${d.key}-title`} className={label}>Title</label>
      <input required className={box} {...field("title")} />
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-[120px_minmax(0,1fr)_minmax(0,140px)]">
        <span className="flex flex-col gap-1">
          <label htmlFor={`dr-${d.key}-kind`} className={label}>Kind</label>
          <select id={`dr-${d.key}-kind`} className={WIN_SELECT} value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value as Draft["kind"] })}>
            {DRAFT_KINDS.map((k) => <option key={k} value={k}>{k}</option>)}
          </select>
        </span>
        <span className="flex flex-col gap-1"><label htmlFor={`dr-${d.key}-repo`} className={label}>Repo</label><input required className={box} {...field("repo")} /></span>
        <span className="flex flex-col gap-1"><label htmlFor={`dr-${d.key}-project`} className={label}>Project</label><input className={box} placeholder="none" {...field("project")} /></span>
      </div>
      <label htmlFor={`dr-${d.key}-plan`} className={label}>Plan text · Goal, Steps, Files, Out of scope</label>
      <textarea rows={6} className={cn(box, "fx-mono")} {...field("plan")} />
      <label htmlFor={`dr-${d.key}-checks`} className={label}>Acceptance checks · one per line · Verify runs these</label>
      <textarea rows={3} className={box} {...field("checks")} />
      <label htmlFor={`dr-${d.key}-deps`} className={label}>Depends on · draft keys or F-ids, comma separated</label>
      <input className={box} placeholder="none" {...field("deps")} />
      {err ? <p role="alert" className="text-[12px]" style={{ color: "var(--cos-c-bad)" }}>{err}</p> : null}
      {dirty ? (
        <div className="flex items-center justify-end gap-2">
          <button type="button" className="px-3 py-1 text-[12px] font-bold text-muted-foreground hover:text-foreground" onClick={() => { setForm(null); setErr(null); }}>Discard</button>
          <Button type="submit" size="sm" variant="outline" className="rounded-none font-bold" disabled={saving}>Save draft</Button>
        </div>
      ) : null}
    </form>
  );
}

/** Plan F-n > Items: editable drafts, a mini graph, the docked planner chat and Mark all ready (board RPC mark_ready). */
function ItemsPage({ s, id, act, rpc, report, refetch, compact, open, close }: { s: FactoryState; id: string; act: Actions; rpc: Rpc; report: (e: unknown) => void; refetch: () => void; compact: boolean; open: (id: string) => void; close: () => void }) {
  const plan = s.tickets.find((x) => x.id === id);
  const [edits, setEdits] = useState<Record<string, DraftForm>>({});
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const closeRef = useDialogClose(id, close);
  if (plan === undefined) return null;
  const drafts = plan.drafts ?? [];
  // The graph shows unsaved dependency edits too, so a cycle shows before the save.
  const shown = drafts.map((d) => ({ key: d.key, title: edits[d.key]?.title ?? d.title, dependsOn: edits[d.key] ? depsOf(edits[d.key].deps) : d.dependsOn }));
  const { cycle } = draftGraph(shown);
  const unsaved = drafts.filter((d) => edits[d.key]).length;
  const blocker = plan.state !== "Plan" ? `${plan.id} is ${plan.state}, not Plan.` : drafts.length === 0 ? "No drafts. Ask the planner to draft items." : cycle ? `Dependency cycle ${cycle.join(" -> ")}. Fix it first.` : unsaved ? `Save or discard ${unsaved} edited draft${unsaved === 1 ? "" : "s"} first.` : null;
  const markReady = () => {
    setBusy(true);
    setMsg(null);
    rpc.call("mark_ready", { id: plan.id }).then((r) => { setMsg({ ok: true, text: `Ready now: ${r.ids.join(", ")}.` }); refetch(); }, (x) => setMsg({ ok: false, text: x instanceof Error ? x.message : String(x) })).finally(() => setBusy(false));
  };
  const made = (plan.items ?? []).map((x) => s.tickets.find((t) => t.id === x)).filter((t): t is Ticket => t !== undefined);
  const sec = "fx-label text-[12px] text-foreground";
  return (
    <>
      <div className="absolute inset-0 z-40 bg-black/60" onClick={close} />
      <div role="dialog" aria-modal="true" aria-label={`${plan.id} items`} style={colAccent("Plan")}
        className={cn("cos-board absolute z-50 flex flex-col border border-border bg-card text-sm shadow-2xl", compact ? "inset-x-0 bottom-0 top-12" : "left-1/2 top-1/2 h-[min(860px,calc(100%-48px))] w-[min(1280px,calc(100%-48px))] -translate-x-1/2 -translate-y-1/2")}>
        {compact ? null : <Corners />}
        <header className="flex shrink-0 items-start gap-3 border-b border-border px-4 pb-3 pt-4 md:px-5">
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <nav aria-label="Breadcrumb" className="flex min-w-0 items-center gap-1.5 text-[11px] text-muted-foreground">
              <span>Plan</span><span aria-hidden>›</span>
              <button type="button" className="fx-mono hover:underline" style={{ color: "var(--fx-plan)" }} onClick={() => open(plan.id)}>{plan.id}</button>
              <span aria-hidden>›</span><span aria-current="page">Items</span>
            </nav>
            <h2 className="truncate text-2xl font-bold leading-tight" style={{ fontFamily: "var(--fx-head)", color: "var(--cos-ac)" }}>{plan.title}</h2>
          </div>
          <button ref={closeRef} type="button" aria-label="Close" className="p-1 text-muted-foreground hover:text-foreground" onClick={close}><Icon name="X" className="size-5" /></button>
        </header>
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto md:grid md:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)] md:overflow-hidden">
          <div className="flex min-w-0 flex-col gap-5 px-4 py-5 md:overflow-y-auto md:border-r md:border-border md:px-5">
            {drafts.length ? (
              <section className="flex flex-col gap-2">
                <h3 className={sec}>Order <span className="ml-1 normal-case tracking-normal text-muted-foreground">{drafts.length} draft{drafts.length === 1 ? "" : "s"} · dependencies first</span></h3>
                <MiniGraph drafts={shown} />
              </section>
            ) : null}
            <section className="flex flex-col gap-3">
              <h3 className={sec}>Drafts</h3>
              {drafts.length ? drafts.map((d) => (
                <DraftCard key={d.key} d={d} form={edits[d.key] ?? formOf(d)} planId={plan.id} rpc={rpc} refetch={refetch}
                  setForm={(f) => setEdits((e) => { const n = { ...e }; if (f) n[d.key] = f; else delete n[d.key]; return n; })} />
              )) : <p className="text-[12px] text-muted-foreground">No drafts now. Use Draft items in the chat, or ask the planner for changes.</p>}
            </section>
            {made.length ? (
              <section className="flex flex-col gap-1">
                <h3 className={sec}>Already made</h3>
                {made.map((x) => (
                  <button key={x.id} type="button" onClick={() => open(x.id)} className="flex min-w-0 items-center gap-3 border-b border-border px-2 py-2 text-left text-[13px] hover:bg-state-hover">
                    <span className="fx-mono w-12 shrink-0 text-[11px] text-muted-foreground">{x.id}</span>
                    <span className="min-w-0 flex-1 truncate">{x.title}</span>
                    <span className="shrink-0 text-[11px]" style={{ color: `var(--fx-${COL_VAR[x.state === "Dropped" ? "Done" : x.state] ?? "ready"})` }}>{x.state}</span>
                  </button>
                ))}
              </section>
            ) : null}
          </div>
          <AgentPanel key={plan.id} t={plan} s={s} plan={undefined} act={act} rpc={rpc} report={report} refetch={refetch} />
        </div>
        <footer className="flex shrink-0 flex-wrap items-center gap-2 border-t border-border px-4 py-3 md:px-5">
          <span role="status" className="min-w-0 flex-1 text-[12px]" style={{ color: msg ? (msg.ok ? "var(--fx-done)" : "var(--cos-c-bad)") : blocker ? (cycle ? "var(--cos-c-bad)" : "var(--muted-foreground)") : "var(--muted-foreground)" }}>
            {msg?.text ?? blocker ?? "All drafts become Ready tickets at once, or none do."}
          </span>
          <Button size="sm" className="rounded-none font-bold" disabled={busy || blocker !== null} onClick={markReady}>Mark all ready</Button>
        </footer>
      </div>
    </>
  );
}

type Actions = { archive: (id: string, archived: boolean) => void; edit: (id: string, f: Fields) => Promise<unknown>; dispatch: (id: string) => void; decide: (id: string, i: number) => void; mark: (id: string, i: number) => void; view: (id: string, i: number) => void };

function FactoryPage() {
  const { rpc, data, fetchError, actionError, dismiss, report, refetch } = useFactory();
  const compact = useIsCompactViewport();
  // Overlays sit in the factory pane, so a narrow split pane gets the compact window too.
  const [pane, setPane] = useState<HTMLDivElement | null>(null);
  const [paneNarrow, setPaneNarrow] = useState(false);
  useEffect(() => {
    if (pane === null) return;
    const ro = new ResizeObserver(([e]) => setPaneNarrow(e.contentRect.width < 768));
    ro.observe(pane);
    return () => ro.disconnect();
  }, [pane]);
  const paneCompact = compact || paneNarrow;
  const [tab, setTab] = useState<"board" | "floor" | "both">("both");
  const [chatId, setChatId] = useState<string | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [showPool, setShowPool] = useState(false);
  const setPool = (n: number) => { if (n >= 1 && n <= 50) void rpc.call("set_pool", { size: n }).then(refetch, report); };
  const [models, setModels] = useState<Target | null>(null);
  const [view, setView] = useState<{ id: string; index: number } | null>(null);
  const [ticketId, setTicketId] = useState<string | null>(null);
  const [itemsId, setItemsId] = useState<string | null>(null);
  const [draft, setDraft] = useState<{ planId: string; key: string } | null>(null);
  const [busy, setBusy] = useState<"handoff" | "reload" | null>(null);
  const run = (k: "handoff" | "reload") => {
    setBusy(k);
    rpc.call(k).then(refetch, report).finally(() => setBusy(null));
  };
  const now = Date.now();
  const act: Actions = {
    archive: (id, archived) => void rpc.call("archive", { id, archived }).then(refetch, report),
    edit: (id, f) => rpc.call("edit", { id, ...f }).then(refetch, (e) => { report(e); throw e; }),
    dispatch: (id) => void rpc.call("dispatch", { id }).then(refetch, report),
    decide: (id, index) => void rpc.call("decide", { id, index }).then(refetch, report),
    mark: (id, index) => void rpc.call("mark", { id, index }).then(refetch, report),
    view: (id, index) => setView({ id, index }),
  };
  return (
    <div ref={setPane} className="fx relative h-full min-h-0 flex-1 overflow-hidden">
      <style>{FX_CSS}</style>
      <div className="mx-auto box-border flex h-full min-h-0 w-full max-w-[1800px] flex-col px-3 pb-2 pt-3 md:px-5 md:pt-4">
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <div className="flex rounded-md border border-border p-0.5">
            {(["board", "floor", "both"] as const).map((k) => (
              <button key={k} type="button" onClick={() => setTab(k)} className={cn("rounded px-3 py-1 text-sm capitalize", tab === k ? "bg-secondary font-medium" : "text-muted-foreground")}>
                {k}
              </button>
            ))}
          </div>
          <span className="text-xs text-muted-foreground" title="A worker holds a lease on its ticket. The lease renews on activity. When it runs out, the factory checks the worker thread: busy, a running tool or new events renew it. Idle: one nudge, then 5m later the ticket parks and the worker thread is archived. A permission prompt goes to Needs human. Tickets move only through bb factory commands that check gates.">Stall check at {data ? Math.round(data.leaseMs / 60_000) : "–"}m quiet · Active {data?.limits.active ?? "–"}/{data?.limits.pool ?? "–"}</span>
          <span className="ml-auto flex items-center gap-1">
            {showPool && data ? (
              <span role="group" aria-label="Agents in parallel" className="inline-flex items-center border border-input text-xs">
                <button type="button" aria-label="Fewer agents" disabled={data.limits.pool <= 1} className="px-2 py-1 hover:bg-state-hover disabled:opacity-40" onClick={() => setPool(data.limits.pool - 1)}>−</button>
                <span className="fx-mono min-w-6 text-center font-bold" aria-live="polite">{data.limits.pool}</span>
                <button type="button" aria-label="More agents" disabled={data.limits.pool >= 50} className="px-2 py-1 hover:bg-state-hover disabled:opacity-40" onClick={() => setPool(data.limits.pool + 1)}>+</button>
              </span>
            ) : null}
            <button type="button" aria-label="Reload factory" title="Reload factory" disabled={busy !== null} onClick={() => run("reload")}><Icon name="RefreshCw" className={cn("grid size-8 place-items-center rounded hover:bg-state-hover disabled:opacity-40", "size-4", busy === "reload" && "animate-spin")} /></button>
            <button type="button" aria-label="Show archived" aria-pressed={showArchived} title={`Show archived${data ? ` (${data.tickets.filter((t) => t.state === "Archived").length})` : ""}`} className={cn("grid size-8 place-items-center rounded hover:bg-state-hover disabled:opacity-40", showArchived && "bg-secondary")} onClick={() => setShowArchived(!showArchived)}><Icon name="Archive" className="size-4" /></button>
            <button type="button" aria-label="Set pool" aria-pressed={showPool} title="Set pool (agents in parallel)" className={cn("grid size-8 place-items-center rounded hover:bg-state-hover disabled:opacity-40", showPool && "bg-secondary")} onClick={() => setShowPool(!showPool)}><Icon name="SlidersHorizontal" className="size-4" /></button>
            {data?.foremanThreadId ? <button type="button" aria-label="Handoff + clear Foreman" title="Handoff + clear Foreman" disabled={busy !== null} onClick={() => run("handoff")}><Icon name="RotateCcw" className={cn("grid size-8 place-items-center rounded hover:bg-state-hover disabled:opacity-40", "size-4", busy === "handoff" && "animate-spin")} /></button> : null}
            <Button size="sm" variant="outline" onClick={() => rpc.call("foreman_open").then((r) => setChatId(r.threadId), report)}>
              <Icon name="MessageSquare" className="size-3.5" />
              {data?.foremanThreadId ? "Open Foreman" : "Start Foreman"}
            </Button>
          </span>
        </div>
        <div className="mt-3 flex min-h-0 flex-1 flex-col">
          {data === null ? (
            <p className="rounded-lg border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground">Loading…</p>
          ) : data.tickets.length === 0 ? (
            <p className="rounded-lg border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground">
              No tickets. Ask the Foreman, or run <code>bb factory add "Title" --repo &lt;path&gt;</code>.
            </p>
          ) : (
            <>
              {tab !== "floor" ? <div className={cn("min-h-0", tab === "both" ? "flex-[3]" : "flex-1")}><BoardView s={data} now={now} act={act} showArchived={showArchived} openTicket={setTicketId} openDraft={(planId, key) => setDraft({ planId, key })} rpc={rpc} report={report} refetch={refetch} /></div> : null}
              {tab !== "board" ? <div className={cn("min-h-0 overflow-y-auto", tab === "both" ? "mt-3 flex-[2]" : "flex-1")}><FloorView s={data} now={now} rpc={rpc} report={report} refetch={refetch} /></div> : null}
            </>
          )}
        </div>
        {data !== null && data.tickets.length > 0 ? <ReposStrip s={data} open={setModels} /> : null}
      </div>
      {models !== null && data !== null ? <SettingsDrawer s={data} target={models} rpc={rpc} report={report} refetch={refetch} close={() => setModels(null)} /> : null}
      {ticketId !== null && data !== null ? <TicketWindow s={data} id={ticketId} act={act} rpc={rpc} report={report} refetch={refetch} compact={paneCompact} open={setTicketId} items={(id) => { setTicketId(null); setItemsId(id); }} close={() => setTicketId(null)} /> : null}
      {draft !== null && data !== null ? <DraftWindow s={data} planId={draft.planId} draftKey={draft.key} rpc={rpc} report={report} refetch={refetch} compact={paneCompact} open={(id) => { setDraft(null); setTicketId(id); }} items={(id) => { setDraft(null); setItemsId(id); }} close={() => setDraft(null)} /> : null}
      {itemsId !== null && data !== null ? <ItemsPage s={data} id={itemsId} act={act} rpc={rpc} report={report} refetch={refetch} compact={paneCompact} open={(id) => { setItemsId(null); setTicketId(id); }} close={() => setItemsId(null)} /> : null}
      {view === null ? null : <OutputViewer key={`${view.id}/${view.index}`} {...view} close={() => setView(null)} />}
      {fetchError === null && actionError === null ? null : (
        <div role="alert" className="absolute inset-x-3 top-3 z-[60] flex items-start gap-2 border border-destructive bg-background px-3 py-2 text-sm text-destructive shadow-xl">
          <div className="min-w-0 flex-1 whitespace-pre-wrap break-words">
            {actionError === null ? null : <p><CopyText text={actionError} /></p>}
            {fetchError === null ? null : <p><CopyText text={fetchError} /></p>}
          </div>
          {actionError === null ? null : <button type="button" aria-label="Dismiss error" className="p-0.5 text-muted-foreground hover:text-foreground" onClick={dismiss}><Icon name="X" className="size-4" /></button>}
        </div>
      )}
      {chatId === null ? null : <ForemanChat threadId={chatId} compact={compact} close={() => setChatId(null)} />}
    </div>
  );
}

const BOX_KEY = "factory.foremanChat.box";

function loadBox(): Box {
  let saved: Box | null = null;
  try { saved = parseBox(localStorage.getItem(BOX_KEY)); } catch { /* storage blocked: use the default */ }
  return saved ? clampBox(saved, window.innerWidth, window.innerHeight) : defaultBox(window.innerWidth, window.innerHeight);
}

// Non-modal: the board behind stays visible. Bottom sheet on a phone; on a desktop a box the user drags by the header and resizes from the corner.
function ForemanChat({ threadId, compact, close }: { threadId: string; compact: boolean; close: () => void }) {
  const [box, setBox] = useState(loadBox);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    try { localStorage.setItem(BOX_KEY, JSON.stringify(box)); } catch { /* not saved */ }
  }, [box]);
  useEffect(() => {
    const fit = () => setBox((b) => clampBox(b, window.innerWidth, window.innerHeight));
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, []);
  useEffect(() => {
    const el = ref.current;
    if (compact || el === null) return;
    // The native corner handle sets the size; copy it into state so it is saved and clamped.
    const ro = new ResizeObserver(() => setBox((b) => {
      const w = el.offsetWidth, h = el.offsetHeight;
      return w === b.w && h === b.h ? b : clampBox({ ...b, w, h }, window.innerWidth, window.innerHeight);
    }));
    ro.observe(el);
    return () => ro.disconnect();
  }, [compact]);
  const drag = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (compact || e.button !== 0 || (e.target as HTMLElement).closest("button")) return;
    const head = e.currentTarget, sx = e.clientX - box.x, sy = e.clientY - box.y;
    head.setPointerCapture(e.pointerId);
    const move = (m: PointerEvent) => setBox((b) => clampBox({ ...b, x: m.clientX - sx, y: m.clientY - sy }, window.innerWidth, window.innerHeight));
    const up = () => { head.removeEventListener("pointermove", move); head.removeEventListener("pointerup", up); head.removeEventListener("pointercancel", up); };
    head.addEventListener("pointermove", move);
    head.addEventListener("pointerup", up);
    head.addEventListener("pointercancel", up);
  };
  return (
    <div
      ref={ref}
      role="dialog"
      aria-label="Foreman chat"
      className={cn("fixed z-50 flex flex-col overflow-hidden border border-border bg-background shadow-xl", compact ? "inset-x-0 bottom-0 h-[75dvh] rounded-t-xl" : "resize rounded-xl")}
      style={compact ? undefined : { left: box.x, top: box.y, width: box.w, height: box.h, minWidth: MIN_W, minHeight: MIN_H, maxWidth: "calc(100vw - 16px)", maxHeight: "calc(100vh - 16px)" }}
    >
      <div className={cn("flex touch-none select-none items-center border-b border-border px-3 py-1.5", !compact && "cursor-move")} onPointerDown={drag}>
        <span className="text-sm font-medium">Foreman</span>
        <Button size="sm" variant="ghost" className="ml-auto" aria-label="Close Foreman chat" onClick={close}>
          <Icon name="X" className="size-4" />
        </Button>
      </div>
      <ThreadChat threadId={threadId} variant="compact" className="min-h-0 flex-1" />
    </div>
  );
}

function useNeedsBadge() {
  const { data } = useFactory();
  const n = data?.tickets.filter((t) => t.state === "Needs human").length ?? 0;
  return n === 0 ? null : { count: n, tone: "warning" as const, label: `${n} ticket${n === 1 ? "" : "s"} need you` };
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "factory",
    title: "Factory",
    icon: "Layers",
    path: "board",
    component: FactoryPage,
    experimental_useBadge: useNeedsBadge,
  });
});
