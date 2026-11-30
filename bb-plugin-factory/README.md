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

- States: Ready, Build, Verify, Needs human, Shipping, Done.
- `dispatch` does an atomic claim, then starts a fresh worker thread in the
  ticket repo, under the Foreman, with parent notifications `stuck`. Rework
  goes back to the old builder thread.
- The plugin starts work by itself: free Verify tickets always, Ready tickets
  up to WIP 2 (Build + Verify) and one active ticket per repo, none while 5 Needs human cards wait.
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
  PR is final only when applied: `bb factory mark` or the board button.
- Foreman: always exists (pinned, Sonnet). The plugin re-creates it when it is
  archived, injects the board at each session, sends it one line per event and
  clears it when idle over 40% context (`bb factory foreman --clear`).
- Workers are archived at Done.
- Needs human cards hold a kind (`decide`, `approve-action`, `stuck`,
  `conflict`), one ask, options (each to a state) and a next step. Only a
  human decides: the board, a terminal, or the Foreman on the user's word.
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
