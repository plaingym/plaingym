<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Reports

`GET /api/reports/attendance?from=2026-01&to=2026-11&granularity=month`
returns attendance grouped by program, by class tag and by calendar period. `reports.read` grants
access to owners, admins and coaches; front desk staff alone and members cannot read
reports, except the Credentials report, which needs only `credentials.read` (below).
Responses carry `Cache-Control: no-store`.

`reportsContracts` in `@plaingym/shared/contracts` holds each report's route and
response shape. `reportRangeQuerySchema` validates inclusive `YYYY-MM` months, in order,
with at most 24 months. `reportBuckets` also rejects an end month after the gym's
current local month using the request clock. It returns monthly buckets by default
or Monday-based weeks, with exclusive end dates and instants. The first and last
weeks are clipped to the requested months and marked `partial` when clipped.
Monthly buckets cover whole local months, including the current month.
Every bucket carries `inProgress`, true only when the request clock is at or
after its start and before its exclusive end. Future weeks are false. This flag
is independent of `partial`, so a clipped current week can carry both.

All boundaries are local midnights converted by `@plaingym/shared/time` with
`gap: 'shift'`. Weeks across daylight-saving changes can have 167 or 169 hours.
SQL assigns each visit to the sorted bucket starts with `width_bucket`, then
joins on the bucket number, retaining empty buckets. It performs no timezone conversion.
Month stepping, Monday week starts, local midnights and SQL instant serialization
use the shared time helpers, also used by lead funnel ranges and billing calendars.

`createAttendanceReportService` takes `forGym` (overridable in tests) and receives
gym ID, timezone and clock on each call. The route gets these from request context;
no separate runtime configuration is required. `attendance.query.ts` runs one
parameterized aggregate statement inside one `forGym` transaction for any range.
`statements.test-helper.ts` measures actual driver statements and elapsed time,
with transaction/setup statements separated from report SQL, using an app-role
connection and the real scope.

Each bucket contains program IDs and current names, check-ins and unique members,
plus overall totals. Archived programs and imported check-ins count. Programs
come from the visit's direct program and its session's current program links,
matching attendance totals; duplicate links count a visit once per program.
An unassigned visit has null program ID and name, for display as **No program**
with localized client text. Empty buckets have no program rows and zero totals.
A multi-program visit can appear in several program rows, while overall totals
count each check-in and each member once. Program names and all attendance reads
stay inside the gym's forced RLS context.

