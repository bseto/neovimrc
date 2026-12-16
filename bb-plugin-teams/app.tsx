// bb-plugin-teams — frontend: the Teams page, and the Threads and Context tabs of a coordinator thread.
import { useEffect, useState } from "react";
import {
  ThreadChat,
  ThreadTitle,
  UrlLink,
  definePluginApp,
  experimental_FileLink as FileLink,
  experimental_NewThreadComposer as NewThreadComposer,
  experimental_THREAD_ACTION_GROUPS as THREAD_ACTION_GROUPS,
  experimental_ThreadActionsMenu as ThreadActionsMenu,
  experimental_showErrorToast as showErrorToast,
  experimental_useRpcMutation as useRpcMutation,
  experimental_useRpcQuery as useRpcQuery,
  useBbNavigate,
} from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { MAX_INSTRUCTIONS, STATES, prCounts, matches, rpcContract, type Member, type Pr, type State, type ThreadPr } from "./lib/team.ts";

const STATE_ICON: Record<State, string> = {
  "Ready for review": "GitPullRequest",
  "Waiting on you": "MessageQuestion",
  Working: "Spinner",
  Landing: "GitMerge",
  Idle: "Circle",
  Resolved: "CircleCheck",
};

const PR_STYLE: Record<ThreadPr["state"], { icon: string; color: string }> = {
  merged: { icon: "GitMerge", color: "text-[color:var(--pr-merged)]" },
  open: { icon: "GitPullRequest", color: "text-[color:var(--success)]" },
  draft: { icon: "GitPullRequestDraft", color: "text-muted-foreground" },
  closed: { icon: "GitPullRequestClosed", color: "text-[color:var(--diff-removed)]" },
};

function age(at: number): string {
  const s = (Date.now() - at) / 1000;
  return s < 60 ? "now" : s < 3600 ? `${Math.floor(s / 60)}m` : s < 86400 ? `${Math.floor(s / 3600)}h` : `${Math.floor(s / 86400)}d`;
}

const useTeams = () => useRpcQuery({ contract: rpcContract, method: "teams", input: null });
const useIsCoordinator = ({ threadId }: { threadId: string }) => useTeams().data?.some((t) => t.coordinatorId === threadId) ?? false;

function Note({ children, alert = false }: { children: React.ReactNode; alert?: boolean }) {
  return (
    <p role={alert ? "alert" : "status"} className={cn("text-sm", alert ? "text-destructive" : "text-muted-foreground")}>
      {children}
    </p>
  );
}

function PrLink({ pr }: { pr: Pr }) {
  return (
    <UrlLink href={pr.url} title={`${pr.title} (${pr.state}, checks ${pr.checks})`} className="shrink-0 text-xs text-muted-foreground hover:text-foreground hover:underline">
      #{pr.number}
    </UrlLink>
  );
}

/** The "Resolve" / "Reopen" item of a thread's `…` menu. */
function useResolveItems(member: Member | undefined) {
  const { mutate } = useRpcMutation({ contract: rpcContract, method: "resolve" });
  if (member === undefined) return [];
  const resolved = member.state === "Resolved";
  return [
    {
      key: "teams-resolve",
      group: THREAD_ACTION_GROUPS.state,
      action: {
        label: resolved ? "Reopen" : "Resolve",
        icon: resolved ? "RotateCcw" : "CircleCheck",
        run: async () => {
          try {
            await mutate({ threadId: member.id, resolved: !resolved });
          } catch (error) {
            showErrorToast({ error, fallbackMessage: `Could not ${resolved ? "reopen" : "resolve"} the thread` });
          }
        },
      },
    },
  ];
}

const menuTrigger = (className: string) => (props: React.ComponentProps<"button">) => (
  <Button {...props} size="icon" variant="ghost" className={className} aria-label="Thread actions">
    <Icon name="MoreHorizontal" className="size-4" />
  </Button>
);

