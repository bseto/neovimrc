# F-14: Archive Done tickets

- New state `Archived`. Only a Done ticket can be archived. Only an Archived ticket can return to Done.
- Command: `bb factory archive <id>` and `bb factory unarchive <id>`. Board RPC: `archive`.
- Board: Done and Archived cards have an Archive / Move back to Done button.
- Board: Archived tickets are hidden. The "Show archived" toggle adds an Archived column.
- Board: Done and Archived cards show "Open artifact" for the first pr, report, doc or commit output with a link. Output `none` and `jira` show no link.
- `bb factory show <id>` reads Archived tickets.
- Tests: `lib/factory.test.ts` and `server.test.ts`.
