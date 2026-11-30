/** Time shown on a card: a Done ticket shows when it became Done (from its log); others show the last log entry. */
export function stampAt(t: { state: string; log: { at: number; text: string }[] }): number | null {
  const l = t.log;
  const done = t.state === "Done" ? [...l].reverse().find((e) => e.text.endsWith("-> Done")) : undefined;
  return (done ?? l.at(-1))?.at ?? null;
}

/** Where a Done or Archived card links: the first report, doc, PR or commit output. A file path links through the repo; none and jira give no link. */
export function artifactHref(t: { repo: string; outputs: { kind: string; link: string }[] }): string | null {
  const o = t.outputs.find((x) => x.kind !== "none" && x.kind !== "jira" && x.link !== "");
  if (o === undefined) return null;
  if (/^https?:\/\//.test(o.link)) return o.link;
  return o.kind === "commit" ? null : `file://${o.link.startsWith("/") ? o.link : `${t.repo}/${o.link}`}`; // shortcut: a commit SHA has no URL without a remote; the chip still shows it
}

/** The state an Archived ticket returns to: Dropped if it was archived from Dropped, else Done. */
export function archivedFrom(t: { log: { text: string }[] }): "Done" | "Dropped" {
  return [...t.log].reverse().find((e) => e.text.startsWith("archived"))?.text === "archived from Dropped" ? "Dropped" : "Done";
}
