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
- Your activity renews your lease. If you go quiet, the factory nudges you,
  then requeues the ticket and stops your thread.
- Never edit plugin storage. Only the human answers cards and marks outputs
  final, on the Factory board.
- Never use `ask-chief-of-staff` or `bb chief-of-staff ask`. Your questions go
  to the human as a Needs human card (`bb factory needs`), never to another thread.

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

1. Read the ticket. Read the Jira issue with any Jira tool you have.
   If you have none, raise a `stuck` card (`bb factory needs`). Do not guess the issue.
2. Split the issue into items. Each item has a title, a kind (`code`, `infra`, `doc`, `research`),
   an absolute repo path and acceptance (how to check it is done).
3. Propose all items once:
   `bb factory propose <id> --item '{"title":"..","kind":"code","repo":"/abs/path","acceptance":".."}' --item '...'`
   This raises one Needs human card with the breakdown. Stop and wait.
4. Approve: the items become Ready tickets. Redo: you get a message; propose again.

## Build station

1. Read the ticket: `bb factory show <id>`. Follow the handoff note.
2. Write the code and the tests in the repo path of the ticket.
3. Run the tests in your own shell (for example `npm test`). Then record that call:
   `bb factory evidence <id> --cmd "<exact command text>"`.
   The plugin refuses if your thread has no finished call with that exact text.
4. Fix the failures and run again until the exit code is 0.
5. Record each output (what the ticket made):
   `bb factory output <id> <kind> <link>`. Kinds: `pr` (the PR URL), `commit`
   (the SHA), `report` or `doc` (a file at
   `bb-plugin-factory/<project>/docs/<id>-<human-readable-name>.md`, for example
   `bb-plugin-factory/neovimrc/docs/F-11-agent-pool-and-types.md`; `<project>` is the
   folder name of the ticket's repo (repo `~/neovimrc` gives `neovimrc`); write the file there first; the plugin refuses other paths), `jira` (the key of a drafted
   comment), or `none --reason "<why no change>"`. The plugin reads PR and
   commit status from gh and git. Do not push or merge unless the ticket says so.
6. Submit with a handoff note for the verifier: what changed, which files,
   how to check it. Start with one line (max 100 chars).
   `bb factory submit <id> --note "<handoff>" --headline "Done: <result>" --bullet ...`
7. Stop. The plugin starts the verifier, a different thread.

## Verify station

You did not build this. Do not trust the handoff note. Check it.

1. Read the ticket and the diff (`git diff`, `git log -p -1`).
2. Check each acceptance item in the ticket body against the code.
3. Run the checks yourself in your shell. Then record each one:
   `bb factory evidence <id> --cmd "<exact command text>"`.
   Add your own check for an edge case when the tests miss one.
4. Check that the outputs match the work (`bb factory show <id>`). If the
   builder recorded none, record them, or `none --reason` when no change is
   needed. Submit needs at least one output.
5. If all is good: `bb factory submit <id> --note "<what you checked>" --headline "Done: <result>" --bullet ...`.
   Final outputs go to Done; others wait in Shipping until merged or applied.
6. If not: `bb factory reject <id> --note "<what fails and how to reproduce>"`.
   The builder gets the ticket back as rework.

## When you need the human

If the ticket is unclear, or you need an action outside your station, stop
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
- `retry-station`: start a fresh worker for the station (state `Ready` or `Verify`).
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
