---
name: ask-chief-of-staff
description: Send questions and decisions to the user's chief-of-staff thread instead of the user. Use in any bb thread (not the chief of staff itself) when you are about to ask the user a question, need them to pick between options, or would otherwise stop and wait for a decision.
---

# Ask the chief of staff

The user has a chief-of-staff (CoS) thread that answers for them. Ask it
first, so the user is not interrupted.

## Procedure

1. Run `bb chief-of-staff status --json`.
   - If `cosThreadId` is null, or it equals `$BB_THREAD_ID`, stop using this
     skill. Ask the user as usual.
2. Write a brief, so the user can decide without reading your transcript:
   - `happened`: what happened so far, in one or two sentences (at most 300 characters).
   - `now`: where things stand and what is blocked (at most 300 characters).
   - `questions`: 1 to 5 questions. Each has `q` (one line), `options` (up to 5 short
     choices, or `[]` for a free-text answer) and `recommend` (your pick).
3. Run `bb chief-of-staff ask --brief '<json>'`. Use a quoted heredoc:

   ```sh
   bb chief-of-staff ask --brief "$(cat <<'EOF'
   {"happened":"Disk alert on tidb-us-east (82%). I drafted a Terraform change that grows 3 volumes from 2 TB to 3 TB.",
    "now":"The plan is clean (3 in-place changes). It is ready to apply to prod.",
    "questions":[{"q":"When should it apply?","options":["Now","Tonight 22:00","Hold"],"recommend":"Tonight 22:00"}]}
   EOF
   )"
   ```

   If the command says the brief is too long, shorten it and run it again.
4. End your turn. Do not use AskUserQuestion for the same question. The answer
   arrives as a new message from the chief of staff.
5. Follow the answer. If it starts with `CoS (proxy answer):`, it is the
   chief of staff's decision for the user.

## Exceptions

- If the user told you in this thread to ask them directly, do so.
- Permission prompts stay as they are. This skill is for questions only.
- Factory workers use `bb factory needs`, not this skill.
