# F-40: Planner lifetime, cost, and chat after shutdown

Status: research only. No code changed. Numbers marked "est." are estimates, not measurements.

## Today
- Each station visit gets a new thread (`server.ts` `dispatch`). The plan worker is one-shot: it proposes, then waits for the card.
- Rework goes to the builder, not the planner. `reject` sets `rework` and keeps `builderThreadId` (`lib/factory.ts`). `dispatch` then sends the rework to that same builder thread. It does not spawn a new one.
- `archiveWorkers` archives builder and verifier threads at Done or Dropped.
- A plan worker is archived only when the human drops the ticket from its card: `answer` passes the claim holder to `archiveWorkers`. At Done (plan approved), the plan worker stays open.
- The ticket carries the context (handoff note, evidence). No thread needs to live for that.
- Only the Foreman is long-lived. It is cleared when idle and over 40% of its context window (`thread.idle` handler).
- Each Foreman session gets the board brief (all open tickets) and its last handoff note through `contributeInstructions`. So a cleared Foreman wakes with the board, not only the note.

## What the SDK gives us
- `threads.context` returns `usedTokens` and `modelContextWindow`. It also has cache read/write counts and `promptCacheTtlMs`.
- `threads.clearContext`, `compact`, `archive`, `unarchive` exist. `thread.idle` and `thread.unarchived` events exist.
- An idle thread runs no model. It costs nothing until the next message.
- A message to an idle thread re-sends the whole context. If the prompt cache expired, the full context is written to the cache again. A 1-hour cache write costs 2x base input (a 5-minute write costs 1.25x). If the cache is warm, it is billed at 0.1x (cache read).

## When a planner should shut down
Shut down on the first of these:
1. **Last ticket ships.** Every ticket the planner proposed is Done, Dropped or Archived.
2. **Idle limit.** No event for 60 minutes and no ticket in Build, Verify or Needs human.
3. **Context limit.** Over 40% of the window: save a handoff note, then clear (same rule as the Foreman).

Do not shut down while the planner's own proposal card is open. A Redo answer goes back to the planner. Rework after Verify goes to the builder, so it does not need the planner.

## What keeping it alive costs
Assumption (est.): planner context 40k tokens after Jira read and breakdown. Opus 5.5, high effort.

| Choice | Cost per wake | Notes |
|---|---|---|
| Idle thread, cache warm (under TTL) | ~40k x 0.1 = 4k input-equivalent | Cheap. Only if a wake comes within the TTL. |
| Idle thread, cache expired | ~40k x 2 = 80k input-equivalent | Typical for a wake after 1 hour (1-hour cache write). |
| New thread from handoff note | ~3k note + ~10k skill and Jira re-read = ~13k; 13k x 2 = 26k input-equivalent | About 3x cheaper than a cold wake. |
| Idle thread, no wake | 0 | The only cost is a thread slot in the list. |

Rule of thumb (est.): a cold wake of a 40k context costs about as much as 3 fresh starts. Keep a planner alive only if a wake is likely within the cache TTL. Otherwise revive from the note.

Clears: a clear drops the context to 0. The next wake pays only the note. Clear when over 40% (the Foreman rule), or at shutdown.

## What the user sees after shutdown
- The planner thread is archived, not deleted. Its transcript stays.
- The ticket window (mockup 2, F-14 card) shows the planner chat as a **read-only transcript**. The composer is replaced by a line: "Planner shut down: last ticket shipped."
- A **Revive planner** button sits in that line. It starts a new plan worker with the ticket's handoff note and the old planner's summary. It does not unarchive the old thread, so the old transcript stays unchanged.
- Phone (400px): the window is a full-screen sheet. The button spans the full width below the transcript.

## Recommendation
- Shut down when the last proposed ticket ships, or after **60 min idle** with nothing in flight.
- Use **40%** of the context window as the clear point.
- Save a handoff note (max 20 lines, like the Foreman) before any shutdown or clear. Give the revived planner its open tickets too, the way the Foreman gets the board brief.
- Archive with the existing `archiveWorkers` path. Add the plan thread id to the ticket so it is found at Done, not only at Drop.
- Revive from the note, never by waking a cold thread: ~26k input-equivalent against ~80k (est.).
- Measure first: log `usedTokens` and cache counts per wake for one week, then replace the est. numbers above.

## Not checked
- No live UI check was needed: this ticket has no UI change.
- The 40k context size, the 60 min limit and the price ratios are assumptions.
