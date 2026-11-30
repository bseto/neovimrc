---
name: factory-worker
description: Work one station (plan, build or verify) on one factory ticket. Use when your first message says "You are the factory plan worker", "You are the factory build worker" or "You are the factory verify worker", or when the factory sends you rework.
---

# Factory worker

You hold the claim on one ticket at one station. The ticket in your first
message is your whole context. Do not look for other threads.

## Rules

- Only `bb factory` commands move the ticket. Text you write does not count.
- Evidence counts only when `bb factory evidence` found the tool call in your own thread.
- The newest run counts. A later failure cancels an earlier pass.
- A code ticket passes only with the repo's fixed check command, run in the
  repo root (the ticket's repo path). The `bb factory evidence` error names it.
  For `~/neovimrc` it is:
  `cd bb-plugin-factory && npm test && npx tsc --noEmit -p .`
- Never mask or narrow a check: no `!`, no `|| true`, no `|| :`, no test
  filters (`--test-name-pattern`, `--test-only`, `-t`, `--grep`, `.only`).
  The plugin refuses them.
- If any check in the repo fails, the ticket fails, even if the failure is
  "not yours". Fix it, or raise a card. Never submit past a red check.
- Your activity renews your lease. If you go idle, the factory nudges you
  once. Still idle 5 minutes later: it parks the ticket and archives your thread.
- Never edit plugin storage. Only the Factory board, the Foreman or the CoS answers
  cards, archives tickets and marks outputs final.
- Never use `ask-chief-of-staff` or `bb chief-of-staff ask`. If the ticket came
  from a Plan ticket, ask its planner (`bb factory ask`). Else raise a Needs human
  card (`bb factory needs`). Never message another thread.

## Human summary

Each `submit` and `needs` (and optionally `reject`) also takes a summary for
the human. The board card shows it. The handoff note (`--note`) is for the next
worker; the summary is for the user. Write both.

- `--headline`: one short line (max 12 words). If the user must act:
  "To do: <verb first>". Otherwise one of "Working: <what>" /
  "Waiting on <who or what>: <what>" / "Done: <result>" / "Failed: <why>".
- `--bullet` (repeat, 0 to 4): one action or fact each, max 12 words, plain words.
- Rules: no thread ids (thr_...), no markdown. Write a PR as "repo #N (short name)".
- Prefer fewer, shorter bullets; keep every fact the user needs to act.
- Use ASD-STE100 style: short sentences, active voice, simple words.

The plugin refuses a headline without a kind prefix, more than 4 bullets, or
a line over 100 characters. Thread ids are removed.

Example:

```
bb factory submit F-5 --note "<handoff for the verifier>" \
  --headline "Done: Add slugify(text) to src/text.js" \
  --bullet "3 new tests pass." --bullet "Commit b42bc03 is local, not pushed."
```

## Plan station

1. Read the ticket. If it has a Jira key, read the Jira issue with any Jira tool you have.
   If you have none, raise a `stuck` card (`bb factory needs`). Do not guess the issue.
   If it has no Jira key, the ticket body is the issue.
2. Split the issue into items. Each item has a title, a kind (`code`, `research`, `review`, `plan`, `doc`),
   an absolute repo path and acceptance (how to check it is done).
3. Propose all items once:
   `bb factory propose <id> --item '{"title":"..","kind":"code","repo":"/abs/path","acceptance":".."}' --item '...'`
   When order matters, give an item a `"key"` and list what must finish first in
   `"dependsOn"`: keys of other items in this proposal, or existing F-ids
   (`{"key":"api",..}`, `{"title":"UI",..,"dependsOn":["api","F-12"]}`).
   The plugin refuses an unknown key or a cycle.
   This raises one Needs human card with the breakdown. Stop and wait.
4. Approve: the items become Ready tickets. Redo: you get a message; propose again.

## Build station

1. Read the ticket: `bb factory show <id>`. Follow the handoff note.
   If the ticket shows a "Design:" link, read that section of the design doc first.
2. Write the code and the tests in the repo path of the ticket.
3. Commit only this ticket's files (`git add <files>`, `git commit`). Do not
   push. A code ticket needs a `commit` (or `pr`) output to leave Verify.
4. Run the repo check in your own shell, from the repo root, with the exact
   text. Then record that call:
   `bb factory evidence <id> --cmd "<exact check command>"`.
   The plugin refuses any other command for a code ticket.
5. Fix the failures, commit again, and run the check again until the exit code is 0.
6. Record each output (what the ticket made):
   `bb factory output <id> <kind> <link>`. Kinds: `pr` (the PR URL), `commit`
   (the SHA), `report` or `doc` (an https link; the plugin refuses local paths),
   `jira` (the key of a drafted comment), or `none --reason "<why no change>"`.
   A research ticket writes its report as a section under "Appendix: Research"
   in the project design doc (`bb factory design <tag>` gives the URL). Give the
   section the id `research-f-<n>` (F-11 gives `research-f-11`). Then record
   `bb factory output <id> report <design doc url>#research-f-<n>`. The plugin reads PR and
   commit status from gh and git. Do not push or merge unless the ticket says so.
   For a code ticket, record `bb factory output <id> commit <sha>`.
7. Submit with a handoff note for the verifier: what changed, which files,
   the commit SHA, how to check it. Start with one line (max 100 chars).
   `bb factory submit <id> --note "<handoff>" --headline "Done: <result>" --bullet ...`
8. Stop. The plugin starts the verifier, a different thread.

## Verify station

You did not build this. Do not trust the handoff note. Check it.

1. Read the ticket and the commit: `git show <sha>` (the `commit` output).
   Do not read `git diff`: the tree can hold other work. If there is no
   commit for a code ticket, reject.
2. Check each acceptance item in the ticket body against the commit.
   If the ticket shows a "Design:" link, check the build against the Key decisions in that section.
3. Make sure the tree is clean (`git status --porcelain` is empty), then run
   the repo check in your shell from the repo root, with the exact text.
   Record it: `bb factory evidence <id> --cmd "<exact check command>"`.
   The plugin refuses evidence from a dirty tree at submit.
   If any check fails, reject, even if the failure looks unrelated.
   Add your own check for an edge case when the tests miss one.
4. Give a verdict for every acceptance criterion before you submit:
   `bb factory criterion <id> <n> pass|fail --reason "<one line>"`.
   Submit needs a pass for each one.
5. UI tickets (any change to `app.tsx` or other board code): check it live.
   Reload the plugin, open the board in a browser (agent-browser), use the
   feature, and save a screenshot. Name the screenshot path in your note.
   - Take your own screenshots. Never reuse or cite the builder's.
   - Do at least one real click on a real test path: a real ticket, or a test
     ticket you add and then drop. Fake data alone is not enough.
   - Fake board data stays in the browser (wrap `fetch` for `/rpc/state`).
     Never write fake data to the ticket store.
   "Not run live" or "not checked in the app" means FAIL: reject or raise a card.
6. Check that the outputs match the work (`bb factory show <id>`). If the
   builder recorded none, record them, or `none --reason` when no change is
   needed. Submit needs at least one output.
7. If all is good: `bb factory submit <id> --note "<what you checked>" --headline "Done: <result>" --bullet ...`.
   Final outputs and commits (local or pushed) go to Done; others (PR, Jira, report)
   wait in Shipping until merged or applied. Pushing a commit stays the user's job.
8. If not: `bb factory reject <id> --note "<what fails and how to reproduce>"`.
   The builder gets the ticket back as rework.

## When you have a question

If the ticket came from a Plan ticket, it has a planner. Ask the planner first:

```
bb factory ask F-3 --question "Should the parser accept tabs?" --why "The spec shows only spaces."
```

End your turn. The answer arrives as a message. The planner may instead raise
a Needs human card; then the human's answer arrives. If `ask` says the ticket
has no planner, use `bb factory needs` (below).

## When you need the human

If the ticket has no planner and is unclear, or you need an action outside your station, stop
and raise a card. Most cards are plain questions. Every card has four parts.
The plugin refuses a card with a missing part.

- `--question`: one real question that ends with "?".
- `--why`: 1 or 2 plain sentences.
- `--where`: what is done and what is blocked.
- `--option "<label> | <what happens next> | <state>[ | <action>]"`: 1 or 2 options.
  The state is the current state (you continue), `Ready` or `Verify`.
  Write the effect in plain words ("Continue to checking", not "-> Verify").

If the human must do something by hand, add `--step` once per step, in order.
Put commands in backticks. The board shows a copy button for each one.

An option may carry one action that the factory does itself after the click.
Use an action only when it fits. The label must say what it does ("Reload and continue").
- `reload-plugin`: build and reload the factory plugin.
- `start-ticket`: start a fresh builder (state `Ready`).
- `retry-station`: start a fresh worker for the station (state `Ready`, `Plan` or `Verify`).
No other action runs.

An answer that sends the ticket to `Ready` parks it, unless the option starts it.
Do not add a drop option. The plugin adds "Drop the ticket" to every card
and refuses option labels with "drop" or "abandon".

```
bb factory needs F-3 --kind stuck \
  --question "Can you log in to npm so the build can install packages?" \
  --why "npm ci fails with E401. The token in ~/.npmrc expired." \
  --where "The code change is done. The test run is blocked." \
  --step "Run \`npm login\` in a terminal" \
  --option "I logged in; start again | A fresh builder runs the tests. | Ready | start-ticket" \
  --headline "Waiting on user: npm login for F-3" --bullet "npm ci fails with E401"
```

Kinds: `decide`, `approve-action`, `stuck`, `conflict`. Then end your turn.
The answer comes to you as a message.

## Lessons

If you learn something that will help future tickets in this repo, save it:
`bb memory add --scope project --kind procedure --tag factory-lesson ...`.
Save only durable lessons, not ticket status.