function OpenThread({ id, member, back }: { id: string; member: Member | undefined; back: () => void }) {
  const navigate = useBbNavigate();
  const inline = useResolveItems(member);
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center gap-1 border-b border-border px-2 py-1">
        <Button size="icon" variant="ghost" className="size-7 shrink-0" aria-label="Back to all threads" onClick={back}>
          <Icon name="ChevronLeft" className="size-4" />
        </Button>
        <span className="min-w-0 flex-1 truncate text-sm">
          <ThreadTitle threadId={id} />
        </span>
        {member?.pr ? <PrLink pr={member.pr} /> : null}
        <Button size="icon" variant="ghost" className="size-7 shrink-0" aria-label="Open thread on its own" onClick={() => navigate.toThread(id)}>
          <Icon name="Maximize2" className="size-4" />
        </Button>
        <ThreadActionsMenu thread={{ id }} inline={inline} trigger={menuTrigger("size-7 shrink-0")} />
      </div>
      <ThreadChat key={id} threadId={id} variant="compact" className="min-h-0 flex-1" />
    </div>
  );
}

function FoldHeader({ label, count, open, toggle }: { label: string; count?: number; open: boolean; toggle: () => void }) {
  return (
    <button
      type="button"
      aria-expanded={open}
      onClick={toggle}
      className="flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
    >
      {count === undefined ? label : `${label} · ${count}`}
      <Icon name={open ? "ChevronDown" : "ChevronRight"} aria-hidden className="size-3.5" />
    </button>
  );
}

const CARD = "flex w-36 shrink-0 items-center gap-2 rounded-lg border border-border px-3 py-2 text-sm hover:bg-state-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";

function Card({ name, at }: { name: string; at: number }) {
  return (
    <>
      <span className="min-w-0 flex-1 truncate">{name}</span>
      <span className="shrink-0 text-xs text-muted-foreground">{age(at)}</span>
    </>
  );
}

