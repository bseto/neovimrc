/** Time shown on a card: a Done ticket shows when it became Done (from its log); others show the last log entry. */
export function stampAt(t: { state: string; log: { at: number; text: string }[] }): number | null {
  const l = t.log;
  const done = t.state === "Done" ? [...l].reverse().find((e) => e.text.endsWith("-> Done") && !e.text.startsWith("unarchived")) : undefined;
  return (done ?? l.at(-1))?.at ?? null;
}

/** The output a Done or Archived card opens: the first report, doc, PR or commit. -1 when none (none and jira do not count). */
export function artifactIndex(t: { outputs: { kind: string; link: string }[] }): number {
  return t.outputs.findIndex((x) => x.kind !== "none" && x.kind !== "jira" && x.link !== "");
}

/** The state an Archived ticket returns to: Dropped if it was archived from Dropped, else Done. */
export function archivedFrom(t: { log: { text: string }[] }): "Done" | "Dropped" {
  return [...t.log].reverse().find((e) => e.text.startsWith("archived"))?.text === "archived from Dropped" ? "Dropped" : "Done";
}

/** The body's "To do:" line, else its first sentence. */
export function toDo(body: string): string {
  const line = /^\s*to do:\s*(.+)$/im.exec(body)?.[1] ?? body.trim();
  return (/^.*?[.!?](?=\s|$)/s.exec(line)?.[0] ?? line).replace(/\s+/g, " ").trim();
}

/** v1 is the criteria the ticket was made with; each acceptance change in its history adds one. */
export const criteriaVersion = (t: { history?: { field: string }[] }) => 1 + (t.history ?? []).filter((h) => h.field === "acceptance").length;