Each bucket's `tags` list has the same counts by class tag: tag ID and current
name, ordered by name. A visit counts once under each tag its session links
(`class_session_tags`, not the template's current tags). A visit without a class,
or to a class with no tag, counts in a row with null tag ID and name, listed
last, for display as **No tag**. Empty buckets have no tag rows. A visit with
several tags appears in several rows, so tag rows can add up to more than the
totals. The same single statement returns them, as a JSON list on each bucket's
total row.

## Busy hours

`GET /api/reports/attendance/hours?from=2026-01&to=2026-11` returns the range's
check-ins by gym-local weekday and hour of day, with the attendance report's
access (`reports.read`), range rules and `Cache-Control: no-store`. `checkIns`
equals the attendance report's check-in total for the same range: both count the
visits between the same two instants. `hours` lists only the weekday and hour
pairs that have check-ins (weekday 0 is Sunday), and `withoutTime` counts the
check-ins they leave out, so the two add up to `checkIns`. A check-in belongs to
the hour it was recorded in, so someone who arrives before a class counts in the
hour they arrive.

A check-in is without a time when it was imported and is stored exactly at the
start of its local day, where the import puts a date with no time (01:00 on a
day whose midnight a clock change skips). An import that gave that time itself
can't be told apart. A check-in made in the app at midnight counts at midnight.
The start of a day is read in the gym's time zone as it is now, so after a
change of time zone, dates imported before it are no longer at midnight: they
show in the hours at a false time (11 PM after a change from New York to
Chicago) and count as check-ins with a time.

`averageFrom` is the later of the range's first day and the local date of the
gym's first check-in with a time, ever and by the rule above, so that months of
imported dates don't water down the hours recorded since. A gym with dates alone
counts from the first of them, and a gym with no check-in from the range's first
day. `weekdayCounts` says how many of each weekday, Sunday first, have come from
`averageFrom` to the range's end or today in the gym's time zone, for a weekly
average that the current month's later days don't water down either.

`weekStartsOn` is the day the gym's week starts on, by the custom of its country
(`Intl.Locale`'s week information: Sunday in the United States, Monday in
Germany), and Monday for a gym with no country. Only this report's row order
follows it.

`createAttendanceHoursReportService` (`attendance.hours.ts`) runs one aggregate
statement in one `forGym` transaction for any range. `attendance.hours.query.ts`
counts visits by UTC quarter hour and converts no time zone: every zone is a
whole number of quarter hours from UTC, so the service places each quarter hour
in one local weekday and hour with `@plaingym/shared/time`, on both sides of a
daylight saving change. The statement also counts, per quarter hour, the imports
stored exactly at its start, and reads the gym's first check-in from the
`(gym_id, occurred_at)` index. For the first one with a time, it returns the
first that is surely timed (made in the app, or imported off the quarter hour)
and each distinct earlier instant of an import on a quarter hour, and the
service takes the earliest of those that doesn't start a local day. A gym that
never imported has no such earlier instant.

## Members

`GET /api/reports/members?from=2026-01&to=2026-11` returns monthly member
activity. It requires both `reports.read` and `billing.read` (owners and admins,
or staff assigned both coach and front desk roles)
and sends `Cache-Control: no-store`. The inclusive range has the same 24-month
limit and gym-local month boundaries as attendance; there is no granularity option.

Each bucket has `activeAtStart`, `new`, `imported`, `cancelled`, `netChange`,
`activeAtEnd`, `frozenAtEnd`, and `churn`. Churn is an integer `numerator`
(distinct members active at the month's start who cancel during it) and positive
`denominator` (active at start), or null when the
denominator is zero. Clients format the percentage.

Activity starts at the first active assignment, activation or membership import
audit event, regardless of a backdated `starts_on`. Pending and trial memberships
do not count until activation. Cancellation uses `memberships.cancelled_at`,
including member erasure; erased members remain in historical counts. Freezes
remain active, and freeze/resume events determine frozen intervals. An active or
frozen row without activation evidence falls back to `starts_on` at local midnight
only when its audit history does not identify an unconverted pending/trial
membership. A frozen trial has never become active and does not count;
a cancelled row without activation evidence never counted. A freeze from
`active` that comes before any activation shows the row was already active, so
it also uses the `starts_on` fallback (cancelled or not), and its later resume
is not counted as new. Directly seeded frozen
rows use `frozen_at` (or their start when absent).

The service unions each member's overlapping or touching memberships before
counting entries and exits. Cancelling one overlapping membership is not churn.
Leaving and returning counts a cancellation and a new entry, including within
one month. An activity interval starting with an import enters `imported` instead
of `new`; an overlapping addition never adds another member. `cancelled` still
counts every exit, including same-month joiners and repeated exits. Churn counts
each member in its starting cohort at most once. A member counts once in
`frozenAtEnd` only when every live membership is frozen at that boundary.

Snapshots are immediately before local midnight at the boundary: an activation
exactly on the first enters that month's `new` or `imported`; a cancellation
exactly on the first is in that month's `cancelled`. This preserves
`activeAtStart + new + imported - cancelled = activeAtEnd` and continuity
between adjacent months. Current-month buckets cover the full calendar month.

`members.query.ts` joins memberships to the four lifecycle audit actions in one
statement in one `forGym` call, using the gym/action/target audit index. It skips
memberships cancelled before the first boundary and projects only the three
status fields needed from audit snapshots. This keeps
the membership rows and their history in the same database snapshot. The
TypeScript service reconstructs live and frozen intervals without a history table.
The existing reports route barrel mounts it; no extra runtime wiring is needed.

## Revenue

`GET /api/reports/revenue?from=2026-01&to=2026-11` requires
`reports.revenue` (owners and admins). The same inclusive,
at-most-24-month range and current-local-month limit apply. Responses carry
`Cache-Control: no-store` and contain separate `currencies`, each with monthly
`buckets`, `groups`, and `totals`; there is no combined currency total. A currency
with activity has every requested month, including zero months. With no activity,
`currencies` is empty. Amounts are integer minor units, including whole yen.
The route enforces that capability before validation: combining coach and front
desk capabilities does not grant revenue access.

Payments count in the gym-local month of `paid_at`, across card, cash, check and
other methods. Refunds count in the local month they succeeded; their invoice
and payment can predate the report. A later refund reduces its own month, leaving
the earlier payment month unchanged. If a successful processor refund later fails,
the `billing.refund.reversed` audit event preserves its original success instant:
the success month stays unchanged, and a negative refund increases net revenue in
the reversal month. A refund staff recorded by hand as made in Stripe is reversed the
same way when a larger Stripe refund replaces it or fails. Pending refunds, failures without a previous success and canceled
refunds do not reduce revenue. No invoice means no revenue, including
a frozen month without an invoice.

A lost dispute or returned bank debit counts in its own column, `reversals`, in the local month the app recorded the loss
(`invoice_dispute_records.reversed_at`), leaving the payment's month unchanged. The report reads its dated entries
(`dispute_reversal_entries`; `areas/billing/transitions/README.md`, Disputes): a refund recorded later lowers the reversal
in the month it was recorded, as a negative amount in the same column, and one that then fails raises it in the month of
the failure, so the month of the loss doesn't change. All months together add up to what the dispute reversed. What its
record reverses beyond its entries, as after a rollback to a release that writes none, counts on the day of its last entry,
or of the loss when it has none. Open, won and closed disputes, and those lost before the app recorded reversals, do not
reduce revenue. A payment of an invoice that collects reversed money again counts in its own month, in the groups of what the original
invoice sold: its allocation uses the original's lines.

Payment amounts up to the invoice amount are allocated proportionally to its
signed line amounts using largest remainder, with ties broken by line ID.
Discounts remain negative. Excess over the invoice amount is **Unapplied**.
Current billing transitions require an exact invoice amount; the report also
handles excess receipts already present in storage.
Billing transitions mark unaccepted duplicate card receipts with
`accepted = false` on the payment: their entire received amount is
Unapplied until a successful refund reverses it. The report reads the field
from the payment rows it already selects, matching billing transitions. A Stripe payment found
after staff had recorded its invoice as paid by hand (`areas/billing/paid-by-hand.ts`) isn't
counted, nor are its refunds and lost disputes: the payment staff recorded stands for it. If it was
that very payment, the staff notices ask them to record a refund on theirs. An empty
or zero-amount invoice also leaves its receipt Unapplied. Refunds and lost disputes are allocated
over their own payment's allocated parts, including discounts and Unapplied,
with the same exact integer rule. For each payment, refund successes, refund failures and lost disputes' entries are
ordered by instant and ID. Each contributes the allocation of the running
total returned minus its previous allocation. Earlier events outside the range
establish the starting allocation; a payment returned in full therefore nets every group to
zero, whichever way and even one minor unit at a time. Failed refunds reduce that running
total in their own month, leaving earlier allocations unchanged. With three or
more parts, largest-remainder allocation is not monotone as the running total
increases: a positive refund can allocate a negative minor unit to one group and
an extra unit to another. Each month's groups still add exactly to its refund
total, and a full refund still nets every group to zero.

`plan` groups membership lines by the plan each line recorded when it was billed
(`invoice_line_items.plan_id`); `signup_fee` is a separate group for that plan.
A plan change on the membership leaves those lines where they are. Lines written
before migration `0029` recorded no plan, so they fall back to the membership's
**current** plan, and a plan change still moves them. `charge_type`
groups typed charges; `class_pack` groups a class pack sale's charge by the pack it
sold (through `class_pack_sales`); `other` covers the remaining untyped charges. `discount`, each `tax`, and
`unapplied` are separate groups. Archived plans, charge types and taxes retain
their current names. Built-in groups have null IDs/names for client localization;
tax lines without a tax ID retain their description. Tax allocations are shown
apart: monthly `netBeforeTax + netTax = net`. Every group's `payments - refunds -
reversals = net`, including signed discount refunds; groups add exactly to monthly totals.

`revenue.allocation.ts` uses BigInt products and signed floor/remainder arithmetic
internally, returning safe integer minor units. `createRevenueReportService`
reuses the shared local-month boundaries. `revenue.query.ts` performs four
statements in one short `forGym` call: received payments, refund histories with
their payments and reversal snapshots, lost disputes' entries with their payments, touched invoice lines joined to current
catalog names. Payment acceptance is a column of the payments the first three reads
return. Touched lines use the IDs from those reads as bound UUID arrays, so bind counts stay
fixed as payment counts grow without re-reading payment history. The
candidate subquery of the refund and dispute reads unions the indexed success range, reversal audit events and
lost disputes' entries in the range, with what each of the gym's lost disputes has no entry for; an `ARRAY` InitPlan supplies payment IDs for indexed history lookups.
No statement is added per invoice or month.
The report only reads billing data and requires no extra runtime configuration.

## Coaching

`GET /api/reports/coaching?from=2026-10&to=2026-11` returns, for each gym-local
month, the classes each coach taught and how many of them were covers. It
requires `reports.read` (owners, admins and coaches) and sends
`Cache-Control: no-store`. The range has the same 24-month rules and monthly
buckets as the other reports; there is no week granularity.

A class counts when its session is `scheduled` (not cancelled), it has a coach,
and it started in the month before the request clock: any coached session counts,
open training included. It counts for the session's coach at the time of the
read, so swapping a past class's coach moves its count. A cover is a counted
class with a `covered` cover request whose `covered_by` is that coach: one the
coach took, or one a manager's coach swap resolved while the request was open.

The answer depends on the viewer: `reportRoute` passes the staff login and roles
as `ReportContext.staff`. Owners and admins get `scope: 'all'`, listing every
coach with at least one counted class in the range, by display name and then ID.
Anyone else gets `scope: 'own'`: only the staff profile linked to their own
login, listed even with no classes, and never another coach's ID, name or
counts. A login without a staff profile gets `coaches: []`. Every bucket lists
each listed coach, zeros included, with `totals` summing its rows.

`createCoachingReportService({ scope })` takes `forGym` (overridable in tests).
`coaching.query.ts` runs one aggregate statement in one `forGym` call for any
range: it finds the viewer's profile, filters the gym's sessions, assigns them to
the sorted bucket starts with `width_bucket` (passed as one array literal, so the
bind count stays fixed) and checks cover requests per session.

## Credentials

`GET /api/reports/credentials` lists credential standings on the gym's current
local day; it takes no month range. It requires only `credentials.read` (every
staff role, front desk included, without `reports.read`) and sends
`Cache-Control: no-store`. `credentialReportContracts` (`contracts/reports/credentials.ts`)
holds its query and response. Every filter is optional: `typeId` (a live type
the viewer may see, else 404), `holder` (`members` or `staff`), `state`
(`current`, `expiring`, `expired`, `pending` or `missing`) and `withinDays`
(1 to 365, replacing each type's expiring window). `sort` is `expiresOn` (the
default; rows without an expiry date last in either direction), `name`, `type`
or `state` (expired, expiring, pending, missing, current), with `direction`;
ties go by holder name, then type name.

`credentials.query.ts` reads, inside one `forGym` transaction, the gym's live
types (restricted ones only for `credentials.restricted`), its active and frozen
members (not erased) for member types and its current staff profiles (the
login still holds a staff role, or there is no login) for staff types, then their standings through the credentials area's batch
`readHolderStandings` and `state.ts`. A type for both lists a staff profile
linked to a listed member once, as the member, since they share records.
Expiring and expired filters first find the holders with a current record
whose expiry date is in range through `credential_records_expiry_idx`, so only
those reach the holders query; a type that doesn't expire is never matched by
them. The response names every live type the viewer
may see, whatever the type filter, so the filter can offer them all; its rows
carry holder, type, state and the deciding record's ID, number and dates (a
number or expiry date the type no longer takes is left out).

`credentials.tile.ts` and `PUT /api/credentials/settings/dashboard-tile`
(`settings.manage`) turn the dashboard's credentials tile on or off against
the gym's credential options revision (0 before any row exists), audited as
`credential.settings.updated`. The tile's provider is
`areas/dashboard/credentials.ts`.

## Timing and indexes

`timing.test.ts` loads two synthetic gyms through app-role bulk inserts. Each has
300 households and members, 300 memberships, 3,450 cycle invoices and payments,
6,900 invoice lines, 165 refunds, 3,870 audit events and 44,490 check-ins across
155 classes in 2025. Two coaches alternate those classes (78 and 77), and 31 of
the classes are covers their own coach took from the other (16 and 15). The
fixture includes imports, cancellations, a June freeze with a July resume, and
December freezes. It schedules about three visits a week per active, unfrozen
member. The gyms use USD and JPY respectively: the schema enforces one billing
currency per gym. The credentials check gives both gyms three types (one
restricted) and three yearly records per member (900 each, the older ones kept
as history), then reads the whole report and its expiring and missing filters:
each within the time budget in at most eight statements, rows only from its
own gym, and the expiring read's expiry range in the index condition of
`credential_records_expiry_idx`.

The attendance, busy hours, members and revenue reports, and the coaching report for
an owner and for a coach, each run over December alone, all twelve months of 2025, and
January 2024 through December 2025 (24 months, including an empty preceding
year), with the equally sized second gym present. Tests assert 1 attendance, 1
busy hours, 1 members and 4 revenue statements and 1 coaching statement for each viewer, plus
BEGIN, gym context and COMMIT, and a generous **15 s** bound per service call.
They compare each 24-month result before and after adding the second gym, check
the underlying readers' rows, IDs and known totals, and check each coaching
viewer's known counts. Every measured query and EXPLAIN uses the app role and
forced RLS.

Earlier individual whole-service observations around migration `0028` ranged
from 7 to 197 ms on a shared workstation (PostgreSQL 18.6, Node 24.22.1).
They used separate connections and are not comparative performance evidence or targets.
Timing includes validation, bucket generation, transaction, query transfer and
aggregation; connection initialization, fixture construction, warming and EXPLAIN
replays are outside the timer. Broad ranges need every fixture row for that gym;
the planner keeps their existing scans, so the time indexes do not promise to
speed up full-history reports. Members keeps the lifecycle history of memberships
that can overlap the requested range and gets no new index.

The original one-month probe justified the three `(gym_id, time)` B-tree indexes
added in `0028` (these observations predate the cumulative refund query):

- Attendance's old `(gym_id, member_id, occurred_at)` bitmap index scan touches
  755 shared buffers for 3,360 visits. `attendances_gym_occurred_at_idx` touches 4;
  its heap scan touches 66 buffers instead of 817.
- Payments previously select all 3,450 gym receipts, then filter out 3,210.
  `payments_gym_paid_at_idx` selects 240 directly; heap buffers fall from 54 to 7.
- Refunds previously scan 330 rows across both gyms and filter out 315.
  `refunds_gym_resolved_at_idx` selects 15 directly; heap buffers fall from 6 to 2.

The migration adds only those indexes. It changes no columns, rows or RLS rules.
The upgrade test starts at the secured, populated `0027` schema and verifies the
index definitions, existing rows and isolation after migration.

Run `pnpm exec vitest run apps/server/src/areas/reports/timing.test.ts` to repeat.
Set `REPORT_TIMING_ARTIFACT` to a writable file path to opt into full captured
`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` plans for every case and retain timings.
The artifact is written once after the suite. Ordinary runs replay the
dedicated 24-month weekly attendance plan check, which verifies an equality join
on bucket numbers rather than visit-time inequalities, and a one-month revenue
plan check. The latter requires indexed payment and refund time bounds and
payment-ID lookups for cumulative refund history, and verifies that the lines
statement does not scan payments or refunds again. It builds a separate
gym with the same fixture and 5,000 additional one-minor-unit refunds in an older
month: small refund tables can legitimately favor a sequential history scan.
For a baseline run,
also set `REPORT_TIMING_WITHOUT_TIME_INDEXES=1`: it removes only these three
indexes from this test file's disposable clone, leaving the migrated template
unchanged. Unset it for the indexed comparison. Plan replays use the original
driver SQL and bind parameters in a fresh transaction scoped to the gym captured
from each statement's `set_config` binds. The 30-second statement timeout applies
only to opt-in plan measurements; ordinary statement-count callers keep their
normal timeout. Revenue tests also bound each statement's bind-parameter count.
