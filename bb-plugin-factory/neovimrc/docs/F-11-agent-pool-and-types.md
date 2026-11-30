# F-11: Agent pool vs new agent per station, and agent types

Research only. No code changed. Code read: `server.ts`, `lib/factory.ts` in `bb-plugin-factory`.

## Recommendations

1. **Pool of warm agents: do not adopt.** Keep one new thread per station.
2. **Agent types: adopt a small version.** Add a per-station profile (model, reasoning level, permission mode). Add a `research` profile. Keep the same skill, the same tools and the same brief.

## How workers start today (checked in the code)

- `dispatch()` in `server.ts` (about line 223) claims the ticket, then calls `bb.sdk.threads.spawn(...)`.
- Each spawn is a new thread with a new context. The first prompt is `brief(t, station)`: a fixed line, plus the ticket text.
- The spawn passes: `projectId`, `environment` (unmanaged path of the repo), `title`, `prompt`, `pluginMetadata {ticket, station}`, and the Foreman as parent (`parentNotifications: "stuck"`).
- The spawn passes **no** `model`, `provider`, `reasoning level` or `permission mode`. The worker gets the project's remembered defaults.
- Only the Foreman sets a model (`FOREMAN_MODEL = "claude-sonnet-5-5"`, `makeForeman()`).
- Station comes from `stationFor(t)`: `build` or `verify`. The prompt differs only by the word in the first line. The skill `factory-worker` has both station rules in one file.
- Rework is the one case of reuse. `dispatch()` sends the rework to `t.builderThreadId` with `say()`. The same builder thread continues with its old context.
- Verify must be a different thread. `claim()` in `lib/factory.ts` refuses a verifier equal to `builderThreadId`.
- Stall recovery: the stall ladder nudges at 1 lease, requeues at 2 leases (the thread is stopped, a new thread starts at the next dispatch), and raises Needs human after 3 attempts (`MAX_ATTEMPTS`).
- Done tickets: the plugin archives the worker threads (`archiveLater`).
- A ticket has one kind of work. There is no ticket-kind field. Research tickets like F-11 use the build station.

## Question 1: Pool vs new agent each time

| Factor | New thread per station (today) | Warm pool |
|---|---|---|
| Cost | Pays brief + skill load each time. Small: the brief is one ticket. | Idle threads hold context. Context grows with each ticket, so each turn costs more. Prompt cache expires after idle time, so the "warm" gain is mostly lost. |
| Speed | Start-up is a few seconds. A ticket runs for minutes. | Saves the few seconds. Adds queueing and a free-slot search. |
| Context drift | None. Each ticket starts clean. | High. Old tickets, old repo state and old decisions leak in. The ticket is meant to be the "whole context". |
| Verify independence | Built in. | Needs a rule so a pool member never verifies its own work or a ticket from the same pool context. |
| Failure recovery | Simple. Stop the thread, claim again, spawn new. No state to repair. | A stuck or bloated member needs a reset (`clearContext`) or a replace. Leases would need to track a member, not a ticket. |
| Code size | Exists. | New pool state, member health checks, a reuse policy. |

Evidence from this repo: the Foreman is the one long-lived thread, and it already needs a reset when it passes 40% of its context window (`thread.idle` handler). A pool of workers would need the same logic, once per member.

**Recommendation: no pool.** The saved start-up time is small compared to a ticket run. Drift and independence risks are real.

**What to keep:** reuse for rework only. The builder already holds the context of its own change, so reuse is useful there. Add one guard: if the builder thread is archived, errored or over about 60% of its context, spawn a new builder with the handoff note instead of calling `say()`. Today `dispatch()` does not check this.

**When to revisit:** if measured start-up time (spawn to first tool call) is above about 30 seconds, or the project needs a cache win on a big shared repo prompt. Measure first.

## Question 2: Agent types per station or ticket kind

What a type can change, and what the SDK allows today:

