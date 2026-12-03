<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Round timers

A gym's round timers (`round_timers`; `docs/gym-displays.md`). `routes.ts` holds the staff routes under
`timers.manage` (`/api/timers`, `/api/timers/{id}` and `/api/timers/{id}/run`) and spreads in `screen.routes.ts`,
the public timer screen, which serves no route yet. `service.ts` lists, reads, creates (at most 50 a gym, under an
advisory lock; a random 128-bit public key), edits (resets the run, keeps the key) and deletes timers, each
change audited without the key; run actions go through `run.ts`.

## Runs

`run.ts` keeps each timer's run in its row: `run_status` (`idle`, `running` or `paused`), `run_started_at` while
running, `run_elapsed_ms` counted before it, and `run_revision`. `nextRun` gives the run after an action, or null
when the action doesn't apply: Start needs an idle or finished run and starts from the top, Pause a running one
(keeping the time counted, never more than the run's length or less than before), Resume a paused one; Reset
always applies. `createTimerRuns().apply` locks the row, refuses a stale run revision (409) and an action that
doesn't apply (`conflict`), and moves the run revision on; another gym's timer or a malformed public key is not
found. Saving a timer's settings resets its run with `resetRunColumns()`. Run actions aren't audited.

The phase a screen shows (get ready, each round with its warning, each rest, finished) and its seconds left come
from `timerPhaseAt` in `@plaingym/shared/timer-phase`, from the timer, the run and the server's time.
