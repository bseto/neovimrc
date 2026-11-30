// Pure helpers for the Items page: split a draft's plan text from its acceptance checks, and lay out the drafts as a graph.
import { findCycle, topoOrder } from "./deps.ts";

const ACCEPT = /^\s*(#+\s*)?(\*\*)?Acceptance checks\b/i;
const HEADING = /^\s*(#+\s|\*\*\w)|^\s*\w[\w ]*:\s*$/; // same section end as acceptanceOf in factory.ts

/** The plan text without its "Acceptance checks" section, and that section's lines without bullets. */
export function splitPlan(body: string): { plan: string; checks: string[] } {
  const lines = body.split("\n");
  const i = lines.findIndex((l) => ACCEPT.test(l));
  if (i < 0) return { plan: body, checks: [] };
  let j = i + 1;
  while (j < lines.length && !HEADING.test(lines[j])) j++;
  const checks = lines.slice(i + 1, j).map((l) => l.replace(/^\s*([-*•]|\d+[.)])\s*(\[[ x]\]\s*)?/i, "").trim()).filter(Boolean);
  return { plan: [...lines.slice(0, i), ...lines.slice(j)].join("\n").replace(/\n{3,}/g, "\n\n").trim(), checks };
}

/** Puts the checks back as a "## Acceptance checks" section, before "Out of scope" when the plan has it (the plan text order). */
export function joinPlan(plan: string, checks: string[]): string {
  const sec = ["## Acceptance checks", ...checks.map((c) => c.trim()).filter(Boolean).map((c) => `- ${c}`)].join("\n");
  const lines = plan.trim().split("\n");
  const o = lines.findIndex((l) => /^\s*(#+\s*)?(\*\*)?Out of scope\b/i.test(l));
  if (o < 0) return `${plan.trim()}\n\n${sec}`;
  return [lines.slice(0, o).join("\n").trimEnd(), sec, lines.slice(o).join("\n")].join("\n\n");
}

export type GraphNode = { key: string; level: number; row: number; bad: boolean };
export type GraphEdge = { from: string; to: string; bad: boolean };

/** Drafts in topological order (input order on a cycle), a column per depth, and the cycle in red. Deps on F-ids are left out. */
export function draftGraph(drafts: { key: string; dependsOn?: string[] }[]): { nodes: GraphNode[]; edges: GraphEdge[]; cycle: string[] | null } {
  const keys = new Set(drafts.map((d) => d.key));
  const g = new Map(drafts.map((d) => [d.key, (d.dependsOn ?? []).filter((x) => keys.has(x))]));
  const cycle = findCycle(g);
  const order = cycle ? [...g.keys()] : topoOrder(g);
  const level = new Map<string, number>();
  const depth = (k: string, path: Set<string>): number => {
    if (level.has(k)) return level.get(k)!;
    if (path.has(k)) return 0; // back edge of a cycle
    const v = Math.max(-1, ...g.get(k)!.map((d) => depth(d, new Set([...path, k])))) + 1;
    level.set(k, v);
    return v;
  };
  const rows = new Map<number, number>();
  const nodes = order.map((key) => {
    const l = depth(key, new Set());
    const row = rows.get(l) ?? 0;
    rows.set(l, row + 1);
    return { key, level: l, row, bad: cycle?.includes(key) ?? false };
  });
  const inCycle = (from: string, to: string) => !!cycle && cycle.some((c, i) => c === from && cycle[i + 1] === to);
  const edges = [...g].flatMap(([from, deps]) => deps.map((to) => ({ from, to, bad: inCycle(from, to) })));
  return { nodes, edges, cycle };
}
