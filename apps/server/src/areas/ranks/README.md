<!-- SPDX-License-Identifier: AGPL-3.0-only -->

# Ranks and promotions

`configureRanks({ attendance, clock, providers })` connects the pre-registered HTTP
routes to an `AttendanceQueries` implementation and optional criterion providers.
It returns the criterion registry, which also supports explicit registration.
Until configured, the routes return 503. Tests inject their own scoped service
through `createRanksRoutes(() => service)`.

The core providers are `classes-since-promotion`, `time-at-rank` (elapsed whole
days), and `minimum-age` (completed birthdays). Each takes `{ target: number }`,
where the target is a nonnegative integer. Other providers supply their own
configuration schema and progress measurement through `PromotionCriterionProvider`.
Providers with a `moduleId` participate only when that module is enabled for the
gym. Missing or disabled providers fail closed. Evaluation happens after the
database snapshot transaction closes, so a provider can safely call other services.

Stored sub-ranks and criterion entries strip unknown keys before projection or
evaluation; create and update requests remain strict. An update that sends them
replaces them in full. The rank editor sends only changed fields, keeping stored
extensions on unrelated edits. Rank update audits use the stored row for both
before and after, while responses still strip unknown entry keys. Provider configuration is
still validated by its provider: a compatible minor cannot add configuration keys
or provider IDs that the previous minor cannot evaluate (`docs/versioning.md`).
Closing or cancelling an edited rank asks before discarding any changed field,
including its name, position, color, sub-ranks and criterion targets.

Eligibility uses active, non-anonymized members, listed by last name, first name,
then member ID, as the member list orders them. Attendance and elapsed time start
at the promotion that gave the member their current rank in the selected program (the
highest on its rank system, below), or the member's creation time while they hold
none there. Each sub-rank promotion resets those counters.
`classes-since-promotion` counts the visits attributed to the program: through the
visit's own program or its session's program links. Open training without a
program counts toward none; a gym that wants it counted links its open training
session to the program.
Staff may record a coach's promotion decision independently of eligibility targets.
History records both the rank and program's shared rank system.

`progression.ts` holds the one rank-system ordering every reader uses: the latest
promotion (`promotionOrder`: promotion time, then rank position, sub-rank, creation
time and ID), whether a member can still receive a rank (`canReceive`), the sub-rank
it would award (`nextSubRank`) and the next step (`nextPromotion`, the current rank's
next sub-rank first). The promotion check, the promotion list and `memberProgress`
sort promotions in application code with `promotionOrder`; eligibility and the
dashboard order them in SQL by the same rules. The promotion check reads the member's history in that program
after locking the member row, then sorts it.

Eligibility uses `nextPromotion` for its requested rank; member progress and the
dashboard use it across the program's ranks, including when no previous rank
exists. A next step whose rank has no criteria counts as eligible in `eligibility`
and `memberProgress` (so staff can award a first rank in bulk), but the dashboard
leaves it out, and never falls through to a later rank in that program. Eligibility and the
dashboard share one read of the latest promotions (`DISTINCT ON`, ordered by the
same date, position, sub-rank, creation and ID rules), joining the active roster
instead of binding every member ID. They consume those rows without sorting again.
The criterion registry supports an optional local `prepareBatch` provider hook;
providers without a hook retain their normal evaluator and all validation. A
batch read must use the gym attendance scope and the same `until` as every
context's clock; `prepareBatch` refuses any other context before a provider runs.
The classes provider batches through the shared attendance predicate in
`attendance/promotion.query.ts`, rather than a dashboard-specific counting rule.
`hasRankedPrograms(gymId)` says whether the gym has any active program whose rank
system has ranks; the dashboard and portal progress answers carry it.
Ready-only eligibility builds one batch for all its candidates before filtering
and paginating, so it reads the same class counts as the dashboard.

A rank counts in every program on its rank system, never across rank systems: a
member's rank in an active program is the highest they hold in any program on that
system, taking each program's current rank from its latest promotion (`highestHeld`
over those, then `higherHeld` against the program's own rank), so a blue
belt in one program is a blue belt in another on the same system and is never offered
a lower rank there. The criteria count from when that highest rank was given. Stored
promotions stay per program, and the history lists them as recorded. Eligibility, the
dashboard and `memberProgress` apply this. The promotion check compares only with the
program's own history, so staff can still record any rank there that it allows,
including one below or equal to a rank held in another program on the system, for
corrections and old history. Those reads go by the highest, so a lower one changes no
one's current rank. An equal one wins the tie in its own program, so the criteria there
count from its date, whether that is later or earlier than the other's. The member's
Ranks tab says when the chosen rank and sub-rank, or a higher one, is already held, and
starts the sub-rank at the one eligibility offers. After a failed eligibility read, a
rank with sub-ranks is recorded only once staff choose one or the read works.

`memberProgress` applies the ordering to one member's history, supplied by the caller
from its own scope. It returns each program's current rank, the next step and the
history from that same ordering, so they can't disagree, and evaluates the next step's
criteria in the caller's attendance scope. Inactive programs and the top rank have no
next step, and an inactive program shows the rank stored in it. It covers the programs
the member holds a rank in, then the programs the caller says they attended
(`attendedProgramIds`) that are active and have ranks: for those the current rank is the
one the member holds on that system in another program, if any, and the next step the
rank above it; with none, the next step is the first rank, with its criteria counted from
the member's `createdAt`, as eligibility counts them for a member with no history.
Programs with a current rank come before those without.

Every promotion locks its member and checks the current history in the same
transaction as the history row and audit. Bulk requests preflight gym references
and then commit one member at a time. If a later member fails, earlier promotions
remain saved; reload history before retrying. Duplicate or backward promotions
within one program are rejected, including concurrent requests.

A promotion may carry an optional `certificateNumber` (trimmed, 1 to 100 code
points; blank becomes null), recorded when promoting a single member or edited
later through `PATCH /api/promotions/{id}` (which edits `certificateNumber` and
`notes` under `promotions.manage` with compare-and-set `revision` checking via
`revisionGuard` / `assertRevised`, locking the member first and refusing
anonymized members or stale revisions with 409). Bulk promotion leaves
`certificateNumber` out because a certificate or registration number belongs to
one member's promotion. Append-only `promotion.created` and `promotion.updated`
audit rows record only whether notes and a certificate number are set
(`hasNotes`, `hasCertificateNumber`), never their values, and member
anonymization clears both columns on `member_ranks`.

Credential types required for promotion (`docs/credentials.md`, Requirements) add a
`credential-requirements` criterion (label `ranks/ranks:credentials`: required types
held current or expiring, out of those required) to eligibility and the dashboard,
judged on today in the gym's zone, and nothing while no type is required. A
restricted type counts there without being named. Promote checks the same types in
its transaction on the promotion's gym-zone day: a member lacking one is a 409
`credential_requirement` (`criteria.ts`, `assertPromotionCredentials`) unless the
request carries an `overrideReason`, which is kept on the promotion
(`member_ranks.credential_override_reason`, in no response; the member's erasure clears it)
and audited as `credential.requirement_overridden` with the promotion, without its text. A bulk request without a
reason checks every member before promoting any; with one, each member's override is
audited. `memberProgress` (the portal) leaves the criterion out.

Rank edits use revisions. Content packs seed missing records and preserve the
gym's names, colors, order, sub-ranks, and criteria when reapplied.
