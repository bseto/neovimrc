# bb-plugin-chief-of-staff

See PLUGIN_OVERVIEW.md for what it does.

## Install

```sh
npm install --include=dev
bb plugin install .
```

Open **Chief of staff** in the bb rail. If no chief of staff exists, the page starts a new thread and makes it the chief of staff.

## CLI

Run `bb chief-of-staff help`. The skills in `skills/` tell agents how to use it.

To clear the chief of staff's context, run `bb chief-of-staff clear` (no thread id
needed) or click **Clear CoS context** on the board. It works only while the chief of
staff is idle. Its next session starts with the plugin's resume brief. Typing `/clear`
in the chat does not clear anything.

## Memory

Rules and the decision log live in the bb memory plugin (global scope):
`cos-rule` memories (one rule each) and `cos-decision` memories (one decision
each). Read them with `bb memory search cos-rule --scope global --limit 100`
and `bb memory search cos-decision <topic> --scope global`, or in Settings → Memory.
The chief-of-staff skill has the commands to log a decision and add a rule.
