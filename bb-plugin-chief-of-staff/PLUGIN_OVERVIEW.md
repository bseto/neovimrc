One chief-of-staff thread that answers your other threads' questions for you,
and a board that shows what needs you.

## What you get

- A **Chief of staff** page. The chief-of-staff chat is on the left. A board of
  its threads is on the right: *Needs you*, *Running*, and *Idle / done*.
- Cards show the title, project, age, the pending question or last line, how
  many questions the chief of staff answered, and the PR badge.
- Click a card to open its chat over the board. Use **Tell…** to message a
  thread and **Approve** for a pending approval.
- Drag a card to *Idle / done*, or right-click it, to archive the thread.
- **Adopt thread…** puts an existing thread under the chief of staff.
- A badge on the rail counts the cards in *Needs you*.

## How it works

- Worker threads ask with `bb chief-of-staff ask`. This also adopts the thread.
- bb wakes the chief of staff when one of its threads is blocked or fails.
- The chief of staff answers what it can and escalates the rest: prod, merges,
  security, external messages, and permission prompts.
- Rules and the decision log live in the bb memory plugin: one `cos-rule` or
  `cos-decision` memory each. Everything stays on this machine.
