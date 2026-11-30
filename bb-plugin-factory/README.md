# bb-plugin-factory

Factory v2: a local ticket store with stations, evidence gates and a Needs
human column. CLI: `bb factory`. Separate from the chief-of-staff plugin: its
own kv, skills and memory tags.

## Parts

- `lib/factory.ts`: the rules (claims, gates, Needs human, stall ladder,
  path check). No bb imports. Also `serialStore`: kv key `board` holds
  `{ nextId, ids }`; each ticket is its own key `ticket:<id>`, because bb
  caps one kv value at 256 KB. A write refuses a ticket over 200 KB.
- `lib/factory.test.ts`: tests for the rules. Run `npm test`.
- `server.ts`: kv store, `bb factory` CLI, RPC for the page, the heartbeat
  listener and the stall-ladder service.
- `app.tsx`: the Factory page in the sidebar. Board tab and Floor tab.
- `skills/factory-foreman`, `skills/factory-worker`, `skills/factory-planner`: agent instructions.

## Model

- States: Ready, Build, Verify, Needs human, Shipping, Done, Dropped.
  Dropped is terminal. The board shows it greyed under Done.
- `dispatch` does an atomic claim, then starts a fresh worker thread in the
  ticket repo, under the Foreman, with parent notifications `stuck`. Rework
  goes back to the old builder thread.
- The plugin starts work by itself: free Verify tickets always, Ready tickets
  up to the pool size (max active workers; default 2; `bb factory pool <n>` or the board) and one active code or doc ticket per repo, none while 5 Needs human cards wait.
- Lease: thread activity is the heartbeat. Quiet for one lease: the plugin
  checks the worker thread. Busy, a running tool or new events: renew
  ("still working: <reason>" in the log). Idle or errored: one nudge; still
  idle 5m later: park the ticket with a handoff from its record and archive
  the thread (never delete). A permission prompt: Needs human
  (`approve-action`) with the prompt text.
- `evidence <id> --cmd "<cmd>"` records a finished tool call from the
  worker's own thread: exit code, git SHA (`+dirty` when the tree has changes),
  log SHA-256 and log file. It refuses masked or filtered commands (`!`,
  `|| true`, test filters).
- Check command: the `checks` setting maps a repo path to one command. A code
  ticket records only that command, run in the repo root. Default for
  `~/neovimrc`: `cd bb-plugin-factory && npm test && npx tsc --noEmit -p .`.
- Gates: the newest run from the station's thread counts. Leaving Build needs
  a passing check by the builder and a handoff note. Leaving Verify needs a
  passing check by a thread that is not the builder and at least one output
  (`none` needs a reason). A code ticket also needs a `commit` or `pr` output
  and a check on a clean tree (no `+dirty`).
- A claimed code or doc ticket in Needs human keeps its repo lock and its pool slot.
- Board actions (answer cards, mark outputs, archive, move, priority, edit,
  start, drafts, pool, models, reload): the board, the Foreman and the Chief
  of Staff may act. Workers, planners and other threads are refused.
- Outputs (`bb factory output`): pr, report, doc, commit, jira, none. Report and
  doc outputs are https links. A research report is a section `research-f-<n>`
  under "Appendix: Research" in the project design doc. PR status
  comes from `gh`, commit status from `git` (every 10 min). Non-final outputs
  wait in Shipping. Shipping goes to Done when all are final. A StackAdapt/infra
  PR is final only when applied: the board's Mark button.
- Foreman: always exists (pinned, Sonnet). The plugin re-creates it when it is
  archived, injects the board at each session, sends it one line per event and
  clears it when idle over 40% context (or on the board's Clear Foreman button).
- Plan items (proposed or drafted) become tickets with a description (the plan
  text without its Acceptance checks section) and one acceptance criterion per
  check. `bb factory show` and the planner brief print the criteria.
- Workers are archived at Done and at Dropped.
- Needs human cards hold a kind (`decide`, `approve-action`, `stuck`,
  `conflict`), one ask, options (each to a state) and a next step. The plugin
  adds "Drop the ticket" (to Dropped) to every card.
- The CLI takes board actions only from the Foreman or the CoS thread. Some
  actions have no CLI path (clear the Foreman, restart a parked ticket, models,
  reload): use the board or the RPC. The SDK cannot tell the board from other
  local clients, so an agent could still call the RPC route.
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