function ThreadRow({ m, open }: { m: Member; open: () => void }) {
  const [showPrs, setShowPrs] = useState(false);
  const inline = useResolveItems(m);
  return (
    <li className="group rounded-md hover:bg-state-hover">
      <div className="flex items-start gap-2 pr-2">
        <button
          type="button"
          className="flex min-w-0 flex-1 cursor-pointer items-start gap-2 rounded-md px-2 py-1.5 text-left text-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          onClick={open}
        >
          <Icon
            name={STATE_ICON[m.state]}
            aria-hidden
            className={cn("mt-0.5 size-4 shrink-0 text-muted-foreground", m.state === "Working" && "animate-spin motion-reduce:animate-none", m.state === "Waiting on you" && "text-foreground")}
          />
          <span className="min-w-0 flex-1">
            <span className={cn("block truncate", m.state === "Resolved" && "text-muted-foreground")}>{m.title}</span>
            {m.status === null ? null : (
              <span title={m.status} className="block truncate text-muted-foreground">
                {m.status}
              </span>
            )}
          </span>
        </button>
        <div className="group/menu relative flex h-8 w-8 shrink-0 items-center justify-end [@media(hover:none)]:w-auto [@media(hover:none)]:gap-1">
          <span className="text-xs text-muted-foreground group-hover:opacity-0 group-has-[[aria-expanded=true]]/menu:opacity-0">{age(m.at)}</span>
          <ThreadActionsMenu
            thread={{ id: m.id }}
            inline={inline}
            trigger={menuTrigger("absolute right-0 size-7 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 aria-expanded:opacity-100 [@media(hover:none)]:static [@media(hover:none)]:opacity-100")}
          />
        </div>
      </div>
      {m.prs.length === 0 ? null : (
        <div className="pb-1.5 pl-8 pr-2">
          <button
            type="button"
            aria-expanded={showPrs}
            className="cursor-pointer rounded-sm text-xs text-muted-foreground hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            onClick={() => setShowPrs(!showPrs)}
          >
            {prCounts(m.prs)}
          </button>
          {showPrs ? (
            <ul className="mt-1 max-h-64 space-y-1.5 overflow-y-auto">
              {m.prs.map((pr) => (
                <li key={pr.url} className="space-y-0.5">
                  <UrlLink href={pr.url} title={pr.title} className="block truncate text-sm hover:underline">
                    {pr.title}
                  </UrlLink>
                  <div className="flex items-center gap-2 text-xs text-muted-foreground">
                    <span className={cn("flex shrink-0 items-center gap-1 capitalize", PR_STYLE[pr.state].color)}>
                      <Icon name={PR_STYLE[pr.state].icon} aria-hidden className="size-3.5" />
                      {pr.state}
                    </span>
                    <span className="min-w-0 flex-1 truncate">{pr.repo}</span>
                    <UrlLink href={pr.url} className="shrink-0 hover:underline">
                      #{pr.number}
                    </UrlLink>
                    <span className="shrink-0 text-[color:var(--diff-added)]">+{pr.additions}</span>
                    <span className="shrink-0 text-[color:var(--diff-removed)]">−{pr.deletions}</span>
                  </div>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      )}
    </li>
  );
}

function ThreadsTab({ threadId }: { threadId: string }) {
  const input = { coordinatorId: threadId };
  const { data, error, refetch } = useRpcQuery({ contract: rpcContract, method: "members", input });
  const files = useRpcQuery({ contract: rpcContract, method: "files", input });
  const refetchFiles = files.refetch;
  const [openId, setOpenId] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [folded, setFolded] = useState(() => new Set(["Resolved"]));
  useEffect(() => {
    // bb sends no event when a question is answered, a pull request changes or a running thread saves a file.
    const timer = setInterval(() => void Promise.all([refetch(), refetchFiles()]), 30_000);
    return () => clearInterval(timer);
  }, [refetch, refetchFiles]);

  if (openId !== null) return <OpenThread id={openId} member={data?.find((m) => m.id === openId)} back={() => setOpenId(null)} />;
  const searching = query.trim() !== "";
  const found = searching ? data?.filter((m) => matches(m, query.trim())) : data;
  const isOpen = (key: string) => searching || !folded.has(key);
  const toggle = (key: string) =>
    setFolded((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  const strip = [...(files.data?.artifacts ?? []), ...(files.data?.files ?? [])].sort((a, b) => b.at - a.at);
  return (
    <div className="h-full space-y-3 overflow-y-auto p-3">
      <label className="relative block">
        <span className="sr-only">Search threads</span>
        <Icon name="Search" aria-hidden className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
        <input
          type="search"
          value={query}
          placeholder="Search threads"
          onChange={(event) => setQuery(event.target.value)}
          className="h-8 w-full rounded-md border border-input bg-transparent pl-8 pr-2 text-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        />
      </label>
      {error === null ? null : <Note alert>{error.message}</Note>}
      {files.error === null ? null : <Note alert>{files.error.message}</Note>}
      {strip.length === 0 ? null : (
        <section aria-label="Artifacts">
          <h3>
            <FoldHeader label="Artifacts" open={isOpen("Artifacts")} toggle={() => toggle("Artifacts")} />
          </h3>
          {isOpen("Artifacts") ? (
            <div className="flex gap-2 overflow-x-auto p-1">
              {strip.map((i) =>
                "url" in i ? (
                  <UrlLink key={`${i.threadId}/${i.url}`} href={i.url} title={i.name} className={CARD}>
                    <Card name={i.name} at={i.at} />
                  </UrlLink>
                ) : (
                  <FileLink key={`${i.threadId}/${i.path}`} target={{ kind: "thread-storage", threadId: i.threadId, path: i.path }} title={i.name} className={CARD}>
                    <Card name={i.name} at={i.at} />
                  </FileLink>
                ),
              )}
            </div>
          ) : null}
        </section>
      )}
      {data === undefined && error === null ? <Note>Loading threads…</Note> : null}
      {data?.length === 0 ? <Note>No threads yet. Ask the coordinator for something, and its threads show here.</Note> : null}
      {searching && found?.length === 0 && data?.length !== 0 ? <Note>No thread matches your search.</Note> : null}
      {STATES.map((state) => {
        const list = found?.filter((m) => m.state === state) ?? [];
        if (list.length === 0) return null;
        return (
          <section key={state} aria-label={state}>
            <h3>
              <FoldHeader label={state} count={list.length} open={isOpen(state)} toggle={() => toggle(state)} />
            </h3>
            {isOpen(state) ? (
              <ul>
                {list.map((m) => (
                  <ThreadRow key={m.id} m={m} open={() => setOpenId(m.id)} />
                ))}
              </ul>
            ) : null}
          </section>
        );
      })}
    </div>
  );
}

const FIELD_HELP = {
  instructions: "Each new thread gets this text. Running threads keep the text they started with. The coordinator can change it too.",
  memory: "The coordinator keeps its notes here and rereads them after a compaction. You can edit them too.",
} as const;

function ContextField({ coordinatorId, field, label, placeholder, saved, refetch }: { coordinatorId: string; field: keyof typeof FIELD_HELP; label: string; placeholder: string; saved: string | undefined; refetch: () => Promise<void> }) {
  // The draft is null until the user types, so a background refetch never replaces typed text. `base` is the saved text at that moment.
  const [draft, setDraft] = useState<{ base: string; text: string } | null>(null);
  const { mutate, isPending, error, reset } = useRpcMutation({
    contract: rpcContract,
    method: "save_context",
    optimistic: (change, cache) => cache.update("context", { coordinatorId }, (current) => ({ ...current, [field]: change[field]?.text ?? current[field] })),
  });
  const save = async (sent: { base: string; text: string }) => {
    await mutate({ coordinatorId, [field]: sent });
    // The user can type more while the save runs.
    setDraft((now) => (now === null || now.text === sent.text ? null : { base: sent.text, text: now.text }));
  };
  const showLatest = async () => {
    await refetch();
    setDraft(null);
    reset();
  };
  const id = `team-${field}`;
  return (
    <section className="space-y-2">
      <label htmlFor={id} className="text-sm font-medium">
        {label}
      </label>
      <p className="text-xs text-muted-foreground">{FIELD_HELP[field]}</p>
      <textarea
        id={id}
        value={draft?.text ?? saved ?? ""}
        disabled={saved === undefined}
        maxLength={MAX_INSTRUCTIONS}
        rows={8}
        placeholder={placeholder}
        onChange={(event) => setDraft({ base: draft?.base ?? saved ?? "", text: event.target.value })}
        className="w-full resize-y rounded-md border border-input bg-transparent px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      />
      {error === null ? null : <Note alert>{error.code === "conflict" ? "The text changed while you edited it. Nothing is saved. Your draft is still here." : error.message}</Note>}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" disabled={draft === null || draft.text === saved || isPending} onClick={() => draft !== null && void save(draft).catch(() => {})}>
          Save
        </Button>
        {error?.code === "conflict" ? (
          <Button size="sm" variant="outline" onClick={() => void showLatest()}>
            Discard my draft and show the latest text
          </Button>
        ) : null}
      </div>
    </section>
  );
}

function Files({ threadId }: { threadId: string }) {
  const { data, error } = useRpcQuery({ contract: rpcContract, method: "files", input: { coordinatorId: threadId } });
  const groups = new Map<string, NonNullable<typeof data>["files"]>();
  for (const f of data?.files ?? []) groups.set(f.threadId, [...(groups.get(f.threadId) ?? []), f]);
  return (
    <section className="space-y-2">
      <h3 className="text-sm font-medium">Files</h3>
      {error === null ? null : <Note alert>{error.message}</Note>}
      {data === undefined && error === null ? <Note>Loading files…</Note> : null}
      {data?.files.length === 0 ? <Note>Files that threads save show here.</Note> : null}
      {[...groups].map(([id, files]) => (
        <div key={id}>
          <h4 className="truncate text-xs font-medium text-muted-foreground">{files[0]?.title}</h4>
          <ul className="space-y-1 text-sm">
            {files.map((f) => (
              <li key={f.path} className="flex items-center gap-2">
                <FileLink target={{ kind: "thread-storage", threadId: id, path: f.path }} className="min-w-0 flex-1 truncate hover:underline">
                  {f.path}
                </FileLink>
                <span className="shrink-0 text-xs text-muted-foreground">{age(f.at)}</span>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </section>
  );
}

function ContextTab({ threadId }: { threadId: string }) {
  const { data, error, refetch } = useRpcQuery({ contract: rpcContract, method: "context", input: { coordinatorId: threadId } });
  return (
    <div className="h-full space-y-6 overflow-y-auto p-4">
      {error === null ? null : <Note alert>{error.message}</Note>}
      <ContextField key={`${threadId}/instructions`} coordinatorId={threadId} field="instructions" label="Project instructions" placeholder="For example: run at most two threads at a time. Open pull requests as drafts." saved={data?.instructions} refetch={refetch} />
      <ContextField key={`${threadId}/memory`} coordinatorId={threadId} field="memory" label="Project memory" placeholder="Lasting facts and decisions. The coordinator fills this as you work." saved={data?.memory} refetch={refetch} />
      <Files threadId={threadId} />
    </div>
  );
}

function TeamsPage() {
  const navigate = useBbNavigate();
  const { data, error } = useTeams();
  const start = useRpcMutation({ contract: rpcContract, method: "start" });
  const open = useRpcMutation({ contract: rpcContract, method: "open" });
  return (
    <div className="h-full min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto w-full max-w-3xl space-y-6 p-4 md:p-5">
        <p className="text-sm text-muted-foreground">Tell a coordinator what you need. It answers quick questions and starts a thread for each real task. Each project has one coordinator. If it already exists, it gets your message and keeps its own model and environment.</p>
        <NewThreadComposer
          layout="document"
          placeholder="What should this team work on?"
          defaultEnvironment={{ type: "provider", environmentProviderId: "project-checkout", inputs: {} }}
          onSubmit={async (request) => {
            const { threadId } = await start.mutate({ ...request });
            navigate.toThread(threadId);
          }}
        />
        {error === null ? null : <Note alert>{error.message}</Note>}
        {open.error === null ? null : <Note alert>{open.error.message}</Note>}
        {data === undefined && error === null ? <Note>Loading teams…</Note> : null}
        {data?.length === 0 ? <Note>No teams yet. Start one above.</Note> : null}
        {data === undefined || data.length === 0 ? null : (
          <ul className="divide-y divide-border rounded-lg border border-border bg-card">
            {data.map((t) => (
              <li key={t.projectId}>
                <button
                  type="button"
                  disabled={t.coordinatorId === null || open.isPending}
                  className="flex w-full cursor-pointer items-center gap-3 px-4 py-3 text-left text-sm hover:bg-state-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default disabled:hover:bg-transparent"
                  onClick={() => void open.mutate({ projectId: t.projectId }).then(({ threadId }) => threadId !== null && navigate.toThread(threadId), () => {})}
                >
                  <span className="min-w-0 flex-1 truncate">{t.name}</span>
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {t.failed ? "could not load" : [`${t.threads} ${t.threads === 1 ? "thread" : "threads"}`, t.working > 0 && `${t.working} working`, t.waiting > 0 && `${t.waiting} waiting on you`, t.archived && "archived"].filter(Boolean).join(" · ")}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.navPanel({ id: "teams", title: "Teams", icon: "Workflow", path: "teams", component: TeamsPage });
  const tab = { context: { kind: "thread" }, availability: "fixed", layout: "flush", useVisible: useIsCoordinator } as const;
  app.slots.experimental_tab({ ...tab, id: "threads", title: "Threads", icon: "ListTodo", component: ThreadsTab });
  app.slots.experimental_tab({ ...tab, id: "context", title: "Context", icon: "Folder", component: ContextTab });
  app.slots.experimental_threadAction({
    id: "add-to-team",
    title: "Add to team",
    icon: "UserRoundPlus",
    group: THREAD_ACTION_GROUPS.organize,
    useData: () => ({ teams: useTeams().data, add: useRpcMutation({ contract: rpcContract, method: "add_thread" }).mutate }),
    item: ({ thread, data }) => {
      const choices = (data.teams ?? []).flatMap((t) => (t.coordinatorId === null || t.archived ? [] : [{ id: t.coordinatorId, label: t.name }]));
      const isCoordinator = data.teams?.some((t) => t.coordinatorId === thread.id);
      if (isCoordinator || thread.parentThreadId !== null || thread.archivedAt !== null || thread.isHidden || choices.length === 0) return null;
      return {
        label: "Add to team",
        icon: "UserRoundPlus",
        choices: { items: choices },
        run: async ({ value }) => {
          if (value === undefined) return;
          try {
            await data.add({ coordinatorId: value, threadId: thread.id });
          } catch (error) {
            showErrorToast({ error, fallbackMessage: "Could not add the thread to the team" });
          }
        },
      };
    },
  });
});
