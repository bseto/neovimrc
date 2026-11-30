# bb-plugin-factory

Factory v2: a local ticket store with stations, evidence gates and a Needs
human column. CLI: `bb factory`. Separate from the chief-of-staff plugin: its
own kv, skills and memory tags.

## Parts

- `lib/factory.ts`: the rules (claims, gates, Needs human, stall ladder,
  path check). No bb imports.
- `lib/factory.test.ts`: tests for the rules. Run `npm test`.
- `server.ts`: kv store, `bb factory` CLI, RPC for the page, the heartbeat
  listener and the stall-ladder service.
- `app.tsx`: the Factory page in the sidebar. Board tab and Floor tab.
- `skills/factory-foreman`, `skills/factory-worker`: agent instructions.

## Model

- States: Ready, Build, Verify, Needs human, Shipping, Done, Dropped.
  Dropped is terminal. The board shows it greyed under Done.
- `dispatch` does an atomic claim, then starts a fresh worker thread in the
  ticket repo, under the Foreman, with parent notifications `stuck`. Rework
  goes back to the old builder thread.
- The plugin starts work by itself: free Verify tickets always, Ready tickets
  up to the pool size (max active workers; default 2; `bb factory pool <n>` or the board) and one active ticket per repo, none while 5 Needs human cards wait.
- Lease: thread activity is the heartbeat. Quiet for one lease: nudge. Two
  leases: requeue and stop the thread. Third stall: Needs human (`stuck`).
- `run <id> -- <cmd>` runs the command (no shell) in the repo. It records the
  exit code, git SHA, log SHA-256 and log file (in the worker's thread
  storage) as evidence.
- Gates: leaving Build needs a passing run by the builder and a handoff note.
  Leaving Verify needs a passing run by a thread that is not the builder and
  at least one output (`none` needs a reason).
- Outputs (`bb factory output`): pr, report, doc, commit, jira, none. PR status
  comes from `gh`, commit status from `git` (every 10 min). Non-final outputs
  wait in Shipping. Shipping goes to Done when all are final. A StackAdapt/infra
  PR is final only when applied: the board's Mark button.
- Foreman: always exists (pinned, Sonnet). The plugin re-creates it when it is
  archived, injects the board at each session, sends it one line per event and
  clears it when idle over 40% context (or on the board's Clear Foreman button).
- Workers are archived at Done and at Dropped.
- Needs human cards hold a kind (`decide`, `approve-action`, `stuck`,
  `conflict`), one ask, options (each to a state) and a next step. The plugin
  adds "Drop the ticket" (to Dropped) to every card.
- Human-only actions (answer a card, mark an output, clear the Foreman, restart
  a parked ticket) work only through the board RPC. The CLI refuses them for
  every caller, with or without a thread id. The SDK cannot tell the board
  from other local clients, so an agent could still call the RPC route.
- Parked: an answer that sends a ticket to Ready parks it, and so does any
  answer that frees a ticket after 2 cards in a row with no gate pass.
  Auto-dispatch and `bb factory dispatch` skip it. The board's Start button
  restarts it.
- The log viewer reads only paths stored by the server, after `realpath`
  and a check that the file is inside the worker's thread storage.

## Develop

```
npm install
npm test
bb plugin install .        # once
bb plugin build && bb plugin reload factory
bb plugin config factory set leaseMinutes 20
```
