Talk to one coordinator per project. It runs your work in parallel threads and tells you what came back.

## What you get

- A **Teams** page that starts a team and lists the ones you have. A message to a project with a coordinator goes to that chat.
- A **Threads** tab beside the coordinator's chat. It groups the threads: Ready for review, Waiting on you, Working, Landing, Idle and Resolved. Open a thread there to read it and reply.
- A **Context** tab with the project instructions, the project memory and the files that the threads saved.

## How it works

The coordinator starts a thread for each piece of work. An isolated thread gets its own copy of the repository. When it finishes, fails or has a question, bb tells the coordinator, and the coordinator tells you.

The plugin stores the team role, the instructions, the project memory and the resolved mark on the project and its threads. It calls `gh` on the bb server for pull request details. It sends nothing else to an outside service.