| Lever | Available in `threads.spawn` / `bb thread spawn` | Notes |
|---|---|---|
| Prompt | yes (`prompt`) | Today one line plus ticket. The skill file holds both stations. |
| Model | yes (`--model`) | Foreman already uses it. |
| Reasoning level | yes (`--reasoning-level`) | |
| Permission mode | yes (`--permission-mode`: accept-edits, auto, full) | |
| Plan mode | yes (`--plan`) | Proposes a plan for approval before it acts. This conflicts with a worker that runs alone. Do not use for workers. |
| Tool allow-list | **not seen** in the spawn options | Real tool limits need a provider or SDK feature. Not available to the plugin today. |
| Provider | yes (`--provider`) | |

Proposed profiles (the station stays `build` or `verify`; `kind` is new on the ticket):

| Type | Used for | Prompt change | Model / reasoning | Permissions |
|---|---|---|---|---|
| `build` | code and doc tickets | Today's brief. | Default model, medium reasoning. | `accept-edits` or `auto`, as the project default. |
| `verify` | verify station | Add: "Do not trust the note. Run the checks. Reject on doubt." Remove build wording. | A different model or at least equal strength. High reasoning. A different model also gives a different bias from the builder. | Read-mostly. Same mode, but the prompt forbids editing the repo. Hard limits need the tool allow-list. |
| `research` | tickets with no code (like F-11) | "Output is a report. Do not change code. Record `report` or `none`." | Strong model, high reasoning. Larger context. | Same mode. Prompt says no repo edits. |
| `plan` | tickets that need a plan before build | "Output is a plan doc and a split into tickets." | Strong model, high reasoning. | Same as research. |

Honest limit: a profile gives real value for **model, reasoning and prompt**. It does **not** give real tool restriction until the SDK supports an allow-list. Until then, "read-only" is a prompt rule only. The station gates (evidence must come from the worker's own thread, a verifier must be a different thread) already catch most bad output.

**Recommendation: adopt, in two steps.**

1. **Now (small):** a per-station profile table in the plugin: `{build: {...}, verify: {...}}` with `model`, `reasoningLevel`, `permissionMode`. Pass them in `threads.spawn`. Make the verify profile use a model different from build. This is the biggest gain for the least code.
2. **Later (only if tickets show the need):** add a ticket `kind` (`code`, `research`, `plan`) with its own brief and skill section. Today `research` can be a build ticket with `none` or `report` output, so this is not urgent.

## Changes needed if we adopt

**For no-pool plus the rework guard:**

- `server.ts` `dispatch()`: before the `reuse` branch, call `threads.get` and `threads.context` on `builderThreadId`. If it is archived, in error, or over the context limit, set `reuse = null` and spawn a new builder with the handoff note in the brief.
- `lib/factory.ts` `claim()`: allow a rework claim by a new builder thread. It now throws when `threadId !== t.builderThreadId`. Update `builderThreadId` on the new claim. Update tests in `lib/factory.test.ts` and `server.test.ts`.
- Add a `spawn start → first tool call` timing log, to decide later about a pool.

**For per-station profiles (step 1):**

- `server.ts`: add a `PROFILES` constant (or plugin settings) keyed by station. Spread it into the `threads.spawn` call in `dispatch()`.
- Plugin settings: add `buildModel`, `verifyModel`, reasoning level and permission mode, next to `leaseMinutes`. Check valid model ids with `bb provider models`.
- `brief()`: add a station-specific paragraph. Keep the `factory-worker` skill as the shared rules.
- `skills/factory-worker/SKILL.md`: no change needed for step 1.
- Tests in `server.test.ts`: assert that the spawn call for `verify` carries the verify profile.
- `PLUGIN_OVERVIEW.md`: document the profiles (current state only).

**For ticket kinds (step 2):**

- `lib/factory.ts`: add `kind` to `Ticket`. Default `code`. Add it to `bb factory add` and the board form.
- `server.ts`: pick the profile by `(kind, station)`. Choose the brief text by kind.
- `skills/`: add a short section per kind, or one skill per kind.
- Add the tool allow-list to the profile when the SDK supports it. Raise this with the bb SDK owner.

## Assumptions and not checked

- I did not measure real spawn time, token cost or cache hit rate. The cost and speed rows rest on code reading and general behavior, not on data.
- I did not confirm that `--model` and `--permission-mode` map 1:1 to the SDK `threads.spawn` fields. The Foreman spawn uses `model`, so `model` is confirmed. The CLI help lists the others.
- I did not find a tool allow-list option. It may exist in a provider setting I did not see.
