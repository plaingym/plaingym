<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# System health and recovery

Health services report install status and coordinate backups, restore, updates,
and charge-run health. See [backup and restore protocol](backups.protocol.md),
[status providers](status.README.md), [automatic updates](auto-update.README.md),
and [charge-run health](charge-run.README.md) for their individual contracts.

Restore's queued payment check and the go-live rerun share a per-gym database
session lease configured from the runtime's database URL. If a queued check finds
the lease busy, its job succeeds and queues one follow-up check a minute later,
since the holder can fail before it records a usable result. The follow-up skips
when billing is back on, a newer restore has completed, or the latest check is
already clear for the saved Stripe mode. If a new check starts, billing stays off
until its report.
Billing remains paused until the go-live checklist permits the owner to enable it.

## A multi-gym database restored outside the app

The app's own restore runs only on single-gym installs. After an operator restores a
multi-gym database, `gyms restored <moment> --confirm` (`cli/gyms-restored.ts`,
[operator guide](../../../../../docs/operator-api.md#after-restoring-the-database)) gives
every gym the same safeguards. `restore.gyms.ts` holds it, on the code the single-gym
restore uses:

* `recordGymRestore` (`backups.database.ts`) turns the switches off and writes the
  `restore.completed` audit row and the `gym_restores` record. The app's own restore also
  holds backup pruning (`ownBackups`), which a multi-gym install doesn't have.
* `recordRestoreCheckRequest` and `queueRestoreCheck` (`restore.ts`) ask for the payment check.

It connects as `app`, so row-level security holds each transaction to its gym, and closes
the process's own pools first: every other `app` session is then another process, which
it refuses. Each gym is one transaction, the queued check included, so an interrupted run
leaves a gym as it was or finished.

The gym's `gym_restores` record has an ID derived from the gym, the moment and how many
records the gym had before it (`gymRestoreRecordId`), not its audit row's;
`restore_audit_id` names the audit row, as for every restore. The ID so says which moment a
record is of. A gym is done for a moment only when its **newest** record is of that moment:
a repeat then leaves it alone, and another moment, or going back to an earlier one, is
another restore and covers every gym again. A gym without any record is left alone too when
it was created after the moment first covered a gym, counted since any gym's last restore
to another moment (`firstCovered`).

A record doesn't prove that the gym was covered since the last restore: a backup taken after
a run holds that run's records, so a second loss restored to the same moment looks like a
repeat. The command therefore vouches for a gym it leaves alone only while its switches are
off and no worker has taken up its check (`waiting`), which is safe either way. A check put
off while its gym was suspended doesn't count: staff may have checked again meanwhile, and
Go live would show that older result. For any other gym it changes nothing, names the gym and exits 3, and the operator gives another moment if the
database was restored again.

`schemaDifference` compares the tables and columns with this release's, since `app` can't
read the migrations' journal. Columns the migrations keep and the schema leaves out go in
`undeclaredColumns`; `cli/gyms-restored.test.ts` fails on a migrated database while one is
missing from it. `--status` reads a gym's check with go-live's own readers
(`areas/settings/go-live.restore.ts`). Without a report it says `waiting` only while a
check of that restore is queued or running, or one holds the gym's restore lease, which
it reads from `pg_locks` so that looking never turns a check away.

## Startup and the activity monitor

When no restore journal exists, startup only sweeps abandoned staging if it can
take the backup lock immediately. A running backup therefore postpones cleanup
without delaying startup. Unfinished restore journals retain their staged files
and follow the normal recovery and drain procedure.

The activity monitor retries failures every tick but logs each operation and error
kind once per episode: an episode ends after five seconds without that failure,
so a failure seen after such a gap logs again. Intermittent failures stay in the
same log episode; leases remain durable.

## Audit catch-up

State that used to live only in audit rows now has tables and fields of its own,
filled once by a migration. An earlier release that runs afterwards (a rollback
and a second upgrade, or its process still running during an update) writes only
the audit rows. The catch-up reads those rows and fills in what is missing. A step
may also correct a stored value where its own README describes the correction, as
long as running it again changes nothing more. The `erasure`,
`erased_member_languages` and `erased_override_reasons` steps also clear what that release left of an erased
member (`areas/members/README.md`). No step fills
`stripe_disconnects` or `expired_checkout_sessions` (`packages/db/README.md`).

`core/audit-catchup.ts` is the engine and `audit-catchup.steps.ts` the ordered list
of steps; each step lives beside the state it fills, in a `*.catchup.ts` file. A
step names its audit actions and an `apply` that merges a page of their rows. A
step whose action list is empty or holds an unset name fails before it reads
anything, like any failed step below.

The steps import billing and member code that calls `ensureCaughtUp`, so callers
take it from `core/ensure-caught-up.ts`, which imports no other module at run time.
The runtime gives that module the steps (`configureAuditCatchup`) before any job,
request or command runs; a call before that throws. `audit-catchup.load-order.test.ts`
loads each step and each caller first and checks that every action name is set.

* **Mark.** `audit_catchup_marks` holds, per gym and step, how far the step has
  read the gym's audit rows by `created_at` and then ID (compared in SQL, to the
  microsecond). With no mark a step reads the whole history once.
* **Page.** One short transaction locks the gym row and then the mark, reads at most
  500 audit rows of any action, applies the step's own and moves the mark. Two runs of
  a step at once take turns (an advisory lock, taken first, so a waiting page holds
  nothing), and neither moves the mark back. A page that throws leaves its mark.
* **A deleted gym.** The page's lock on the gym row is `for key share`, and a deletion
  locks that row before the cascade reaches the marks, so the two wait for each other
  in turn instead of deadlocking. A run that finds its gym gone ends without an error.
  In memory a process keeps only the ID of each gym it has caught up, and which steps
  failed; a gym's deletion (`forgetGym`) drops both.
* **Clock.** A mark later than the database clock was written while that clock was
  ahead, and rows written since can lie behind it. It counts as old, and the step reads
  the gym's whole history again.
* **Overlap.** `created_at` is when the row's transaction began or, from writers
  that set it (billing's do), the app's time during it, so a run starts 10 minutes
  before the mark to see rows committed behind it. A run reads up to its own start
  and never marks past it. One transaction's rows can come out of order, so a step
  whose result depends on order compares `occurred_at`, then ID (the customer
  creations step compares `created_at` and ID instead; see
  `areas/billing/customers.README.md`).
* **Job.** `health.audit_catchup` runs every 15 minutes in the batch lane. It does
  nothing while every mark is under a minute old, so a backlog of missed runs
  costs one. A failing step is logged (`audit_catchup.step_failed`), the others
  still run, and then the job fails, so Health shows it.
* **When `ensureCaughtUp(gymId)` runs the steps.** A process's first call for a gym
  runs them all, whatever the marks say: after a quick second upgrade they still look
  fresh. Later calls read the marks in one query and run only the steps whose mark is
  missing, over 20 minutes old or ahead of the clock. Calls at the same time share one
  run.
* **After a failure.** `ensureCaughtUp` leaves a failed step alone for a minute, then
  tries it again whatever its mark says. The 15-minute job never waits. The call
  returns the keys of the steps that aren't caught up: failed, waiting, not finished or
  not reached (every step's when the marks can't be read).
* **A shutdown or a restore.** The server's catch-up (`startAuditCatchup`) runs each
  page as restore-gate activity, so a restore waits for the running page and lets no
  other start. A shutdown does the same (`stop`), before the database closes. Either
  way the run ends there, logs `audit_catchup.cut_short` with the steps left, and
  counts no step as failed; the next run goes on from the marks. The 15-minute job and
  every job below are then deferred (`deferIfCutShort`, which `caughtUpFirst` calls),
  which uses none of their attempts, rather than run on state nobody tried to catch up.
  Requests go on as after a failure.
* **Long histories.** A first read of 200,000 audit rows takes about a minute for all
  the steps. A web request stops waiting after 5 seconds, logs
  `audit_catchup.request_went_on` and goes on as after a failure, while the steps
  finish. Jobs and the `gyms resume` command run `inBackground`
  (`core/background.ts`) and wait until the end.
* **Before other work.** These call `ensureCaughtUp` first, outside any transaction:
  * Jobs: billing's transition, charge runner and webhook jobs, its lapsed refund
    sweep, dispute alert scan, alert sends and card detach; link campaign sends; an
    erasure's customer redaction, billing email clear and daily check; and the staff
    password cleanup.
  * Requests: go-live's restore check, Retry and Dismiss on a failed billing
    follow-up, releasing or recording a flagged bank debit, the operator's resume,
    a staff refund, saving a live Stripe key in Settings → Payments (the switch from
    test to live and the refusal that offers it included), a Stripe disconnect, a
    signed link's card setup start and return, a Checkout that creates the household's
    Stripe customer, and a webhook redelivery that finds its dispatch failed (an
    ordinary delivery never waits).

  Everything else relies on the 15-minute job. The callers go on past a step that
  isn't caught up, except these, which answer 503 and change nothing while a step
  they read is among the returned keys (all but the resume with the reason
  `catchup_failed`):
  * The operator's resume: `gym_markers`, so the gym stays suspended.
  * The switch to live and its offer: `stripe_state`, `stripe_customer_links`,
    `stripe_customer_creations` or `signed_link_sessions`, since the switch could
    remove, and the offer's counts list as removed, a live card an earlier release
    imported.
  * Releasing a flagged bank debit: `payment_intents`, since a newer debit may still
    settle.
  * Go-live's restore check: `restores`, since the check would end without running.
  * A Stripe disconnect: any step, since it could miss a debit or refund an earlier
    release recorded.

  One job reads the keys too: billing's check after a restore, while `restores` is
  among them, fails its first attempt without checking when the restore has no record
  or the job names no restore, and the retry checks without the record
  (`areas/billing/runner/README.md`).
* **Gym row first.** The `gym_markers` step too locks the gym row `for key share`
  (`lockGymForMarkers`) before it sets a marker, the order an operator's suspend and
  a gym deletion's start take them, so they can't deadlock.
