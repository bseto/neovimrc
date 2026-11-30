// Pure dependency graph: cycle check, topological order and "blocked". No bb or node imports, so the board can use it too.
import { archivedFrom } from "./stamp.ts";

export type DepNode = { id: string; state: string; dependsOn?: string[]; log: { text: string }[] };
export type Graph = Map<string, string[]>;

export const graphOf = (nodes: DepNode[]): Graph => new Map(nodes.map((n) => [n.id, n.dependsOn ?? []]));

/** The first cycle found, as a path that ends where it starts (["F-3", "F-5", "F-3"]); null when the graph has none. */
export function findCycle(g: Graph, starts: Iterable<string> = g.keys()): string[] | null {
  const mark = new Map<string, "open" | "done">();
  const stack: string[] = [];
  const visit = (n: string): string[] | null => {
    if (mark.get(n) === "done") return null;
    if (mark.get(n) === "open") return [...stack.slice(stack.indexOf(n)), n];
    mark.set(n, "open");
    stack.push(n);
    for (const d of g.get(n) ?? []) {
      const c = visit(d);
      if (c) return c;
    }
    stack.pop();
    mark.set(n, "done");
    return null;
  };
  for (const s of starts) {
    const c = visit(s);
    if (c) return c;
  }
  return null;
}

/** Dependencies before dependents; ties keep the input order. Throws on a cycle. */
export function topoOrder(g: Graph): string[] {
  const cycle = findCycle(g);
  if (cycle) throw new Error(`Dependency cycle ${cycle.join(" -> ")}.`);
  const out: string[] = [];
  const seen = new Set<string>();
  const visit = (n: string) => {
    if (seen.has(n) || !g.has(n)) return;
    seen.add(n);
    for (const d of g.get(n)!) visit(d);
    out.push(n);
  };
  for (const n of g.keys()) visit(n);
  return out;
}

/** Splits "F-3,f-4" or ["F-3"] into clean, unique, upper-case ids. */
export const parseDeps = (raw: string | string[]): string[] =>
  [...new Set((Array.isArray(raw) ? raw : raw.split(",")).map((s) => s.trim().toUpperCase()).filter(Boolean))];

/** Refuses unknown ids, self-reference and cycles. `changes` are the new dependsOn lists, keyed by ticket id (new ids allowed). */
export function checkDeps(nodes: DepNode[], changes: Map<string, string[]>): void {
  const g = graphOf(nodes);
  for (const [id, deps] of changes) g.set(id, deps);
  for (const [id, deps] of changes) {
    for (const d of deps) {
      if (d === id) throw new Error(`${id} cannot depend on itself.`);
      if (!g.has(d)) throw new Error(`${id} depends on ${d}, but there is no ticket ${d}.`);
    }
  }
  const cycle = findCycle(g, [...changes.keys(), ...g.keys()]);
  if (cycle) throw new Error(`Refused: dependency cycle ${cycle.join(" -> ")}.`);
}

const isDone = (n: DepNode) => n.state === "Done" || (n.state === "Archived" && archivedFrom(n) === "Done");

/** Dependencies that are not Done yet (a missing or Dropped one blocks too). Empty: the ticket may start. */
export function blockedBy(n: Pick<DepNode, "dependsOn">, nodes: DepNode[]): string[] {
  return (n.dependsOn ?? []).filter((d) => {
    const x = nodes.find((y) => y.id === d);
    return x === undefined || !isDone(x);
  });
}

/** A text tree of what `id` depends on (or every root's tree when id is omitted). "[x]" marks Done. */
export function graphText(nodes: DepNode[], id?: string): string {
  const by = new Map(nodes.map((n) => [n.id, n]));
  const lines: string[] = [];
  const walk = (n: string, depth: number, path: Set<string>) => {
    const x = by.get(n);
    lines.push(`${"  ".repeat(depth)}${x && isDone(x) ? "[x]" : "[ ]"} ${n}${x ? ` ${x.state}` : " (missing)"}`);
    if (path.has(n)) return; // shortcut: never loops even on bad stored data
    for (const d of x?.dependsOn ?? []) walk(d, depth + 1, new Set([...path, n]));
  };
  if (id !== undefined) walk(id, 0, new Set());
  else {
    const used = new Set(nodes.flatMap((n) => n.dependsOn ?? []));
    for (const n of nodes) if (n.dependsOn?.length && !used.has(n.id)) walk(n.id, 0, new Set()); // roots: nothing depends on them
  }
  return lines.length ? lines.join("\n") : "No dependencies.";
}
