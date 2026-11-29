---
name: child-thread-cleanup
description: Clean up child threads you spawned once you are done with them, like subagents. Use whenever you spawn child threads with `bb thread spawn` or have finished reading a child thread's final report.
---

# Clean up child threads

Child threads stay in the sidebar until someone archives them. Clean up after
yourself, the way subagents disappear when they finish.

- When you spawn a short-lived worker, add `--lifecycle-owner-thread $BB_THREAD_ID`.
  Leave it off when the user may want to keep the child.
- After you read a child's final report and need nothing more from it, run
  `bb thread archive <id>`. The user can undo it with `bb thread unarchive <id>`.
- Do not archive a child that the user has messaged, that is pinned, or that is
  still running or waiting on input.
- In the chief-of-staff thread, do not archive board children. The user archives
  them from the board.
