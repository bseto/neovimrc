Run small tickets through a build and verify line, and see who works, who
is stuck and what waits for you.

## What you get

- A **Factory** page with a **Board** (Ready, Build, Verify, Needs human,
  Shipping, Done) and a **Floor** of pixel villagers at their stations.
- A `bb factory` command for the Foreman thread and the workers.
- Gates that read tool output, not agent claims: a ticket leaves Build only
  with a passing test run from the builder, and reaches Done only with a
  passing run from a different thread.

## How it works

Each station visit gets a fresh worker thread. The ticket carries the
context: a handoff note and evidence links. Claims are atomic and hold a
lease. When the lease runs out, the plugin checks the worker thread. A busy
worker keeps the lease. An idle worker gets a nudge, then the ticket parks and
the thread is archived. A permission prompt goes to Needs human.

## For agents

The `factory-foreman` skill runs the line. The `factory-worker` skill works
one station and records evidence with `bb factory evidence`.
