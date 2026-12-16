// Finds the PRs and artifacts of a thread from its event log.
import { execFile } from "node:child_process";
import { basename } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { ThreadPr } from "./team.ts";

export interface EventRow { seq: number | string; type: string; createdAt: number; data: unknown }
export interface Found { prUrls: string[]; artifacts: { url: string; name: string; at: number }[] }

const PR_URL = "https://github\\.com/[\\w.-]+/[\\w.-]+/pull/\\d+";
const isPrUrl = (u: string) => new RegExp(`^${PR_URL}$`).test(u);
// Path segments cannot hold a quote, a comma or "https:", so the match ends at the first URL.
const ARTIFACT_URL = "https://claude\\.ai/(?:[\\w.~-]+/)*artifact/[\\w-]+";
const isArtifactUrl = (u: string) => new RegExp(`^${ARTIFACT_URL}$`).test(u);
const FALLBACK_NAME = "Artifact";

/** One entry per URL: the newest `at`, and the known name when a later item has none. */
function mergeArtifacts(list: Found["artifacts"]): Found["artifacts"] {
  const m = new Map<string, Found["artifacts"][number]>();
  for (const a of list) {
    const p = m.get(a.url);
    m.set(a.url, { url: a.url, name: a.name === FALLBACK_NAME && p ? p.name : a.name, at: Math.max(a.at, p?.at ?? 0) });
  }
  return [...m.values()];
}
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" ? (v as Record<string, unknown>) : {});
const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);

export function scanEvents(rows: EventRow[]): Found {
  const prUrls = new Set<string>();
  const artifacts: Found["artifacts"] = [];
  for (const r of rows) {
    if (r.type !== "item/completed") continue;
    const item = obj(obj(r.data).item);
    if (item.type === "commandExecution") {
      const { command, aggregatedOutput } = item;
      if (item.status === "completed" && typeof command === "string" && /\bgh pr create\b/.test(command) && typeof aggregatedOutput === "string")
        for (const u of aggregatedOutput.match(new RegExp(PR_URL, "g")) ?? []) prUrls.add(u);
    } else if (item.type === "toolCall") {
      const text = typeof item.result === "string" ? item.result : JSON.stringify(item.result ?? "");
      const args = obj(item.arguments);
      let url: string | undefined;
      let name: string | undefined;
      if (item.tool === "Artifact") {
        url = new RegExp(`Published .* at (${ARTIFACT_URL})`).exec(text)?.[1];
        const file = str(args.file_path);
        name = str(args.description)?.slice(0, 80) ?? (file && basename(file));
      } else if (/artifact/i.test(str(item.server) ?? "") && (String(item.tool).startsWith("publish") || item.tool === "edit_version" || item.tool === "create_from_type")) {
        url = new RegExp(ARTIFACT_URL).exec(text)?.[0];
        name = str(args.title);
      }
      if (url) artifacts.push({ url, name: name ?? FALLBACK_NAME, at: r.createdAt });
    }
  }
  return { prUrls: [...prUrls], artifacts: mergeArtifacts(artifacts) };
}

const ghSchema = z.object({
  number: z.number(),
  title: z.string(),
  state: z.enum(["OPEN", "MERGED", "CLOSED"]),
  isDraft: z.boolean().optional(),
  url: z.string(),
  additions: z.number(),
  deletions: z.number(),
});

export function parseGhPr(url: string, json: unknown): ThreadPr {
  const m = new RegExp(`^https://github\\.com/([\\w.-]+/[\\w.-]+)/pull/\\d+$`).exec(url);
  if (!m) throw new Error(`not a PR url: ${url}`);
  const g = ghSchema.parse(json);
  const state = g.state === "OPEN" ? (g.isDraft ? "draft" : "open") : (g.state.toLowerCase() as "merged" | "closed");
  return { number: g.number, title: g.title, url, state, repo: m[1], additions: g.additions, deletions: g.deletions };
}

