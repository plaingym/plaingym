<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Dashboard

`createDashboardService({ members, ranks, notSeen })` requires an
explicit scoped `notSeen` read from `createNotSeenRead(scope)`. This read also
supplies `lastSeen(context, memberIds)` for promotion details. Providers have no
global database fallback. The runtime passes `createNotSeenRead()`; tests inject
their isolated scope. The static route is
included in the area barrel and OpenAPI generation; it returns 503 until configured.
The request supplies the gym, staff roles, clock, and enabled modules. Responses
are not cached by HTTP, and the web query cache includes the gym and roles.

`createWidgetRegistry(schema)` accepts frozen `DashboardWidgetProvider` entries,
rejects duplicate IDs, filters permissions and disabled modules before reading,
and validates both the provider schema and the surface contract. Providers may
return `null` to omit an empty alert; zero-valued summary metrics stay in the
response, and the web page leaves them out only while the gym has no active members.
A provider error fails the request; no internal error text is rendered by the page.
The billing endpoint and panel use the same registry (see `billing.README.md`).
`leads.ts` provides the `leads.follow-ups-due` extension widget for staff with
`leads.manage` (see `areas/leads/README.md`).
`cover.ts` provides `schedule.cover-requests` for staff with `schedule.manage`: the
count of open cover requests on scheduled classes that haven't started, with up to
20 of them, soonest first, each labelled with the class's name and local start (in the
request's locale; `2026-03-10 22:00` for English with no country) and
linking to `/admin/schedule?session=<id>`, which opens the class (see
`areas/schedule/README.md`).
`credentials.ts` provides the `credentials` mat widget for staff with `credentials.read` (every role, front desk included), only
while the gym has turned it on (`credential_settings.dashboard_tile`; off, it reads the gym's timezone and that one
row, and returns `null` without reading the report): the count of
holders and types that need action, with one count each for expiring, expired, missing and pending, from the
Credentials report's read (see `areas/reports/README.md`). Restricted types count only with
`credentials.restricted`.

Mat widgets use area services and indexed last-visit reads. Active membership means member status
`active`. Not-seen includes active members whose last visit (class or open mat) was
at least fourteen elapsed days ago. Never-attended members receive fourteen days
from creation; future attendance is ignored. Both detail widgets expose at most
100 members while their counts cover the full roster.

Birthdays today (`birthdays_today`, `members.read`, so every staff role) lists the
active members whose birthday is the gym's today (the route passes the gym's time
zone; without it, or without a members service that has `birthdaysOn`, there is no
widget), each with the age the birthday marks, at most 100 with the full count. It
isn't shown while nobody has a birthday. A 29 February birthday counts on
28 February in other years.

Promotion-ready delegates to ranks `dashboardEligibility`, considering the first
available rank/sub-rank in rank-position order for each active program. An unmet
next step cannot be skipped in favor of an easier higher rank. A next step whose
rank has no promotion criteria is left out. Members ready in
several programs appear once, using the first program in service order. Enabled
module criteria are forwarded. All service reads use separate short transactions;
the dashboard never wraps service calls in a transaction. The last-seen queries
use a lateral lookup on `attendances_member_time_idx` within `forGym`. Not-seen
filters member status and the fourteen-day cutoff in SQL, counts all matches
with a window count, and returns at most 100 rows in name/ID order. Promotion
details use the same visit rule in one read for the displayed member IDs.

The batch eligibility path reads active programs, their ranks, the active roster,
and each member's latest promotion in four sequential queries. A grouped query
counts classes since each candidate's promotion (or creation): visits attributed to
the program directly or through their session's program links. The batch uses each program's
candidate share of distinct visitors in each program's earliest candidate window
to choose its attendance read, and skips that probe for a gym with more than
four members per allowed visitor. The probe and count share one scoped statement.
The criteria registry still validates configuration, module availability and
provider results. Time, age and extension criteria use their existing providers
outside the snapshot transaction. Ready-only staff eligibility uses the same
batch before filtering and paginating. Unfiltered staff eligibility evaluates
each page's members. Portal progress evaluates one member at a time.

The answer's `hasRankedPrograms` says whether the gym has any active program whose
rank system has ranks (ranks `hasRankedPrograms`, one read after the widgets', for
every staff role). The page leaves the Promotion-ready widget out when it is false.

With one built-in class criterion, an owner load of both dashboard endpoints uses
13 SELECTs at either 300 or 1,000 members and holds at most two of the app pool's
eight connections (one per endpoint). These bounds cover the built-in mat and
billing widgets; independently registered alerts and extension criteria add their
own reads. No dashboard read holds a transaction while another service runs.
