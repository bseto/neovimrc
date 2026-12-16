# Teams for bb

One coordinator chat per bb project. The coordinator starts bb threads for your work and follows them.

It follows [Claude Code Projects](https://code.claude.com/docs/en/claude-projects).

## Start a team

1. Open **Teams** in the sidebar.
2. Write what you need and submit it. This starts the project's coordinator.
3. To talk to a project that has a coordinator, pick it on the Teams page. Your message goes to that chat.

Each bb project has one coordinator. A new message goes to the same chat.

## Side panel

The coordinator chat has two tabs:

- **Threads**: the threads of the team, grouped by state. Search them, open one, or reply.
- **Context**: the project instructions, the project memory, and the files that the threads saved.

## Project instructions and project memory

- **Project instructions** are standing rules. Each new thread gets them. Running threads keep the text they started with.
- **Project memory** holds lasting facts and decisions. The coordinator rereads it after a compaction.

You and the coordinator can edit both. Both survive compaction and an archived coordinator.

## Where threads run

| Case | Where |
| --- | --- |
| Default | A git worktree that bb manages on this machine |
| Read-only work, or you want no copy | The checkout itself (`isolated: false`) |
| Project folder holds many repositories | The coordinator names the repository with `repo`. That repository needs its own bb project (`bb project create --name <name> --root <path>`) |
| Setting "Where isolated threads run" is set | The environment provider it names, such as a cloud sandbox plugin. It applies to isolated threads |

Local threads share the ports, containers and databases of this machine.

## Thread states

| State | Meaning |
| --- | --- |
| Ready for review | Its pull request is open |
| Waiting on you | It has a question or a permission prompt, or it failed |
| Working | It runs |
| Landing | Its pull request is in the merge queue, or approved with auto-merge on |
| Idle | It finished and waits for nothing |
| Resolved | You or the coordinator marked it done, or it was quiet for 7 days |

A failed thread, or one with an open pull request, does not become Resolved by itself.

A new message or activity reopens a resolved thread.

## Status lines

Each thread keeps a one-line status with the team_set_status tool. The line shows under the thread title, and the coordinator reads it. It is cut at 120 characters.

When a thread finishes without a new status, the first line of its final message shows instead.

## Questions

- A thread can ask you a question. You can answer it in the coordinator chat or in the thread.
- When a question of a thread gets an answer, the answer is recorded in the coordinator chat.
- Permission prompts are not recorded.

## Add an existing thread

To add a thread that you started elsewhere, open its menu and pick **Add to team**. Then pick the team.

A thread cannot join when:

- It already reports to another thread.
- It is a coordinator, a fork, a side chat, archived or hidden.

## Pull requests and artifacts

- A pull request counts when the thread, or a thread below it, ran `gh pr create`.
- A pull request also shows when the thread's own folder has one, from the GitHub PR Status plugin.
- `gh` must be installed and logged in on the machine that runs the bb server.
- Artifacts are the claude.ai artifacts that a thread, or a thread below it, published. The Threads tab lists them at the top.
- Files are the files that threads save in their storage. Both tabs list them.

## Limits

- Local threads share the ports, containers and databases of this machine. Do not run two threads that need the same ones at once.
- A team shows up to 200 unarchived threads.

## Develop

```sh
npm install --include=dev
npm test && npm run typecheck
bb plugin build
bb plugin install .
```