const execFileP = promisify(execFile);
const defaultGh = async (url: string) =>
  JSON.parse((await execFileP("gh", ["pr", "view", url, "--json", "number,title,state,isDraft,url,additions,deletions"], { timeout: 20_000 })).stdout);

const scanSchema = z.object({
  seq: z.number(),
  prUrls: z.array(z.string()),
  artifacts: z.array(z.object({ url: z.string(), name: z.string(), at: z.number() })),
});
type Scan = z.infer<typeof scanSchema>;
const storedPrSchema = z.object({
  number: z.number(), title: z.string(), url: z.string(), state: z.enum(["draft", "open", "merged", "closed"]),
  repo: z.string(), additions: z.number(), deletions: z.number(),
});

const OPEN_TTL = 10 * 60_000;
const MAX_IDS = 200; // experimental_listDescendants takes at most 200 ids
const MAX_GH = 20; // shortcut: 20 gh calls per refresh, the rest wait for the next one; raise it if teams get big
const settled = (p: ThreadPr) => p.state === "merged" || p.state === "closed";

interface Top { id: string; statusChangedAt: number; active: boolean }

export function createScanner(deps: {
  bb: BbPluginApi;
  onChange(): void;
  gh?: (url: string) => Promise<unknown>;
}): {
  /** Cached data at once. Starts a background refresh for threads that changed. */
  read(threads: Top[]): Promise<Map<string, { prs: ThreadPr[]; artifacts: Found["artifacts"] }>>;
} {
  const { bb, onChange, gh = defaultGh } = deps;
  const scans = new Map<string, Scan>();
  const stamps = new Map<string, number>(); // statusChangedAt at the last scan of a thread
  const prs = new Map<string, { pr: ThreadPr; at: number }>();
  const failed = new Map<string, number>(); // gh failures, so a bad PR does not use up the calls of every refresh
  let refreshing = false;
  let pending: { top: Map<string, Top>; family: Map<string, string[]> } | undefined; // reads that came during a refresh

  async function load(id: string) {
    if (scans.has(id)) return;
    try {
      const meta = await bb.sdk.threads.getPluginMetadata({ threadId: id });
      const stored = scanSchema.safeParse(obj(meta).scan).data;
      scans.set(id, stored ? { ...stored, artifacts: stored.artifacts.filter((a) => isArtifactUrl(a.url)) } : { seq: 0, prUrls: [], artifacts: [] });
    } catch (e) {
      bb.log.warn(`teams scan: metadata of ${id}: ${e}`);
    }
  }

  async function scanThread(id: string): Promise<boolean> {
    const s = scans.get(id);
    if (!s) return false;
    let cur = s;
    let changed = false;
    for (;;) {
      const rows = await bb.sdk.threads.events.list({ threadId: id, afterSeq: cur.seq, limit: 100, order: "asc", types: ["item/completed"] });
      if (rows.length === 0) break;
      const f = scanEvents(rows);
      const next: Scan = {
        seq: Number(rows[rows.length - 1].seq),
        prUrls: [...new Set([...cur.prUrls, ...f.prUrls])],
        artifacts: mergeArtifacts([...cur.artifacts, ...f.artifacts]),
      };
      changed = changed || next.prUrls.length !== cur.prUrls.length || JSON.stringify(next.artifacts) !== JSON.stringify(cur.artifacts);
      scans.set(id, next);
      cur = next;
      try {
        await bb.sdk.threads.updatePluginMetadata({ threadId: id, set: { scan: next } });
      } catch (e) {
        bb.log.warn(`teams scan: saving ${id}: ${e}`);
      }
      if (rows.length < 100) break;
    }
    return changed;
  }

  async function pass(job: NonNullable<typeof pending>, seen: Set<string>): Promise<boolean> {
    let changed = false;
    for (const t of job.top.values())
      for (const id of job.family.get(t.id) ?? []) {
        // An active thread is scanned on every read (new events only), so a PR made in a long turn shows at once.
        if (seen.has(id) || (!t.active && (stamps.get(id) ?? -1) >= t.statusChangedAt)) continue;
        seen.add(id);
        try {
          changed = (await scanThread(id)) || changed;
          if (scans.has(id)) stamps.set(id, t.statusChangedAt);
        } catch (e) {
          bb.log.warn(`teams scan: ${id}: ${e}`);
        }
      }
    const now = Date.now();
    const tried = (u: string) => prs.has(u) || failed.has(u);
    const due = urlsOf([...job.family.values()].flat())
      .filter((u) => {
        const hit = prs.get(u);
        const bad = failed.get(u);
        return !(hit && (settled(hit.pr) || now - hit.at < OPEN_TTL)) && !(bad !== undefined && now - bad < OPEN_TTL);
      })
      .sort((a, b) => Number(tried(a)) - Number(tried(b)));
    for (const url of due.slice(0, MAX_GH)) {
      const hit = prs.get(url);
      try {
        const pr = parseGhPr(url, await gh(url));
        changed = changed || JSON.stringify(hit?.pr) !== JSON.stringify(pr);
        prs.set(url, { pr, at: Date.now() });
        failed.delete(url);
        if (settled(pr)) await bb.storage.kv.set(`pr/${url}`, pr);
      } catch (e) {
        failed.set(url, Date.now());
        bb.log.warn(`teams scan: gh ${url}: ${e}`);
      }
    }
    return changed;
  }

  async function refresh(top: Top[], family: Map<string, string[]>) {
    refreshing = true;
    let changed = false;
    const seen = new Set<string>(); // one scan per thread, however many reads are waiting
    const take = () => {
      const p = pending;
      pending = undefined;
      return p;
    };
    try {
      for (let job: typeof pending = { top: new Map(top.map((t) => [t.id, t])), family }; job; job = take())
        changed = (await pass(job, seen)) || changed;
    } finally {
      refreshing = false;
    }
    if (changed) onChange();
  }

  const urlsOf = (ids: string[]) => [...new Set(ids.flatMap((id) => scans.get(id)?.prUrls ?? []))].filter(isPrUrl);

  return {
    async read(top) {
      const chunks = Array.from({ length: Math.ceil(top.length / MAX_IDS) }, (_, i) => top.slice(i * MAX_IDS, (i + 1) * MAX_IDS));
      const rows = (
        await Promise.all(
          chunks.map((c) =>
            bb.sdk.threads
              .experimental_listDescendants({ threadIds: c.map((t) => t.id), includeArchived: true, includeHidden: true })
              .then((r) => r.threads)
              .catch((e) => {
                bb.log.warn(`teams scan: descendants: ${e}`);
                return [];
              }),
          ),
        )
      ).flat();
      // A child has no statusChangedAt here, so it is scanned when its top thread changes.
      const family = new Map(top.map((t) => [t.id, [t.id, ...(rows.find((r) => r.threadId === t.id)?.descendantIds ?? [])]]));
      const ids = [...new Set([...family.values()].flat())];
      await Promise.all(ids.map(load));
      await Promise.all(urlsOf(ids).filter((u) => !prs.has(u)).map(async (url) => {
        const stored = storedPrSchema.safeParse(await bb.storage.kv.get(`pr/${url}`).catch(() => undefined));
        if (stored.success && settled(stored.data)) prs.set(url, { pr: stored.data, at: Date.now() });
      }));
      if (refreshing) {
        pending ??= { top: new Map(), family: new Map() };
        for (const t of top) pending.top.set(t.id, t);
        for (const [k, v] of family) pending.family.set(k, v);
      } else refresh(top, family).catch((e) => bb.log.warn(`teams scan: refresh: ${e}`));
      return new Map(top.map((t) => {
        const mine = family.get(t.id) ?? [];
        const artifacts = mergeArtifacts(mine.flatMap((id) => scans.get(id)?.artifacts ?? []));
        return [t.id, { prs: urlsOf(mine).flatMap((u) => prs.get(u)?.pr ?? []), artifacts }];
      }));
    },
  };
}
