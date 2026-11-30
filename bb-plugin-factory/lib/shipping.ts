// The Shipping agent's rules: read-only gh, and when a PR needs the human. No bb imports, so node --test runs it.
// The agent never comments, replies, reviews, pushes, merges, closes or re-runs CI. It only reads, then raises a card.
import { raiseNeeds, type Output, type Ticket } from "./factory.ts";

/** The only gh subcommands the watcher may run. Every one reads. */
export const READ_ONLY_GH: readonly (readonly string[])[] = [["pr", "view"], ["pr", "checks"]];

/** Throws unless argv is `gh <allowed read-only subcommand> ...`. Every gh call in the plugin goes through this. */
export function assertReadOnlyGh(argv: string[]): void {
  const ok = argv[0] === "gh" && READ_ONLY_GH.some((p) => p.every((w, i) => argv[i + 1] === w)) && !argv.some((a) => /^--(web|comment|body|merge|close)\b/.test(a));
  if (!ok) throw new Error(`Refused: the Shipping agent only runs read-only gh (${READ_ONLY_GH.map((p) => `gh ${p.join(" ")}`).join(", ")}); got \`${argv.join(" ")}\`.`);
}

/** What the watcher read from one PR. `failing` names the failed checks; `feedback` is every review comment or review body. */
export type PrRead = { failing: string[]; feedback: { author: string; body: string; url: string }[] };

/** Short key of what was last flagged; the same key never raises a second card. */
const keyOf = (r: PrRead) => `${r.failing.slice().sort().join(",")}|${r.feedback.length}`;

/**
 * Looks at one PR output of a Shipping ticket. A new failure or new feedback moves the ticket to Needs human
 * with the fixed card (question, why, where, options). Returns true when it raised a card. Raising a card is
 * the only change it makes; it never touches the PR or the branch.
 */
export function watchPr(t: Ticket, o: Output, r: PrRead, now: number): boolean {
  if (t.state !== "Shipping" || o.kind !== "pr" || o.final) return false;
  const key = keyOf(r);
  const [seenFail, seenCount] = (o.seen ?? "|0").split("|");
  const newFail = r.failing.length > 0 && r.failing.slice().sort().join(",") !== seenFail;
  const newFeedback = r.feedback.length > Number(seenCount);
  if (!newFail && !newFeedback) {
    if (r.failing.length === 0) o.seen = key; // a fixed failure re-arms the watcher
    return false;
  }
  o.seen = key;
  const last = r.feedback.at(-1);
  const fixTo = newFail ? "the failing checks" : "the review comments";
  raiseNeeds(t, {
    kind: "decide",
    ask: newFail ? `CI failed on ${o.link}. What should happen?` : `New review comments on ${o.link}. What should happen?`,
    why: newFail ? `${r.failing.length} check${r.failing.length === 1 ? "" : "s"} failed: ${r.failing.slice(0, 3).join(", ")}.` : `${r.feedback.length} comment${r.feedback.length === 1 ? "" : "s"} so far. Latest by ${last?.author ?? "a reviewer"}.`,
    where: `${t.id} is built and verified. The PR is not final. ${newFail ? "Failing checks" : "Latest comment"}: ${newFail ? r.failing.join(", ") : `${last?.body.replace(/\s+/g, " ").slice(0, 160) ?? ""} ${last?.url ?? ""}`}. Link: ${o.link}`,
    options: [
      { label: "Send back for a fix", to: "Ready", effect: `A fresh builder reads ${fixTo} and fixes them.`, action: "start-ticket" },
      { label: "Keep watching", to: "Shipping", effect: "No change to the PR. The agent stays quiet until something new happens." },
    ],
  }, now);
  t.summary = { headline: `To do: ${newFail ? "look at the CI failure" : "read the review comments"} on ${t.id}`, bullets: [newFail ? `Failed: ${r.failing.slice(0, 3).join(", ")}` : `${r.feedback.length} comments on the PR`], at: now };
  return true;
}

/** Reads the gh JSON of `pr view --json statusCheckRollup,comments,reviews` into what the watcher needs. */
export function readPr(json: { statusCheckRollup?: { name?: string; context?: string; conclusion?: string | null; state?: string | null }[] | null; comments?: { author?: { login?: string }; body?: string; url?: string }[] | null; reviews?: { author?: { login?: string }; body?: string; url?: string }[] | null }): PrRead {
  const bad = ["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"];
  const failing = (json.statusCheckRollup ?? []).filter((c) => bad.includes((c.conclusion || c.state || "").toUpperCase())).map((c) => c.name || c.context || "check");
  const feedback = [...(json.comments ?? []), ...(json.reviews ?? [])].filter((c) => (c.body ?? "").trim() !== "").map((c) => ({ author: c.author?.login ?? "reviewer", body: c.body ?? "", url: c.url ?? "" }));
  return { failing, feedback };
}
