// The team model shared by the server and the app: thread states and the RPC contract.
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const MAX_INSTRUCTIONS = 16_000;
const WEEK = 7 * 24 * 60 * 60 * 1000;

/** The groups of the Threads tab, in display order. */
export const STATES = ["Ready for review", "Waiting on you", "Working", "Landing", "Idle", "Resolved"] as const;
export type State = (typeof STATES)[number];

const prSchema = z.object({
  number: z.number(),
  title: z.string(),
  url: z.string(),
  state: z.enum(["draft", "open", "merged", "closed"]),
  checks: z.string(),
  /** Queued to merge, or approved with auto-merge on. */
  landing: z.boolean(),
});
export type Pr = z.infer<typeof prSchema>;

/** A manual resolve or reopen, stored on the thread. Activity after `at` outdates a resolve. */
export const markSchema = z.object({ resolved: z.boolean(), at: z.number() });
export type Mark = z.infer<typeof markSchema>;

const threadPrSchema = z.object({
  number: z.number(),
  title: z.string(),
  url: z.string(),
  state: z.enum(["draft", "open", "merged", "closed"]),
  /** owner/name */
  repo: z.string(),
  additions: z.number(),
  deletions: z.number(),
});
export type ThreadPr = z.infer<typeof threadPrSchema>;

const memberSchema = z.object({
  id: z.string(),
  title: z.string(),
  state: z.enum(STATES),
  pr: prSchema.nullable(),
  prs: z.array(threadPrSchema),
  status: z.string().nullable(),
  at: z.number(),
});
export type Member = z.infer<typeof memberSchema>;

const teamSchema = z.object({
  projectId: z.string(),
  name: z.string(),
  coordinatorId: z.string().nullable(),
  archived: z.boolean(),
  threads: z.number(),
  working: z.number(),
  waiting: z.number(),
  /** bb gave an error for this project, so the counts are unknown. */
  failed: z.boolean(),
});
export type Team = z.infer<typeof teamSchema>;

const artifactSchema = z.object({ threadId: z.string(), url: z.string(), name: z.string(), at: z.number() });
const fileSchema = z.object({ threadId: z.string(), title: z.string(), path: z.string(), name: z.string(), at: z.number() });
const coordinatorInput = z.object({ coordinatorId: z.string() });
/** A new text, and the stored text that the edit started from. */
const edit = z.object({ base: z.string(), text: z.string().max(MAX_INSTRUCTIONS) });

export const rpcContract = defineRpcContract({
  teams: { input: z.null(), output: z.array(teamSchema), tags: () => ["teams"] },
  start: { input: z.looseObject({ projectId: z.string() }), output: z.object({ threadId: z.string(), created: z.boolean() }) },
  open: { input: z.object({ projectId: z.string() }), output: z.object({ threadId: z.string().nullable() }) },
  members: { input: coordinatorInput, output: z.array(memberSchema), tags: () => ["teams"] },
  resolve: { input: z.object({ threadId: z.string(), resolved: z.boolean() }), output: z.null() },
  context: { input: coordinatorInput, output: z.object({ instructions: z.string(), memory: z.string() }), tags: () => ["context"] },
  save_context: {
    input: z.object({ coordinatorId: z.string(), instructions: edit.optional(), memory: edit.optional() }),
    output: z.null(),
  },
  files: {
    input: coordinatorInput,
    output: z.object({ artifacts: z.array(artifactSchema), files: z.array(fileSchema) }),
    tags: () => ["files"],
  },
  add_thread: { input: z.object({ coordinatorId: z.string(), threadId: z.string() }), output: z.null() },
});

const ORDER = ["merged", "open", "draft", "closed"] as const;

/** For example "34 merged · 5 closed". */
export function prCounts(prs: Pick<ThreadPr, "state">[]): string {
  return ORDER.map((s) => [prs.filter((p) => p.state === s).length, s] as const)
    .filter(([n]) => n > 0)
    .map(([n, s]) => `${n} ${s}`)
    .join(" · ");
}

export function matches(m: Pick<Member, "title" | "status">, query: string): boolean {
  const q = query.toLowerCase();
  return m.title.toLowerCase().includes(q) || (m.status ?? "").toLowerCase().includes(q);
}

type Interaction = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["interactions"]["get"]>>;

/** The question and answer of a resolved interaction, or null when it is not a resolved question. */
export function decisionOf(i: Interaction): { question: string; answer: string } | null {
  if (i.status !== "resolved" || i.resolution === null) return null;
  const { payload, resolution } = i;
  if (payload.kind === "user_question" && "kind" in resolution && resolution.kind === "user_answer") {
    const answer = payload.questions
      .map((q) => {
        const a = resolution.answers[q.id];
        const picked = (a?.selected ?? []).map((v) => q.options?.find((o) => o.value === v)?.label ?? v);
        return [...picked, ...(a?.freeText ? [a.freeText] : [])].join(", ");
      })
      .filter((x) => x !== "")
      .join("; ");
    return { question: payload.questions.map((q) => q.prompt).join(" / "), answer };
  }
  if ("kind" in resolution && resolution.kind === "plugin_submitted" && payload.kind === "plugin") {
    const d = resolution.description;
    return { question: payload.title, answer: d?.detail ?? d?.title ?? "" };
  }
  return null;
}

/** The fields of a bb thread list row that decide its state. */
export interface ThreadFacts {
  status: string;
  hasPendingInteraction: boolean;
  queuedWork: string;
  statusChangedAt: number;
  activity: { activeBackgroundAgentCount: number; activeWorkflowCount: number };
}

export const isRunning = (t: Pick<ThreadFacts, "status" | "activity">) =>
  ["pending", "starting", "active", "stopping"].includes(t.status) || t.activity.activeBackgroundAgentCount + t.activity.activeWorkflowCount > 0;

export function stateOf(t: ThreadFacts, pr: Pr | null, mark: Mark | null, now: number): State {
  if (t.hasPendingInteraction) return "Waiting on you";
  if (isRunning(t)) return "Working";
  if (mark?.resolved && mark.at >= t.statusChangedAt) return "Resolved";
  if (t.status === "error" || t.queuedWork === "failed") return "Waiting on you";
  if (pr?.state === "open") return pr.landing ? "Landing" : "Ready for review";
  if (now - Math.max(t.statusChangedAt, mark?.at ?? 0) > WEEK) return "Resolved";
  return "Idle";
}
