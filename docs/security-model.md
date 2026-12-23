<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Security model

Two rules come first, and both are treated as zero-tolerance bugs:

1. **A gym never sees another gym's data.**
2. **A member never sees another household's data.**

This page explains how the code enforces them, who may do what, and how
credentials and secrets are handled. To report a vulnerability, see
[`SECURITY.md`](../SECURITY.md).

## Gym isolation

Isolation is enforced in the database, not only in application code.

* **Row-level security.** Every table has row-level security enabled *and
  forced*. Gym-owned tables carry `gym_id` and a policy that compares it with the
  transaction's `app.gym_id` setting, for both reads (`USING`) and writes
  (`WITH CHECK`). With no gym set, a query sees nothing.
* **`forGym(gymId, fn)`** (`packages/db`) is the only way app code reaches gym
  data: it opens one short transaction with `app.gym_id` set. Importing the raw
  database client elsewhere, raw SQL, and table names as text are rejected by
  lint outside a few reviewed infrastructure files.
* **System tables** (`gyms`, `gym_domains`, `jobs`, the auth tables, `backup_runs`,
  `stripe_events` and a few more) are listed in an inventory with each table's
  access kind and the modules allowed to use system context. Inside `forGym` a
  gym sees only its own system rows; system context (`forSystem`) is lint-limited
  to tenancy, auth, job claiming, the webhook inbox, setup and restore, and still
  grants no gym-owned data.
* **Database roles.** The app connects as `app`: DML only, no DDL, no
  `BYPASSRLS`, never a superuser. The `maintenance` role (`BYPASSRLS`) runs only
  migrations, backups and restore. The post-migration catalog check refuses
  direct or indirect membership of `app` in a role with `SUPERUSER`,
  `BYPASSRLS`, `CREATEROLE`, `REPLICATION` or `CREATEDB`. It also refuses
  membership in `maintenance`, `pg_execute_server_program`,
  `pg_write_server_files`, `pg_read_server_files`, `pg_maintain`,
  `pg_signal_backend`, `pg_signal_autovacuum_worker`, `pg_create_subscription`,
  `pg_checkpoint`, `pg_read_all_data`, `pg_write_all_data`, `pg_read_all_settings`,
  `pg_read_all_stats`, `pg_stat_scan_tables`, `pg_monitor` or
  `pg_use_reserved_connections`. It counts membership with any options and names
  each privileged role. In both tenancy modes, the app repeats the membership
  check at startup. A privileged membership granted after migrations blocks
  the next start, and every `gym-app` command that opens the app database
  (such as `auth reset-password`) refuses to run. The restore CLI runs the
  same check for `snapshot` and `snapshot-check`.
  In multi-gym mode the running app never holds the maintenance credentials and
  refuses to start if they are set.
  Every app, authentication and maintenance pool pins `search_path=public` at
  connection startup, overriding database, role and connection URL defaults.
* **Composite foreign keys.** References between gym-owned tables include
  `gym_id`, so a row can't point at another gym's row even through a bug.
* **Checked after migrations.** A catalog check compares every table's policies,
  `ENABLE`/`FORCE` flags, privileges, ownership and tenant keys with what the
  schema declares. A difference blocks startup. The single-gym entrypoint runs
  this check on each start. In multi-gym mode the one-shot migrate service runs
  it before the app first starts. A table the
  running version doesn't declare (a newer release's, after a rollback) passes only
  with exactly the gym policy or a system access kind's policies, forced, for the
  `app` role alone, and no more than ordinary table privileges. The schema declares
  no views, materialized views, foreign tables or functions, so the check also
  refuses any in `public` or `drizzle` the `app` role could use to read past row-level
  security: a view on which `app` holds any privilege must be owned by
  `maintenance`, have `security_invoker`, and grant no unexpected privileges. A
  view outside `app`'s reach passes whatever its invoker option. Column grants and
  privileges through `PUBLIC` count. A materialized view or foreign table passes
  only when `app` has no privileges on it and cannot act as its owner. For all three
  relation kinds, if `app` is a member of the owner role, directly or through another
  role and with any options (inherit, `SET ROLE`, or `ADMIN OPTION`, which would let
  it grant itself either), startup fails and names the relation and role. Monitoring
  extensions that grant `SELECT` to `PUBLIC` need
  [restricted grants or a separate schema](../deploy/README.md#monitoring-extensions).
  The check also refuses a
  `SECURITY DEFINER` function it can run or a trigger uses. CI runs the same check.
  The check also refuses schemas usable by `app` or `maintenance` outside `public`,
  `drizzle`, `pg_catalog`, `information_schema` and `pg_toast*`, any `app` USAGE or CREATE on
  `drizzle`, all persistent
  settings for the current database (including per-role settings), and global
  defaults for `app`, `maintenance` or all roles. Bootstrap creates no persistent settings
  and gives `app` no access to `drizzle`. Settings errors identify each setting and
  database/role scope without its value.
  A restore trusts its snapshot: its SQL runs as `maintenance`. These catalog
  checks run before restore activates secrets or uploads and keep a failed restore
  gated, but they do not sandbox arbitrary SQL. A snapshot's authentication and
  integrity checks detect corruption and mix-ups, not a snapshot built by someone who
  can write to the backup bucket (see **Backups** under
  [Secrets and personal data](#secrets-and-personal-data)), so they do not substitute
  for a trusted backup source; see [restoring](restoring.md).
* **Tests.** Every gym-owned route has a cross-gym test (gym A's session on gym
  B's resource is a 404).

In multi-gym mode the gym comes from the request's `Host` header, matched against
the verified hostnames in `gym_domains`; forwarded host headers are never trusted.
A hostname the operator adds stays unverified, naming no gym, until the operator's
check fetches the install's one-time token back through `https://<hostname>`
([Operator API](#operator-api)). Sessions, magic-link
tokens and OAuth state record the gym that issued them and are refused on any
other gym. Uploads are stored under a per-gym key prefix. Only an `active` gym is
served: a `suspended` gym, or one being deleted (`deleting`, from the moment its
deletion starts until its rows are gone), answers 404 at every hostname and its
queued jobs wait without running. The one exception is a browser opening a page at
a `suspended` gym's hostname, which gets a static notice naming the gym (503) and
reads nothing else of it; sign-in, the API and the Stripe webhook still answer 404. The [operator API](#operator-api) never resolves
a gym from the hostname at all.

Details: `packages/db/README.md` ("Startup and security", "Scoped access").

## Household isolation

Members reach the app through the portal, signed links, the kiosk and the public
pages.

* **`forHousehold`.** Portal and signed-link code may not import `forGym` or the
  database client (lint-enforced). It reads through `forHousehold`, which checks
  the login's link to the household inside the gym transaction and offers only
  named queries, no raw handle.
* **Payer and member.** Within a household, the payer sees the household's
  members, invoices and payment methods; an adult member who isn't the payer sees
  only their own records.
  `GET /api/portal/credits` requires `profile.read` and returns usable class
  balances and soonest expiries for that same member scope, without ledger rows
  or payment details. Signed links have no credit grant.
* **Portal writes.** The page sends its expected household in `X-Portal-Household`.
  Member authorization rejects a missing or mismatched household with 409 before
  any handler runs, including Checkout and booking changes. The header never
  supplies authority: the gym session and current household link still do.
* **Signed links** grant exactly one purpose for one resource: pay one invoice,
  update the household's card, sign one member's waivers, onboarding, or change
  one member's announcement subscription. The
  token is 256 random bits; only its SHA-256 digest is stored. Each request
  reloads the link and refuses it once revoked, used or expired. Staff-created
  links, including emailed and texted links, expire within 90 days of creation. A link can't
  read bookings, attendance, ranks, memberships or emergency contacts.
  Announcement unsubscribe links last 90 days and remain reusable until expiry.
  Their GET page never changes preferences; a button or a cookie-less one-click
  POST opts out only the stored member, and the page can subscribe that member
  again. The separate `announcement_opt_outs` row leaves `members.email_opt_out`
  untouched. This link grants no household, billing or waiver access and is
  excluded from staff link lists, resends and revocation. Preference writes lock
  and recheck the link and member, with their audit in the same transaction.
  The one-click POST has a separate 10,000/minute per gym/client budget and is
  exempt from the general flood limit. An unknown token (or one that the route's
  parameter check refuses) is also charged to a fixed 300/minute per gym/client
  budget, the flood limit's default, which refuses that address before any token
  lookup or counter write once spent. Known expired, revoked, used and
  wrong-purpose links answer the same 404 without spending that budget.
  Junk from other client addresses cannot spend a provider's budget. The page button/API keeps 30/minute per gym/client
  and the app's general flood protection.
* **Kiosk.** A kiosk authenticates with a revocable device token (256 random bits,
  stored as a SHA-256 hash, checked on every request) that reaches only the
  check-in endpoints, never a staff session. Settings shows the token once, as a
  setup link (`/kiosk#token=…`) and QR code; the token sits in the URL fragment,
  which the browser never sends to the server, and the page stores it and removes
  it from the address, including when a setup link is pasted into an already-open
  kiosk tab. Replacing the token clears the current check-in screen.
  Register the device from another computer, or sign out on the tablet afterwards:
  while the browser holds a staff or member session, the kiosk page shows a notice
  with **Sign out** in place of check-in, since anyone there could open the admin or
  portal with that sign-in. A demo skips the notice, and the page shows check-in
  until it has read both the session and whether it is a demo.
  Name-and-PIN check-in is limited to
  10 wrong PINs per minute per device. The limit per client address, which a
  gym's kiosks usually share, is 10 for its first registered kiosk and 5 more
  for each other one, up to 50; removed kiosks don't count, and each gym has its
  own budget at an address. A used-up budget is audited, with the limit that was
  reached, and shown on the dashboard. A search matching no household, or
  too many, counts like a wrong PIN, so the limit doesn't tell whether a name
  exists. Five wrong PINs in a row on one
  household lock that household's name-and-PIN check-in for 15 minutes, with the
  usual front-desk answer even for its right PIN (stored, so a restart doesn't
  reset it). When a search names a household exactly, only that household can be
  checked in and a wrong PIN counts only there, so guesses through one family's
  name never reach another family's PIN uncounted. The count starts again after 15 minutes without a wrong PIN;
  a right PIN or staff setting or clearing the PIN starts it again too, and each
  lock is audited. Staff who manage households see a lock in force on the member's
  profile and can clear it (audited).
* **QR check-in codes** are per member, revocable, valid only in their own gym,
  and derived with the gym's own random key; only their hash is stored.
* **Tests.** Every member-facing route has a cross-household test (household A's
  login, link, PIN or QR code on household B's resource is a 403 or 404), and every
  staff route that takes records of two households refuses a request that names both
  households' records at once.

## Roles and capabilities

Every route declares the permission it needs when it is registered; a route
without one can't be mounted, and unauthenticated access is an explicit `public`
permission. A permission is one of:

* a **staff capability**, granted to staff roles (below);
* a **member capability**, granted to the payer or member scope of a portal login;
* **kiosk check-in**, for a registered kiosk device;
* a **signed-link purpose**;
* **public**.

Navigation hides what a user can't use, but hiding is never the check: the route's
permission is. The maps live in `packages/shared/src/permissions.ts`, and a test
keeps these tables in step with it.

### Staff capabilities

| Capability | Owner | Admin | Coach | Front desk |
| :--- | :---: | :---: | :---: | :---: |
| `integrations.manage` | yes | | | |
| `ownership.transfer` | yes | | | |
| `settings.manage` | yes | yes | | |
| `plans.manage` | yes | yes | | |
| `taxes.manage` | yes | yes | | |
| `staff.manage` | yes | yes | | |
| `go_live.manage` | yes | yes | | |
| `refunds.create` | yes | yes | | |
| `data.export` | yes | yes | | |
| `members.anonymize` | yes | yes | | |
| `members.delete` | yes | yes | | |
| `members.read` | yes | yes | yes | yes |
| `members.manage` | yes | yes | | yes |
| `households.manage` | yes | yes | | yes |
| `tags.manage` | yes | yes | | yes |
| `links.send` | yes | yes | | yes |
| `announcements.send` | yes | yes | | |
| `leads.manage` | yes | yes | | yes |
| `credentials.read` | yes | yes | yes | yes |
| `credentials.manage` | yes | yes | | yes |
| `credentials.restricted` | yes | yes | | |
| `reports.read` | yes | yes | yes | |
| `reports.revenue` | yes | yes | | |
| `payments.record` | yes | yes | | yes |
| `payments.custom` | yes | yes | | |
| `billing.read` | yes | yes | | yes |
| `medical.read` | yes | yes | yes | |
| `emergency_contacts.read` | yes | yes | yes | yes |
| `attendance.manage` | yes | yes | yes | yes |
| `class_notes.manage` | yes | yes | yes | yes |
| `bookings.manage` | yes | yes | yes | yes |
| `portal_access.manage` | yes | yes | | yes |
| `schedule.manage` | yes | yes | yes | |
| `promotions.manage` | yes | yes | yes | |
| `kiosk_devices.manage` | yes | yes | | |
| `privates.manage` | yes | yes | | |
| `privates.book` | yes | yes | | yes |
| `privates.teach` | yes | yes | yes | yes |
| `timers.manage` | yes | yes | yes | |
| `displays.manage` | yes | yes | | |

`timers.manage` covers the gym's round timers (**Settings → Timers**) and `displays.manage` the gym's
display link, its leaderboard settings and documents (**Settings → Gym displays**); see
[gym-displays.md](gym-displays.md) and [Display link](#display-link) below.

The `privates.*` capabilities belong to private lessons ([private-lessons.md](private-lessons.md)):
`privates.manage` for the gym's private lesson setup, `privates.book` for booking on a member's behalf,
and `privates.teach` for an instructor's own lessons. Private lesson rows have forced gym RLS and
composite references, and the private credit ledger is append-only like the class credit ledger: only the
reason of a staff removal can change, so a member's erasure can blank it.
An instructor's availability windows and time off are changed only by that instructor (matched by their
staff profile's user) or by staff with `privates.manage`, and read only by them or staff with `privates.book`.
A staff member without `privates.book` reaches only the private lessons whose instructor is their own
staff profile; any other answers 404. The portal reads private lessons through the household scope,
only for the login's own members, and a portal cancellation checks the login's grant again in the
cancelling transaction.

`leads.manage` grants owners, admins and front desk access to lead details and
contact history. Coaches cannot access leads or contact notes. Lead rows and
contacts have forced gym RLS and composite references; intake records its source
and a source-only audit in the same transaction. Leads are never automatically
deleted or erased. Join intake records leads on submission, so unsubmitted
admissions can still be removed by admission cleanup. A check-in or a membership
activation advances a lead's stage in its own transaction (a prospect or trial
member without a lead gains one with no source); its `lead.stage_changed` audit
holds only the stage and revision. An earlier visit recorded after the lead
reached `trial_attended` moves its trial time back. Undoing the visit that set
that time moves it to the earliest remaining non-import visit when one exists.
Both corrections preserve the stage and write a `lead.trial_attendance_corrected`
audit holding only the time and revision.
`GET /api/leads/funnel` returns only counts
per source, never member details, with `Cache-Control: no-store`.
The staff list, read, edit, lost and reopen routes also require `leads.manage`
and disable caching. They exclude erased members; first edits of row-less
prospects and trial members use revision 0, and all edits compare revisions.
Won stages come only from membership activation. Lost leads remain stored,
hidden by the default list filter, and can be reopened to `contacted`.
Lost reasons are never copied into audits.
The contact log routes (`GET` and `POST /api/leads/{memberId}/contacts`) require
`leads.manage` and disable caching too. A logged contact records the signed-in
staff user; its `lead.contacted` audit holds the channel, stage, follow-up and
revision, never the note. An erased member's contacts are deleted and their
routes return 404. The dashboard's "Follow-ups due" tile also needs
`leads.manage`, so a coach's dashboard runs none of its reads.

The `credentials.*` capabilities cover members' and staff's credentials ([credentials.md](credentials.md)).
`credentials.read` lets every staff role read credential types and the records on a member or a staff profile;
`credentials.manage` lets owners, admins and front desk add, renew, edit and revoke records; setting types up in
**Settings → Credentials** needs `settings.manage`. Checking a credential the user holds or sent in, or one of
anyone in their household (approving it, recording, renewing or editing a current one, or
attaching or removing a current one's proof file) needs `credentials.restricted` too, so front desk staff don't vouch
for themselves or their family. Their household is any they have a portal login for, whether or not the login names a
member, and the household of the member their staff profile is linked to. One they sent in for another household is theirs too
(for recording a new one, while that submission waits for review). A **restricted** type (a background check, say) is fixed as
restricted when it is created and holds only a status, the provider, a reference and dates: the server refuses a number,
and no record route takes a file. Its type and records need `credentials.restricted` (owners and admins) as well, on every
route: the type list, a holder's credentials and history, a record's edit and revoke, and the warnings read
(`POST /api/credentials/warnings`, every staff role) leave them out or answer 404 without it, so a coach or front desk user never learns that one exists. A restricted type is in no email: it can't
send expiry reminders, and the weekly staff digest, which front desk gets too, leaves it out. A type's check-in requirement is enforced whoever is checking in, restricted types included: the kiosk's reason code (`credential`) names no type, and the staff standing read (`GET /api/kiosk/standing/{memberId}`) and a staff check-in's refusal name only the types the caller may read. Checking in a member past the grace period takes a reason, kept on the visit and cleared by the member's erasure; the `attendance.credential_override` audit row says only that there was one. A restricted type required for promotion or to coach is still enforced for every role: the refusal of a promotion or a coach, and the lapsed-coach read (`POST /api/credentials/coach-lapses`, every staff role), say only that a requirement isn't met (`unnamed`), never the type's name or state, without `credentials.restricted`. Going ahead despite a requirement takes a reason and is audited: a promotion's reason is kept on the promotion and cleared by the member's erasure, with the audit saying only that there was one, and a coach's is in the audit row. Restricted records are in
the owner's full data export (`data.export`). Credential rows have forced gym RLS and composite references, every change writes an audit row in
its transaction with the record's type, holder, status and dates (never its number, provider or reference), and erasing
or deleting a member deletes their records and releases their proof files after commit. Every credential route answers
with `Cache-Control: no-store`.

A record's **proof file** (a photo or PDF of the card or certificate) is an identity document. It is stored under the
gym's storage prefix, never at a public or signed address, and read only through `GET /api/credentials/proofs/{recordId}`
(`credentials.read`, the gym's staff; another gym's record answers 404 before the request body is read) with
`private, no-store`, `nosniff` and a sandboxed content security policy. Attaching or removing one needs
`credentials.manage`; a restricted type never takes one. The server checks the file's bytes (PNG, JPEG, WebP or a PDF
without scripts, forms or attachments, at most 10 MiB), never its name or declared type. The record's key is cleared in
the same transaction as a renewal, a removal or the type's switch to delete on approval, and the object is marked deleted
after commit. An hourly sweep deletes a rejected record's file, retries a failed delete and removes an upload whose save
failed. The audit row says why
a file went, never its key. `CREDENTIAL_PROOF_RETENTION` can make every type delete its file once a record is approved.

`reports.read` allows owners, admins and coaches to read `GET /api/reports/attendance`,
`GET /api/reports/attendance/hours` and `GET /api/reports/coaching`. The coaching answer depends on the viewer: owners
and admins get every coach's counts, and anyone else only the staff profile linked
to their own login (none without one), so a coach never sees another coach's ID,
name or counts.
`GET /api/reports/members` additionally requires `billing.read`, so only owners
and admins, or staff assigned both coach and front desk roles, can read member activity and churn.
Front desk staff alone and member sessions cannot read these reports; `GET /api/reports/credentials`
needs only `credentials.read`, so front desk reads that one (restricted types still need
`credentials.restricted`). Reports read only the
resolved gym's rows through `forGym` and forced RLS, including program names;
responses carry `Cache-Control: no-store`. `GET /api/reports/revenue`
requires `reports.revenue` (owners and admins) before validation. Combining
coach and front desk roles cannot grant revenue access. Its
payments, refunds, invoice lines and current catalog names
are read in one `forGym` transaction, with no billing writes.

`integrations.manage` covers Stripe, SMTP, SMS and backups: the setup wizard, and
**Settings → Integrations** after it, whose responses and audits
never contain a password, key, signing secret or storage credential. The one
exception is a new backup key pair: its private key is returned once, in a
`Cache-Control: no-store` answer, and never stored or audited. It also
covers **Settings → Updates**, the switch and nightly window for automatic patch updates
and, where the updater container installs updates, an "Update now" request for the offered
version and its withdrawal (the app only stores the request), and
**Settings → Google sign-in** (with the wizard's Google page), whose client
secret is never returned, logged or audited. On an invoice it also gates
recording a settled bank debit the hourly sweep left unrecorded because its
Stripe customer isn't the household's: the server reads the payment from Stripe
again and records it once, audited, only when it has no charge-runner attempt,
or one of this invoice's that ended as failed or canceled, and the payment succeeded
with the invoice's amount and currency.

Disconnecting Stripe deletes the gym's encrypted key and signing secret. It is refused
while billing is on, a payment or refund is in progress or a received Stripe event is
still to be processed (waiting, running, or failed with automatic retries left). Two kinds
of unprocessed event don't block it: one whose automatic retries have run out, and one that
a saved key queued again and that has failed since. The Checkout sessions
that Stripe reported expired in such events still count as closed. The app first closes, at Stripe, the payment and card pages it
opened, and checks all of it again in the transaction that deletes the key. It closes only
pages tagged with this gym, and removes only the endpoint stored with the key. Only when
Stripe refuses the key, or it can't be read, can an owner leave pages open, or disconnect
with payments, refunds or events unfinished, with a second confirmation. The audit (`integrations.stripe_removed`, no
secrets) counts what was left. The disconnect decides none of it: a reconnect to the same
account settles it. The exception is a cancelled private lesson's refund Stripe never
answered for, which is handed to staff and never sent again.

Removing gym SMTP settings counts a configured Google client for the gym as a
remaining sign-in method; it does not check whether the owner's identity can use
Google. The Email section explains this rule and asks the owner to confirm Google
sign-in first. Unreadable stored SMTP credentials count as unconfigured for login
and Google removal; email then uses install SMTP if available. The unreadable
value is logged without its contents and stays stored until replaced or removed.

On a multi-gym install the email, SMS and payments parts are the operator's by default
(`GYM_INTEGRATIONS=operator`): the sections are read-only and their write routes
answer 403 even for an owner. `GYM_INTEGRATIONS=payments` opens only the payments
part: an owner saves the gym's own Stripe key (encrypted and bound to that gym, so
no other gym can read or use it), disconnects it and switches bank debits, while email and SMS
writes still answer 403. With `GYM_INTEGRATIONS=gym` owners can name their own
SMTP server, so a gym owner's input reaches the server's network. Ports stay limited
to 25, 465, 587 and 2525, and a gym's own server must be on the public internet: the
app resolves the name once, refuses it if any address is private, loopback,
link-local, reserved or IPv4-mapped, and connects only to the addresses it checked
(trying the next one when a connection fails before login), so a name that changes
its answer can't reach a private one. TLS still verifies the name.
The public-address check queries A and AAAA outside the shared worker pool and
cancels unfinished DNS queries after ten seconds; address literals need no lookup.
Single-gym installs retain system lookup support for hosts-file names.
This holds for the test message and every real send, under either setting. A
refused host returns the same `connection` test failure as a name that doesn't
resolve. The public-address check applies only to the gym's own SMTP server in
multi-gym mode.

`payments.custom` is billing a custom amount; front desk bills catalog charge
types and existing invoices only.

A household's family discount applies to its whole cycle invoice, so changing it
also needs `plans.manage` (owners and admins), checked in the handler beyond the
routes' `households.manage`: `PATCH /api/households/{householdId}/billing-settings`
with a discount other than the stored one, or `POST /api/households` with one
above 0, answers 403 for front desk and writes nothing. Front desk can still
change the billing day by sending the stored discount, and the billing form shows
the discount read-only to them. The `household.billing.updated` audit holds the
billing day, discount and collection (whether the household pays at the gym) before
and after the change.

| Card import route | Required capability | Owner | Admin | Coach | Front desk |
| :--- | :--- | :---: | :---: | :---: | :---: |
| `POST /api/billing/households/{householdId}/payment-methods/import` | `payments.record` | yes | yes | | yes |

Card import is staff-triggered from household billing or invoice details and runs
in bounded background jobs. It reads only the linked customer's attached cards,
requires that customer's gym tag, refuses conflicting household metadata, and
deduplicates stored cards without restoring revoked cards. An existing default is
preserved; only a household with none receives the newest active card as default
after the final chunk. Provider calls run outside database transactions, and each
chunk rechecks the customer link and test-to-live switch before storing cards.

Voiding an unpaid invoice uses `refunds.create` (owner and admin only), with a
required audited reason. It refuses a processing invoice or a pending payment
attempt. It first cancels an authentication-needed attempt and expires a reserved
Checkout at Stripe, and refuses when either turns out paid or Stripe can't be
reached, so an invoice whose payment succeeded is never voided. Voiding revokes the invoice's pay links and
prevents further collection. A late Stripe success is recorded and refunded as a duplicate.

Recording a cancelled private lesson's card payment as already refunded in Stripe also uses
`refunds.create`. It calls Stripe for nothing, is audited with the staff member, and is refused
unless that refund was left to staff, by a Stripe disconnect or because Stripe took the payment in
another currency.

### Member capabilities

| Capability | Payer | Member |
| :--- | :---: | :---: |
| `profile.read` | yes | yes |
| `sms_consent.manage` | yes | yes |
| `leaderboard.self` | yes | yes |
| `photo.self` | yes | yes |
| `language.self` | yes | yes |
| `progress.read` | yes | yes |
| `attendance.read` | yes | yes |
| `checkin.manage` | yes | yes |
| `bookings.self` | yes | yes |
| `household.read` | yes | |
| `bookings.household` | yes | |
| `billing.manage` | yes | |
| `waivers.self` | yes | yes |
| `waivers.household` | yes | |
| `household.manage` | yes | |
| `credentials.self` | yes | yes |
| `memberships.manage` | | |

### Member photos

Staff with `members.manage` upload and remove any member's photo; staff with
`members.read` read it. In the portal, `photo.self` lets a login change a photo
only for a member it decides for, checked after the household boundary: an adult
for themselves, and the payer for each child of the household. Adulthood is the
leaderboard's rule (a recorded date of birth of 18 or more in the gym's timezone;
without one, only a member linked to a payer login of the household). A payer's change to another adult's photo, whether or not that adult
has a login, and a child's own login's change are 403; a member of another
household is 404. A login reads the photo of any member it may read
(`profile.read`), through `forHousehold`, as a private, uncached response. Both
paths take PNG, JPEG or WebP by file signature, at most 512 KiB, store it under a
new gym- and member-scoped key, check the member's revision, release the old file,
and audit the change: uploads with their source (`staff` or `portal`), portal
removals as `portal`, and a staff removal (the profile update clearing the photo)
as a member update. The portal's profile edit never
sets a photo key. Demo mode refuses portal uploads and removals.

`language.self` follows the same rule for a member's own language: an adult sets
their own and the payer each child's, after the household boundary; a payer's
change to another adult's language and a child's own login's change are 403, and a
member of another household is 404. While the gym has the language switcher off it
is 403 for every login; staff with `members.manage` set any member's language
through the member update either way.

### Display link

A gym's display pages (`/display/<token>` and the pages under it) need no sign-in: the token in the path is the
only key, so it gets these protections ([gym-displays.md](gym-displays.md)):

* **One per gym, random.** The token is 256 random bits (43 base64url characters). Owners and admins
  (`displays.manage`) create, regenerate and remove it; each change is audited without the token. Regenerating can
  also replace every timer's public key ([Timer pages](#timer-pages)), which the old link showed.
* **Stored as written.** Unlike other link tokens it isn't hashed, so Settings can always show the link and its
  QR code again. It is left out of gym exports and audit rows. Anyone who can read the database or a backup can
  read it; regenerate it after such an exposure.
* **Only its own gym, only while current.** A request's gym comes from its host as for every tenant route, and
  the path's token must be that gym's current token, compared in constant time. Any other token (a regenerated or
  removed one, another gym's, a malformed one) is a 404 that names nothing, from the moment the link changes. The
  hub checks the token again after reading its tiles, so a request on the old link that overlaps a regenerate is
  never answered with the timers' new keys.
* **Limited guessing.** Wrong tokens count per gym and client address, in memory and in the shared rate-limit
  store, so every app process sees them: from the 11th in a minute, every display request from that address
  answers 429 (with `Retry-After`) until the minute ends. In the app process that counted them the right token
  gets 429 too; another process refuses the right token from that address once it has refused one wrong token
  itself. A right token costs nothing. Wrong tokens sent at once count each, but all of them may be checked
  before any is counted. When the shared store can't record a wrong token, the process's own count still limits
  the address. So that a screen left on an old link doesn't lock the gym's other screens out this way, every
  display page that reads by itself (the leaderboard's refresh, the timer page's link check) stops at its first
  404 and says the page is no longer available, waits out a 429's `Retry-After`, and has no timed reload: an old
  link's screen sends at most one more wrong token.
* **Not kept or passed on.** Every display page answers `Cache-Control: no-store`, `X-Robots-Tag: noindex,
  nofollow` and `Referrer-Policy: no-referrer`, under its own strict Content Security Policy (no inline script:
  the leaderboard's refresh script is served from the app, reads the page without cookies and swaps in the board
  as inert markup). No log line, audit
  row or error carries the token: errors name the route pattern, a CSP report's page becomes `/display/[link]`,
  and Caddy cuts the token, a timer page's key and a leaderboard photo's reference (below) from the path, in its
  access log and in the error and warning lines it writes whether or not that log is on (`deploy/README.md`,
  "Access log").
* **Member photos by opaque reference.** The leaderboard shows a member's photo only while the gym's photo switch
  is on and the member has a photo and opted in; the page names no member ID, last name or storage key, and never
  carries a storage provider's signed link (whose key names the member). Each photo is linked as
  `/display/<token>/leaderboard/photos/<reference>`, the reference an HMAC-SHA256 keyed by the display link token
  over the gym, the member, the photo's storage key and the hour. The app answers it from the gym's own uploads
  (the key must sit under that member's own photo prefix and the object be a stored image, served `nosniff` under a sandboxed
  policy) only while it matches the photo of an entry on the board as read now by the board's own rules, made this
  hour or the last. An opt-out, a hide, a removed or replaced photo, a member dropping off the board, the switch or
  the leaderboard turned off, and a regenerated or removed link each make the old reference a 404, and another
  gym's reference is a 404 under this gym's link. The page keeps `img-src 'self'`.
* **Run actions only.** The one write a display page makes is a timer's run action
  (`POST /display/<token>/timers/<key>/run`): Start, Pause, Resume or Reset on that gym's timer, under the run
  revision the screen saw, and nothing else in the body. The screen posts it without cookies, the token being its
  only credential. The demo showcase refuses it as read-only. Run actions write no audit row, here or when staff make
  them: they are the exception to the audit rule ([Audit](#secrets-and-personal-data)), since a run is transient
  state that changes every few minutes.
* **Documents shown as stored, never run.** A text document is always shown as text, escaped. A PDF passes the
  waiver template document checks (10 MiB, 20 pages, no scripts, forms, attachments or other active content) when
  uploaded and again when a document names it; an image must be a PNG or JPEG by its bytes. Files live under the
  gym's own upload prefix and are served under the link with their stored type, `nosniff`, `inline` and a
  sandboxed policy, as the waiver template document is, and each client address reads them within the waiver
  documents' budget (300 a minute). Another gym's document IDs are not found. Staff upload at most 10 files a minute
  per gym, as for waiver templates. Creates, changes, deletes and reorders run one after another under a per-gym
  lock, so two documents never name one file. A daily gym job marks deleted the gym's uploaded document files that no
  document names once they are a day old, and replacing or deleting a document marks its old file at once if it was
  uploaded 24 hours before or earlier. A document may name only an upload less than 23 hours old, so it never names a
  file marked either way, also across app processes whose clocks differ by well under an hour.

### Timer pages

A timer's public page (`/timer/<key>`) and the state it reads each second (`/timer/<key>/state`) need no sign-in
and change nothing. The key is 128 random bits, unchanged by edits; an unknown, malformed, replaced or other gym's
key is a 404 alike. The display link's hub and timer pages carry the keys, and regenerating the link on its own
doesn't change them, so whoever had an old link can still read the timers' public pages until staff give a timer a
new public address (`POST /api/timers/{id}/public-key`, `timers.manage`, audited without either key): a new random
key, the old one a 404 from that commit on, the run kept. Regenerating can do this to every timer of the gym at once
(`changeTimerAddresses`, `displays.manage`, which only roles that also manage timers hold): the link and all the keys
change in one transaction or none do, and each timer is audited as for a single one. The state holds the timer's
name, settings, run and the server's time, no IDs. Both answer
`Cache-Control: no-store`, `X-Robots-Tag: noindex, nofollow` and `Referrer-Policy: no-referrer`, the page under
its own strict Content Security Policy (scripts from the app only). Caddy's access log, off unless the owner turns
it on, cuts the key from both paths, from the display link's timer paths and from the address in the redirect from
plain HTTP, and Caddy's error lines, such as for a state read while the app restarts, cut it from the same paths
(`deploy/README.md`, "Access log"). State reads are limited to 720 a minute per
client address (ten screens reading each second, and some slack) and don't count toward the app's flood limit
(below, Requests), so screens behind the gym's one address don't use up what its kiosk and staff share. The staff
list (`GET /api/timers`, `timers.manage`), which each open **Settings → Timers** screen reads every second, is
treated the same way, with its own 720 a minute per client address counted before the sign-in and permission
checks.

## Sign-in

Authentication uses Better Auth for identities and sessions only; roles live in
PlainGym's own tables. Only an allowlist of its endpoints is reachable (password
sign-in when enabled, magic-link request and verification (with its switch
confirmation, below) when email is set up,
Google sign-in and its callback when the gym has a Google client, get-session,
sign-out); every other library endpoint is a 404, and no endpoint
lists or bulk-revokes sessions. There is no public sign-up: identities are created
by setup, the gym CLI, staff and portal invitations, and the join flow. Password
mode never verifies an address, so there a staff invitation is refused for an
address whose login already has a password and no staff role in the gym: that
password may have been set by someone other than the invitee. On a single-gym
install outside password mode (the gym signs in by login link), a new staff
invitation or a role grant to a login that has a password removes that password
and ends the login's sessions in the gym, in the same transaction as the role
(audited as `auth.password_removed`), so a password nobody proved never signs in
as staff if the gym later turns password sign-in on; the person signs in by login
link, or sets a password by accepting an invitation in password mode. Installs
that ran a release before this rule get the same removal once, at the first daily
run of `staff.leftover_passwords` after the upgrade: while the gym signs in by
login link, it removes the password of every admin, coach and front-desk login
whose role was made before that run and signs those staff out of the gym once
(audited as `auth.password_removed` by the system); this run never touches the
owner's password. The run is recorded as a gym marker outside the audit log
(`auth.leftover_staff_passwords_checked`, with an audit row of the same name as history)
whatever it removed, so it never runs again, also once old audit rows are gone; in password mode, or in `multi` mode, it removes
nothing. A staff member whose password it removed signs in by login link, or a
staff member with a higher role resets the password. In password
mode a role granted to an existing account from the staff screen trusts that
account's password, so an owner should grant a role only to a login they know is
the person's own.

* **Magic links** are sent when the gym has SMTP (its own or the install's). The
  token names the issuing gym, is stored hashed, expires after five minutes and
  works once. A browser already signed in as another login keeps its session: the
  link shows a page naming both addresses, with no script, and signs in only when
  its button posts the token (from the gym's own origin) to
  `/api/auth/magic-link/switch`. Showing the page leaves the token unused, and
  counts against the verification's per-address limit as a sign-in does. A
  refused switch from the page's form goes back to `/login?error=switch_refused`,
  one over that limit to `/login?error=rate_limited`, and one that failed after
  the verification began goes by whether the link still works: to
  `/login?error=switch_refused` while its token is unused and unexpired, and to
  `/login?error=failed_to_create_session` once the verification spent it. The
  login page shows such a code to a signed-in browser too, in words that say it is still signed
  in, with a link on to its own page, and never ends or changes its session.
* **A login's first link proves its address.** Until then the address is unverified,
  and a password on the login may have been set by someone who typed another
  person's address. When the first link is opened (after the address limit and the
  switch page above), a login the gym stood behind keeps its password and sessions
  and becomes verified: the owner made at setup or on the server, and a login that
  had no password until it accepted an invitation or staff set one. A
  password made together with the login by anyone else (a household claiming its
  portal login after joining online) is removed, also if that login has since
  accepted an invitation with it, been reset or become staff. Its sessions end in
  every gym in the same transaction, a password sign-in under way at that moment is
  refused, and the gym's audit log records `auth.password_removed` by the system.
  The link still signs in, and the address gets a notice. A password that stays because the gym added it
  later (an accepted invitation, printed or emailed, or a reset) may still have been set
  for an address that isn't the invitee's: a printed invitation proves who held the
  paper, not whose address it names. So the address is told once, at that first link,
  that its login already has a password, never what it is, with what to do if the
  reader didn't set it (ask the gym for a new one, where the gym has password
  sign-in, which replaces it and signs out every device that used it; elsewhere,
  contact the gym, whose staff can remove the login's access); the gym's audit log records `auth.password_kept_notice_sent`, which nothing reads back. Nothing
  about the password, account or sessions changes, and the owner role's logins are
  never told. The rule reads when the login,
  its password and its owner role were made, so logins from before an upgrade are
  judged alike.
* **A first password on an address that was already proved is told to it.** When an
  accepted invitation (staff or household, printed or emailed) or a staff reset gives
  a login its first password and an earlier link had verified its address, the address
  gets one email that a password was set for its account, by whom (someone accepting
  an invitation, or the gym's staff) and what to do if that wasn't expected: ask the
  gym for a new one, which replaces it and signs out every device that used it. The
  gym's audit log records `auth.password_added_notice_sent`, which nothing reads back.
  An unverified login is left to its first link's notice, so an address never gets
  both, and the owner role's logins and a reset made on the server are never told.
* **These password notices are sent at most once, and hold nothing up.** Each is queued
  in the transaction that makes the change, with the login's ID and only a keyed digest
  of its address, and
  sent by a job, so a restart doesn't lose it and a failing mail server is tried again
  for about half an hour. It goes only to the address it was queued for: after a
  sign-in email change in between it ends unsent, since the new address may belong to
  whoever set the password. The change's own notice to the old address, tried once,
  then says that a password was set or removed. (Changing `AUTH_SECRET` in that half
  hour ends a waiting notice unsent too.) A sign-in, acceptance or reset never
  waits for a notice and never fails because one can't be queued or sent. One whose sending has an unknown outcome
  isn't repeated. **A gym without email can't tell anyone:** the notice ends unsent, is
  only logged, and isn't sent once email is set up. That is also where
  `AUTH_PASSWORD_LOGIN=auto` takes passwords.
* **A password sign-in counts only while its password stands.** The password is checked
  before the session exists, so a reset, a removal or the login's own change can commit
  in between. The stored password is read again once the session exists: if it isn't
  the one that was checked, the session ends and the sign-in is refused as one with a
  wrong password.
* **The page a session ended on** is offered after the next sign-in in that tab, or
  by the email link requested there, for up to 15 minutes once Google or an email
  link is used, and only to the same login; anyone else lands on their own start
  page. An email link's page also needs a sign-in as the address it was sent to.
* **Passwords** are for self-hosted installs without email. `AUTH_PASSWORD_LOGIN`
  is `auto` (on only for a gym with no SMTP), `on` or `off`; multi-gym mode
  requires `off`. Hashes are Argon2id (19 MiB, two passes) with a random salt,
  and a process runs at most two hashes at once.
* **Google** sign-in is on only when the gym has a Google OAuth client: the
  server's configuration (`GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`), which
  wins when set, or on a single-gym install the client the owner entered (owners
  only; stored encrypted, its secret write-only: never returned, logged or audited).
  In multi-gym mode the client comes only from the install, never from a gym
  owner, and a stored one is ignored. The client is looked up on each Google
  request, so a change needs no restart. The OAuth state
  records the gym that issued it, and a callback whose state another gym issued,
  or that is unknown or expired, is refused before the code is exchanged, so a
  Google sign-in never crosses gyms. Google signs in existing identities only (no
  sign-up, no sign-in with a bare ID token) and joins an identity by email only when
  both Google's address and the identity's own are verified. The app keeps the
  Google account's ID and none of its tokens.
* **Rate limits.** Two limits, both counted in the database so every app process
  shares them, and both answered with 429 and `Retry-After`, plus a per-gym
  ceiling on login links to unlinked addresses (the last bullet below).
  In `multi` mode both budgets belong to the resolved gym, so traffic at one
  gym cannot close sign-in at another. Single-gym budgets are unchanged:
  * **Per client address:** 20 attempts a minute at each of password sign-in,
    magic-link requests, magic-link verification and Google sign-in. This bounds
    one address trying many accounts, while a class signing in from the gym's Wi-Fi
    or visitors behind a carrier's shared address aren't locked out together.
  * **Per account:** 10 failed password attempts in each fixed ten-minute window,
    and separately 10 magic-link requests, keyed by the normalized email whether
    or not an account has it. The window's row stores a keyed digest (HMAC) of
    the normalized address under `AUTH_SECRET`, never the address or a plain
    hash of it, so someone who reads `auth_rate_limit` or a backup can't test
    guessed addresses against it. Open windows start again once when an install
    upgrades to this keying or changes `AUTH_SECRET`; the old rows end within
    ten minutes and are pruned. Only requests admitted by the address limit count.
    Password checks reserve a slot before verification and release it on a 200
    response; concurrent checks therefore count while in flight, and interrupted
    requests keep their slots. Successful sign-ins do not spend the account's
    budget. Refusals do not extend the window. The password window also counts
    the password checks a portal onboarding claim makes for an address that
    already has a login (password mode); a right password whose claim goes
    through gives its slot back, and a wrong password, a staff account and a
    login with no password get the same refusal. Accepting a staff or portal
    invitation in password mode counts too when the invited login already has a
    password: the slot is reserved before the password is checked, a full window
    answers 429 and leaves the invitation unused, and a right password gives its
    slot back once the acceptance commits. This bounds guessing one account's
    password from many addresses and the sign-in emails one address can be sent
    (in `multi` mode each gym counts its own window, so one address can be sent
    up to 10 links a window from each gym of the install).
    An attacker can still exhaust an account's window with failed passwords or
    link requests, refusing even a correct password until the window ends;
    Google sign-in and an already-sent link still work. The owner's CLI reset
    clears the account windows so an owner without email has a recovery path.
  * **Per gym, to unlinked addresses:** the sign-in page sends at most 100 login
    links an hour, counted in the database, to addresses with no staff role and
    no household login in the gym, so one client can't turn the gym's mail server
    on strangers. Addresses linked to the gym are never counted or refused, and
    the links the app sends itself (the first owner, a portal claim, a join's
    sign-in link) aren't counted. Every public request runs the linked check and
    the same two statements on the ceiling's row, a linked address's never
    changing the count. A send the mail server provably never accepted because
    the gym's sending service failed before the message (the connection, TLS,
    the login, or a refused sender), with no temporary (4xx) reply, gives its
    slot back. A failed connection (refused, reset or timed out) gives it back
    only as the gym's first service failure: within 5 minutes of the latest one
    it keeps it, since a provider can throttle by dropping connections. Every
    refusal of the message at `DATA` keeps it, even a policy refusal (an
    `X.7.Y` status) that answers 503 as the service's failure; so do a
    temporary failure, a refused recipient, a send whose outcome is unknown, and one held back for a suppressed address, so refused addresses
    can't open unbounded SMTP sessions that get the gym throttled by its
    provider, or keep a throttling provider busy. Past the ceiling nothing is sent,
    and the
    server logs `auth.login_link_ceiling` with the gym and the limit, never the
    address, once per window. Each gym counts its own, in either tenancy mode.
    A dropped request answers like a sent one: it waits the median time of the
    gym's newest five real sends, and answers 503 `EMAIL_UNAVAILABLE` when the
    latest one failed through the gym's mail server in the last 5 minutes, 200
    otherwise; a later send refused for its recipient or its message ends that
    failure, as a success does, since the server accepted the connection, the
    login and the sender, but adds no duration, since fast refusals must not
    shorten the wait. The process keeps only those
    durations and that time, per gym,
    never an address. What still differs: an app process that has sent nothing
    for the gym since it started answers a dropped request at once with 200; a
    failure is imitated only for 5 minutes after it; the wait is capped at
    2 seconds, so a slower mail server still answers later for a linked
    address; a send to an unlinked address that the sending service failed
    gives its slot back with one more statement; and each app process keeps
    its own record.
* **Resets.** Staff may reset the password only of users whose roles are all below
  their own (a member who is also staff counts as staff). Only an owner may change
  or revoke an existing admin role, so an admin cannot demote a peer to reset
  that login's password. An owner resets their
  own password with `gym-app auth reset-password <email>` on the server. A reset
  deletes all of the user's sessions. The owner's CLI reset also clears that
  account's password and magic-link request limits; address limits still apply.
  A signed-in login that has a password, owners included, can instead change it
  on its account page by giving the current one, where password sign-in is on
  for the gym in `single` mode. This is not a reset, so the role rules above
  don't apply. Each attempt spends a slot of the password sign-in account window
  (a right current password gets it back, as a successful sign-in does), so wrong
  guesses here count against the same budget as wrong sign-ins. The new password
  applies only if the stored hash is still the one verified; the session that
  asked stays signed in, the login's other sessions in the gym end in the same
  transaction, and an audit event without the password or its hash is written.
* **Sign-in email changes.** Every staff and portal login has an account page
  (`/admin/account`, `/portal/account`) showing its sign-in email, sign-in methods
  and access in the gym, where it may change its email and, when it has a
  password and the gym has password sign-in on, its password (see **Resets**). The routes act only for
  the session's own login; no request names another. A session alone can't move
  the login (an unlocked front-desk computer, say): the request first proves the
  login in one of two ways.
  * **The current password**, where the login has one and the gym has password
    sign-in on. A wrong one is refused like a wrong current password on the
    password form (and records and sends nothing); each counts against the
    login's password sign-in limit, and a right one gives its attempt back.
  * **A link to the current address** otherwise (the login has no password, or
    password sign-in is off for the gym). Nothing goes to the new address until
    that link is opened, and it names the new address only masked. Opening it
    replaces it with the link to the new address; it never applies a change.

  The app then sends a link to the
  new address, stored hashed under the issuing gym for one hour and one use, and
  the change applies only when that link is opened, on that gym's hostname; a link
  of either step opened while another login is signed in on the browser is refused.
  Asking again replaces every outstanding link of the login. An address
  another login uses gets a short in-use notice instead of a link, with the same
  request response and pending summary as a free address; opening a link still
  refuses an address in use. With the password proof, at request time the old
  address gets a notice naming the new address only masked, even if delivery to the
  new address fails. Failed notices to the old address are logged. A login may ask
  five times an hour; like the sign-in windows, its open windows start again once
  when an install upgrades to the release that keyed them or changes `AUTH_SECRET`.
  Applying the change marks the new address
  verified, ends the login's other sessions (the session that asked stays signed
  in), writes an audit event without either address, and sends the old address a
  notice that names the new one only masked, and tells it what a password notice that
  wasn't sent yet was about (see above).
  * **Staff notes.** A coach or front desk user can't make a change that would open
    staff notes that may be about them (see **Staff notes** under
    [Secrets and personal data](#secrets-and-personal-data)). It is refused when it is asked for, before any
    email, and again when either link is opened; the refusal says to have an owner or
    admin link their staff profile to their member first.
  * **Language.** Each of these mails is written in its reader's own language,
    else the gym's, never the asking request's: the changing login's, and for the
    in-use notice that of the login holding the address. The page a link opens
    posts the token back to be shown in the changing login's language. That post
    only reads; for an unknown, expired or used link, another gym's, or while
    another login is signed in, it answers with the page as served.
  * **A linked Google account is unlinked** when the email changes. Google joins a
    login only by a matching verified address, and was linked for the old one; kept,
    it would go on signing in to a login that address no longer names (an old work
    account, say). The next Google sign-in with the new address's account links again.
    A password is kept.
  * **Single-gym installs only.** In multi-gym mode one login's address is shared by
    every gym it belongs to, so no gym may change it for the others; the page says so.
  * **Lost mailbox.** An owner who can no longer read the old address moves their
    login with `gym-app auth change-email <old> <new>` on the server. Server access
    is the proof, as for a password reset: the change applies at once, ends every
    session of the login, unlinks Google and is audited as the system.
* **Setup.** The first owner is created, or a backup restored, only with the
  `SETUP_TOKEN` from the server's `.env`, sent from the private link the installer
  prints. A valid certificate for the hostname is not enough. The token has no
  expiry date: until the owner account exists, whoever holds the link can create it or
  start a restore; from then on the wizard's other steps also need that owner's
  sign-in, and once setup is complete the link opens nothing. So open it soon after
  installing. On a one-file Compose install the token is a file in the `secrets`
  volume instead, and the link is printed to the `setup-link` container's log on each
  start until setup is complete, where anyone who can read the containers' logs can
  read it (with Docker access they could read the file as well). Every first-boot
  request counts toward the install's request limit whether or not its token is
  right, so wrong tokens are refused with 429 once the budget is spent.
* **Restore safety.** Restore turns billing, member emails and member texts off and holds backup
  pruning until an owner explicitly confirms the old server is gone. The backup
  request action is for owners/admins; releasing pruning is owner-only and audited.
* **Cookies.** Every cookie the app sets is SameSite=Lax and host-only (no
  `Domain`), and every cookie the server sets is HttpOnly. The one a page's script
  writes is `lang_choice`: the language the sign-in page's switcher chose, for an
  hour, beside the server's `lang` cookie. It holds only a language tag and
  grants nothing; it lets that choice, and no other, be saved as a member's own.
  In production, which serves only HTTPS, each name also carries the
  `__Host-` prefix: the session and other sign-in cookies are `__Host-better-auth.<name>`,
  the signed-link Checkout receipt `__Host-plaingym_link_checkout`, the pending join
  `__Host-plaingym_join`, the public private lesson page's booking `__Host-plaingym_privates`
  and visitor `__Host-plaingym_privates_visitor`, and the language choice `__Host-lang` and
  `__Host-lang_choice`, all `Secure` at `Path=/`. Browsers accept a `__Host-` cookie
  only from the host itself, so a page on another hostname under the same parent
  domain can't set one that this gym's site then receives (cookie tossing). In
  production no cookie is read under any other name, in either tenancy mode:
  `__Secure-better-auth.session_token`, `plaingym_link_checkout` and `plaingym_join`
  are ignored there. Clearing the Checkout receipt expires its `__Host-` name.
  Development over plain HTTP keeps the unprefixed names.

Details: `apps/server/src/infra/auth/README.md`.

## Requests

* **CSRF.** Cookie-authenticated writes need an `Origin` that matches the gym's
  canonical origin, and cross-site Fetch Metadata is refused. The Stripe webhook
  path is exempt because it verifies Stripe's signature; kiosk calls use a bearer
  token instead of cookies.
* **Rate limit.** 300 requests per minute per gym and client address by default
  (`RATE_LIMIT_PER_MINUTE`), held in process memory as flood protection. On a
  single-gym install it runs before the gym is looked up, keyed per client for the
  whole install (the one gym's budget, whatever `Host` a request carries), so a
  refused request costs no database work; a multi-gym install checks it after
  resolving the gym. The one-click unsubscribe `POST /l/<token>` (that route alone,
  matched from its contract where the flood limit is mounted) uses its own
  10,000/minute per gym/client budget instead, with tokens that don't resolve held
  to 300/minute per gym/client. A timer screen's state read (`GET /timer/<key>/state`)
  also skips it for its own 720/minute per gym/client budget ([Timer pages](#timer-pages)).
  A single-gym install checks that budget too before the gym is looked up, keyed per
  client for the whole install, so a refused read costs no database work; a multi-gym
  install checks it after the gym and session lookups. The staff timer list read
  (`GET /api/timers`, that read alone: timer writes and every other staff route stay
  under the flood limit) skips it as well for its own 720/minute per gym/client budget,
  counted before the session and permission checks, so anonymous reads count too; a
  single-gym install checks it before the gym is looked up, keyed per client for the
  whole install, and a multi-gym install right after. Sign-in, kiosk PINs and CSP
  reports have their own limits. Behind Caddy, `TRUST_PROXY=true`
  makes the last `X-Forwarded-For` entry the client address. **Limit:** Caddy's Docker
  network is IPv4 only, so every visitor connecting to the server over IPv6 has that
  network's gateway as their address, sharing one budget in each per-address limit; a gym's
  name gets an A record only (`deploy/README.md`, "IPv4 and IPv6"). Nothing else trusts
  forwarded headers, except that with `TRUST_CLOUDFLARE=true` (set by the installer
  when the hostname is proxied by Cloudflare) the app takes the client from
  `CF-Connecting-IP` when, and only when, the address Caddy forwarded is in
  Cloudflare's published ranges (the canonical `deploy/cloudflare-ranges.txt`,
  packaged with the app and read by `core/cloudflare-ranges.ts`). From any other address the
  header is ignored, so it changes nothing for a server that isn't behind
  Cloudflare. A comma-joined `CF-Connecting-IP` uses its first valid address. A
  malformed or missing header logs a diagnostic at most once a minute per process,
  without logging its value; if no entry is valid, the forwarded edge address is used.
  **Limit:** those ranges are shared by every Cloudflare customer, and
  the server also accepts connections that don't come through the proxy, so
  traffic sent from inside Cloudflare's network (for example a Worker opening its
  own connection to the server's address) can choose `CF-Connecting-IP`. That
  defeats per-address limits only: not authentication, and not the per-account
  sign-in limit. An optional, off-by-default setting closes it for a self-hosted
  install: with `CLOUDFLARE_ORIGIN_SECRET` set, Caddy answers 403 to every request
  without the matching `X-Origin-Secret` header, which a rule in the owner's own
  Cloudflare zone adds, removes the header before the app, and keeps it out of its
  logs. It doesn't stop floods aimed at the server's address or anyone who learns the
  value, and a wrong rule refuses every visitor (`cloudflare.md`, "Require a secret
  header").
  The one-file Compose install (`deploy/compose.nas.yaml`) reaches visitors through
  one of four HTTPS routes, and in each Caddy sends the app one `X-Forwarded-For`
  entry a visitor can't choose; whatever a visitor sends in `X-Forwarded-For` is
  dropped (`deploy/README.md`, "HTTPS routes"). With Caddy's own certificate and in
  local test mode it is the connection's own address. Behind the NAS's reverse proxy
  (plain HTTP on a port published on the NAS's loopback only) it is the last address
  that proxy added, when the connection comes from a private range, so one hop is
  trusted and no more; a connection from anywhere else gets its own address. Through
  a Cloudflare Tunnel (a listener that isn't published, so only the project's own
  containers reach it: the tunnel's, and the app and setup-link containers on Caddy's
  other network) it is `CF-Connecting-IP`, which Cloudflare writes itself. Local test
  mode never has a public hostname: the install's init takes only the NAS's own
  address on a private network, with port 8443.
  Public intake routes name stable budgets for the PostgreSQL counter store;
  runtime startup enables it with `registerIntakeRateLimits`. These limits run
  before route body parsing and validation. Join, trial and drop-in budgets, and
  demo copy creation, group IPv6 clients by /56; other budgets keep /64. IPv4 (including mapped IPv4) is
  unchanged. All use
  fixed windows shared across processes and restarts. The public token routes
  (portal invitation acceptance, portal claim completion and staff invitation
  acceptance) have named budgets too. Once the database refuses a budget, the
  process refuses that client locally until the window ends, without another
  database transaction; another process may still ask the database once. A
  rejected counter write returns the usual 429 with `Retry-After` when a separate
  connectivity probe succeeds, is logged (`rate_limit.intake_store_failed`, at most
  once a minute per process) and is remembered for one second only, so the
  database is asked again soon after it recovers; a database outage
  follows normal request error handling. An hourly sweep removes expired windows
  in batches of at most 5,000 rows. App factories without runtime registration and
  unnamed budgets keep in-memory counting; authentication and kiosk budgets are
  independent.
  New join, trial and drop-in admissions additionally share per-gym ceilings of
  10,000 participants and 1 GiB of decoded signature images per fixed UTC hour,
  plus 4 GiB of images per gym-local calendar day, resetting at local midnight
  through `@plaingym/shared/time`. Images round up to KiB per admission. Join and
  drop-in reserve after applicant, plan/readiness, template and PNG validation
  (and join's signer and discount-code validation), before creation/storage.
  One PostgreSQL transaction reserves participants and both byte windows;
  refusal rolls back every increment. The daily limit bounds repeated uploads
  before cleanup; reaching it closes new image admissions until the next local
  day. Image-free trials can use any remaining participant allowance.
  Staff mail from trial and drop-in intake is bounded apart from these ceilings:
  a gym's first 20 intakes in a UTC hour notify each owner and admin one by one,
  and later intakes that hour send one digest per recipient after the hour,
  counted in the same PostgreSQL store. A counter failure sends the intake's own
  notice instead, and nothing is refused because of the count.
  Refusals return 429 with the page's own text and the exhausted window's
  `Retry-After`, and log `public.intake.ceiling_reached` without personal data.
  Counter failures use the short busy-retry text and `Retry-After: 1`, rather than
  claiming the ceiling was reached; database outages follow normal error handling.
  Failed work after reservation retains its allowance until each window ends,
  except a private lesson booking's prospect: a request that got an earlier
  request's prospect, or was refused before making one, gives its participant
  back. A refused reservation leaves remaining space available to smaller requests.
  Existing admissions can finish without spending this allowance. Drop-in and
  join cleanup share one durable claim/storage/marker helper, reusing a
  successful uploads lookup for the rest of the run (the next candidate retries
  a failed one) and checking eligibility under household/member locks.
  The nightly `public.drop_in.cleanup` batch job removes
  unsigned, unchanged drop-in admissions after their 24-hour window, including
  their automatic leads and households, then marks images through storage outside
  transactions. A durable marker permits retry. Completed or partially signed
  visits and staff changes are retained with their signatures. Partly signed
  prospects can finish after 24 hours only with an already signed image from the
  same public admission and exactly matching applicant and contact details.
  An unrelated staff image cannot extend an expired admission or sign for an
  enrolled household. Unsigned expired admissions still fail before signing.
* **Public private lesson booking (`/privates`).** Its routes exist only while the gym has private
  lessons on (404 otherwise) and answer `no-store`. A booking spends the submission budget `/trial`
  and `/drop-in` share (ten per gym and address per 15 minutes, before validation); its waiver
  images come through `POST /drop-in/signatures` and its admission budget. Requests over 1 MiB get
  413, names with control characters or line breaks are refused, and a new prospect spends one
  participant of the per-gym intake ceiling (a drop-in admission already did). The page never
  looks up or changes a household by email: a known address gets the same status, body and headers
  and a new prospect household. A request ID replays only for the same visitor's details; a second
  request under one ID gives back its participant, and one whose earlier prospects staff since
  erased or changed (any update of a prospect's member or household row; with no booking under
  the ID) makes a new prospect. Open times
  name only the gym's instructors and prices, never a booking. The booking cookie (HttpOnly,
  `SameSite=Lax`, two hours, signed for the gym) names only the visitor's own booking, for its
  return page and for releasing its own hold; a `GET` never releases. The cancel link's token is an
  HMAC over the gym and one booking made on this page; another gym's token, a tampered one, or one
  for a booking made elsewhere answers 404. The token has no expiry of its own: the booking's
  cancellation cutoff is what stops it working, after which the page says to contact the gym. Its
  page sends only the origin as `Referer`, so the token never leaves the page. Caddy cuts the
  token from the path in its access log, off unless the owner turns it on, from the address in the
  redirect from plain HTTP, and in the error and warning lines it writes whether or not that log is
  on (`deploy/README.md`, "Access log").
* **Body limits** per route, applied before parsing. Routes allowing more than
  1 MiB require a valid `Content-Length` for a body and refuse transfer encoding
  before buffering (including join forms, signatures, CSV uploads, documents,
  credential proofs and website design images). Credential submissions and proofs,
  display documents and waiver template PDFs over 1 MiB also share a limit on
  uploads running at once, one for each login, two for each gym and four in each app
  process, so these uploads can't fill the app's memory. One over it gets a 429 with
  the `busy` reason before its body is read, and isn't counted by the route's rate
  limit. Each must average 40 KiB a second once it has run for 30 seconds; a slower
  one ends with a 400 and frees its place. The average counts from the start, so an
  upload that sends most of a 10 MiB file quickly and then stalls holds its place for a
  little over four minutes at most. For two minutes after an upload is ended as too slow,
  its login can't take its gym's last free place, or the process's last free one, and gets
  `busy` instead. So two slow logins can't hold both of a gym's places again and again,
  and on an install with several gyms, slow logins of different gyms can't hold all four
  of a process's places that way. For the process's last place, an upload the same login
  had ended in another gym counts too. With both of its gym's places free, and more than
  one of the process's, it uploads as before. The cost on such an install: while other gyms are
  uploading, a person on a slow connection may get `busy` though nothing is running in
  their own gym, and has to try again. A single-gym install never reaches the process's
  last place. Each app process remembers this in memory. What is left: a login counts as
  slow only once one of its uploads has been ended, so logins that haven't had one ended
  yet, several logins taking turns, a login that breaks off its own slow upload before it
  is ended, or uploads that send most of their bytes first and stall near the end can
  still take up both of a gym's places, or with logins of several gyms all four of a
  process's, for part or much of the time. Uploads of 1 MiB or less are never refused by
  this limit. A browser that connects without HTTP/2 (through a proxy that doesn't offer
  it) doesn't show the answer to an upload ended as too slow, and on a very slow
  connection can miss `busy` too: the connection closes while it is still sending.
  Chromium then sends the whole file again, over and over while the page waits. Each try
  takes a place only until it is answered, and can't take the gym's or the process's last
  free one. Showing the answer would mean reading the rest of the file at the sender's
  speed first, which would hold it back from HTTP/2 browsers too, so the app doesn't.
  What avoids this is the owner's setting: a proxy of their own
  should offer visitors HTTP/2, as the shipped Caddy does where it holds the certificate
  ([NAS guide](install-nas.md#behind-the-nass-reverse-proxy)).
* **Headers.** Every response enforces a Content Security Policy. By default (the
  admin, portal, kiosk, setup wizard and API) scripts, styles, fonts, connections and
  form submissions stay on the app's origin, server-rendered inline scripts need the
  response's nonce, images may also be `data:` URLs or come from the uploads bucket,
  and application pages may not be framed (`frame-ancestors 'none'`, plus `X-Frame-Options: DENY`).
  Every response, errors included, sends `X-Content-Type-Options: nosniff`, so API
  answers and stored images are read only as the type they declare.
  Validated waiver documents allow same-origin framing, with a sandboxed policy
  and `X-Frame-Options: SAMEORIGIN`; public signing pages allow these same-origin
  frames. An always-visible document link supports browsers without inline PDFs.
  Uploads accept plain web, email and page links and a `GoTo` opening-page action,
  or a destination-array opening action whose first item is one of that document's pages;
  other annotation subtypes, active actions, forms and embedded files are refused.
  Rendering a signed record checks its stored document hash and resource bounds
  without reapplying upload acceptance policy. Document processing allows at most
  two waiting jobs per gym within its eight-job queue; overload returns 429 with
  `Retry-After: 1` and the `busy` reason, the only 429 the clients answer with
  "busy, try again" (rate limits keep their own `Retry-After`; demo quotas have
  none). Template reads allow 300 requests per gym/client per minute so
  members sharing an address can read several documents, and refused frames show
  a retry page. Every document read streams the object once while checking size and
  digest, withholding the last chunk unless both match. Altered bytes truncate the
  response before its declared length, and concurrent reads each hold only a few chunks.
  Public pages, signed links and downloads send stricter policies of their own; the
  public website's pages run no script and allow only their structured-data block,
  by the response's nonce. Their styles, images and fonts come only from the app's origin, so a gym's
  uploaded website design (CSS checked server-side: no `@import`, `url()` only to the gym's own uploaded
  files, no `expression()`, `behavior`, `-moz-binding` or `</style`) can't load anything from elsewhere
  or run script. Only the website's pages link it; the core public pages, portal, kiosk, displays and
  admin never do. A WOFF2 font from the design can be chosen as the brand's font for those other screens:
  the app serves its own copy from the gym's brand folder (`/public/pages/brand-font/{version}`, public like
  the logo, only while the brand names it), and only the file's hash reaches their CSS, never its name.
  The design's own HTML (a header, footer, home banner and up to 10 extra pages) is
  rebuilt from an allow-list on upload and again before it renders: no `script`, `style` elements or
  attributes, event handlers, forms, embedded content (`iframe`, `object`, `embed`, media) or document elements;
  links only to `https:`, the app's own paths or fragments, and images only from the design's assets or
  the app's image paths, so the policy keeps `img-src 'self'` and no script. It renders only on the
  website's pages, and its prices, classes and join, trial and portal links are placeholders the app fills.
  The Source code link (AGPL §13) is always rendered. On a page with a design's stylesheet it sits in a strip
  at the end of the page, guarded by a cascade layer linked before the theme and the design, which a
  design may not name: its rules can't restyle the strip, cut it off, lay a pseudo-element of `html` or `body`,
  the page's `head` or an endless page transition over it, or move it past the screen's edge. CSS that makes the whole page invisible
  or untouchable, leaves it no room, or moves `body` or the room inside it off screen, still hides it (the
  [website module's README](../apps/server/src/modules/website/README.md#the-source-code-link) has the rules):
  doing that with a gym's own uploaded CSS is that gym's choice and responsibility.
  Payment pages are left by navigation, never by a form submission, so Stripe
  Checkout needs no exception in `form-action`. Every policy, the default one and
  each route's own, reports its violations to `/csp-report`, where they are logged
  without IDs, tokens or query strings, within per-client, per-gym and install-wide
  budgets held in memory, so a report costs no database read. In multi mode the
  runtime loads a map of active gyms' verified hostnames at start and refreshes it
  every minute, outside report requests: aliases share a gym budget and unknown or
  unverified hostnames share the install budget. A hostname verified or removed
  takes effect within a minute.
  In production only the gym's default hostname from the resolver gets
  `Strict-Transport-Security` in multi mode; aliases do not. Single mode uses the
  configured HTTPS install origin (one year, no `includeSubDomains`).
  A proxy that adds its own scripts to pages, such as Cloudflare's Web Analytics,
  causes violation reports that the policy blocks harmlessly (see `cloudflare.md`);
  the policy doesn't allow them.
* **Validation.** Every route's input is parsed with its shared Zod contract
  before the handler runs.

Details: `apps/server/src/core/app.md`.

Uploaded waiver PDFs are hostile input. Before storage, the PDF module checks
the file envelope, cross-reference tables, compressed-object syntax and page tree,
including single-revision hybrid files, linearized files and bounded predicted
cross-reference streams. The final index must account for every object without
conflicting definitions. Validation rejects encryption, active actions, forms, attachments, hidden layers and
external references. Size, page count, syntax, decompression, queue and concurrency
bounds apply. The parser has no network or evaluation path; document bytes and
text are not logged. Documents use immutable gym-prefixed keys, and signing and
downloads verify their bytes against the snapshot's SHA-256. App-served five-minute
capability URLs bind each read to its gym and document; both local and S3 responses
use `application/pdf`, `nosniff`, sandboxed CSP and `Cache-Control: private, no-store`.
Only the same origin may frame them, so a multi-gym install issues a page's
document URL on the hostname the request came to, which the tenant resolver has
matched to the gym. A single-gym install answers any Host header and always issues
it on the configured origin.
Link issuance reads metadata only; the download checks the complete content hash.
Document reads and capability downloads are rate-limited per client within each
gym, separately from uploads. Bad tokens cannot consume a gym-wide download budget.
Old versions and documents referenced by signatures remain retained after retirement.
A daily gym job marks deleted the gym's uploaded template documents that no
template version and no signed record names once they are a day old; a version may
newly name only an upload less than 23 hours old, so no save names a file that job
removes. It reads only the gym's own template upload prefix, never signature images
or signed copies.

## Secrets and personal data

* **Encrypted at rest.** Stripe keys, SMTP passwords, backup destination
  credentials, a gym's own Google OAuth client, OAuth tokens (Google sign-in stores none), the gym's QR key and the backup blob-naming key are
  encrypted in the database with AES-256-GCM under `APP_ENCRYPTION_KEY`
  (`packages/db/src/encrypted-fields.ts`, `apps/server/src/core/secrets.ts`).
  Passwords, PINs, check-in codes and link tokens are hashed, not encrypted. The gym's display link token is
  stored as written ([Display link](#display-link)).
* **Bound to their row.** Each value is a `v2` envelope whose authenticated data
  is its secret class, its table and column, and the ID of the row holding it
  (the gym for `gyms` columns, the account for sign-in tokens). Someone who can
  write to the database but doesn't have the key can't move one gym's Stripe or
  email settings into another gym's row, or a value into another column: it no
  longer decrypts there. Values stored before `v2` (`v1`, bound only to their
  class) could open in any row of their class. In multi-gym mode
  (`TENANCY=multi`) the server and `gym-app` commands refuse `v1` values when
  they read them, so a saved `v1` value put into another gym's row doesn't open
  there. A refused `v1` value fails with the same error as a wrong key, and the
  process logs one `secrets.v1_refused` warning per secret class, owning row ID
  and column (never the value or the key). Single-gym installs still read `v1` values
  for compatibility (one gym, so no value can cross gyms). The step after
  migrations receives the app key. On a single-gym install it rewrites every
  `v1` value it can open as `v2`, bound to the row it is in then. In multi-gym
  mode (the one-shot migrate service's `database.sh prepare`, or `migrate` with
  `TENANCY=multi`) it opens no `v1` value: each stays as it is, stays refused, is
  counted as unreadable and is logged with the same warning, and the step still
  succeeds. A `migrate` run with `TENANCY` unset does the same when the install
  holds more than one gym; with one gym or none it rewrites them. So a saved
  `v1` value put into another gym's row isn't adopted at a later deploy or
  restart. Key rotation and restore's re-key still turn `v1` values into `v2` in
  every mode, bound to the row each is in then. So on a multi-gym install,
  replace each value `secrets.v1_refused` names before rotating the key
  (`deploy/README.md`, "Rotating the encryption key"). Every save, restore and
  key rotation writes `v2`.
* **Key rotation.** `deploy/rotate-key.sh` replaces `APP_ENCRYPTION_KEY` with the
  app stopped: the `maintenance` role re-encrypts every registered value from the
  old key to the new one, gym by gym in short transactions under the backup lock,
  after checking that each value opens with one of the two keys. It refuses while
  a restore is unfinished. Before reading secrets, maintenance revokes database
  CONNECT from `app` and `PUBLIC`, refuses if `app` can still connect (a grant from
  another role or through role membership), waits up to 30 seconds for existing app
  sessions to close, and refuses with their remaining count if any persist. It never
  terminates a session or gains signaling privileges. Under the backup lock, it
  verifies that every value opens as `v2` with the new key and checks again for
  app sessions. The rotation helper retains the fence on every return; the host
  restores `app` CONNECT (`maintenance.mjs restore-connect`) after switching
  `.env`, after a definite preflight refusal (exit 3) when every attempt changed
  nothing, or after a refusal whose check found no value under the new key (exit
  4), which proves no attempt committed a page; `PUBLIC` stays revoked.
  The marker durably records that pages may commit before each attempt, once the
  database accepts connections. A partial failure (exit 2, also a refusal that found
  values already under the new key), any other uncertain failure, or an exit-3
  refusal following either keeps the app stopped and CONNECT revoked. A failed final check leaves the host's key unchanged;
  run `rotate-key.sh` again to finish with the same two
  keys. Pending
  backup credentials awaiting confirmation are re-encrypted by rotation and
  restore too; ones that open with neither key are left as they are, and
  confirming them asks staff to generate a new backup key. A run that stops partway
  finishes on the next run (`deploy/README.md`, "Rotating the encryption key").
  The new key protects what is stored from then on; credentials a copy of the old
  database holds must be replaced at their provider.
* **Payment details.** Members enter card and bank account details only on
  Stripe-hosted pages. PlainGym stores Stripe's customer and payment method
  IDs (`cus_…`, `pm_…`).
  For cards it stores the brand, last four digits and expiry. For bank accounts
  it stores the method type, bank name when available, last four digits and the
  Stripe mandate ID when supplied. Full card numbers, account numbers and
  routing numbers stay with Stripe. Each gym uses its own Stripe account.
  PlainGym registers its webhook endpoint and verifies every event's signature.
* **Backups** are encrypted with [age](https://age-encryption.org) to a public key
  whose private half the owner keeps; the server can write backups but can't read
  them. Each backup also carries `APP_ENCRYPTION_KEY`, encrypted the same way, so a
  restore on a new server can decrypt the stored secrets. A snapshot's checksums and
  its authenticated reference list detect corruption, truncation and a mix-up between
  snapshots. They don't protect against someone who can write to the backup bucket:
  the key that authenticates the list is stored in the snapshot itself, so a person
  with write access can build a snapshot that passes every check a restore makes,
  and restoring it installs their database and accounts. Treat the bucket's write credentials as being
  as sensitive as the server.
* **Erasure.** Staff with `members.anonymize` can erase a member's personal data
  on request: contact details, birth date, emergency contacts, medical notes, staff
  notes, photo, signed waivers and signature images, lead contacts and lost reasons,
  logins and links, the reasons on class credit adjustments and private lesson
  credit removals, the commitment override reason on their memberships, the notes, certificate number and credential
  override reason on their promotions, the credential override reason on their visits, their credential records
  with the proof files, including those made on their staff profile before it was linked to them, and the
  language saved on the member and on their lead (language changes are audited without the language itself,
  though rows an earlier release wrote keep the tag). The lead row
  and the credit ledger rows remain for aggregate counts and the books. Invoices and
  attendance keep their IDs for the books. Audit rows can't be changed: the audit of a
  credential override at check-in or promotion says only that there was a reason, but rows
  an earlier release wrote keep the reason itself, and so does the audit of a coach
  requirement's override, which names no member. When other members remain, erasure clears
  the household's contact name and phone (with the phone's text consent) when they match
  the member's, the name ignoring case and extra spaces. A phone that a remaining member
  has too goes only when the contact name is the erased member's. The household's address stays,
  since the others share it, and the erase form asks staff to review the household. When
  none remain, it clears all of them. Erasure also clears the household's billing
  email when it matches the member's address, ignoring case and surrounding spaces, even when other
  members remain. It stays only while a remaining member has that address too, the household's contact name
  is not the erased member's (the phone's rule: joining online gives every member the contact's address) and
  the erased member doesn't hold the household's payer login or another payer uses the address too (they sign in with
  it, or their linked member has it). A payer login linked to the member is theirs; when none of the household's is linked
  to a member, one is theirs only when they are the one adult at the address and it alone has their name, since the
  contact who joined online may be a parent who is no member. The erasure compares the names and sign-in addresses of
  that household's payer logins and shows them to nobody. It decides before it deletes the login, and the erase form asks staff to check the billing email afterwards.
  Household mail stops until staff enter a new billing address. A remaining member's own record always keeps the address.
  Mail to an address is held back while a member of the household there opted out, of all email or of announcements only, or
  can't be reached. When that member is erased or deleted, the household's remaining members at the same address take over
  either opt-out and the undeliverable mark in the same transaction, each audited as `member.email_suppression_kept`. Another household never changes.
  Staff with `members.manage` can clear an announcement opt-out at the person's request, for the member and their household's
  members at the address, each audited as `member.announcement_opt_out_cleared`. A member's profile says when another
  household's opt-out holds the same address back, without naming the household or the person.
  When other members remain and the household has a Stripe Customer, the same
  transaction queues `members.erasure.clear_billing_email` once when the erased member's address, or the
  household's contact name or phone, goes. An address staff had already replaced as the billing email goes from
  the Stripe customer whoever else has it, and from the saved methods unless it isn't the erased person's own and another
  member of the household who isn't erased has it (joining online gives every member the contact's address), so a
  remaining payer's bank account keeps the notice email it needs. It is the erased person's own when they hold the
  household's payer login and no other payer uses it, or when the contact name is theirs and nothing says the address may
  be another's: no member who stays has that name too, the erased member's birth date doesn't make them a minor (an
  unknown one counts as an adult's), and no payer login that isn't linked to them signs in with it or is linked to a
  member who stays and has it. The job's payload says whether the address wasn't the billing email at the erasure
  (replaced, or removed) and whether it was the erased person's own, and who still has it, compared trimmed and
  lowercased, is judged when the job runs. With no such member, for the erased person's own address and for one that was
  the billing email, it goes from everywhere, whatever staff enter before the job runs; so does the address of a job
  queued without saying it was replaced, while one queued without saying whose it was keeps it for a member who has it.
  One that stays the billing email is not cleared. A limit: an address kept on saved methods for a remaining member is not
  cleared later, when no member of the household has it any more (that member's email changed, or they were deleted or
  moved). It stays at Stripe until the whole household is erased, or a member is given the address again and then erased.
  The contact name and phone go from the
  customer (not from its cards, whose name is the holder's) when the erasure cleared them from the household. Its retry payload holds the household,
  customer, erasure audit and every unrevoked card ID, and versioned HMACs of the
  normalized address, name and phone under a separate key derived from `AUTH_SECRET`, never the
  plaintext or secret; the digests are personal data
  retained only under the job queue's retention policy. The payload also carries a
  short ID of that derived key, which reveals neither the secret nor an address. A
  run whose customer is no longer linked to this household alone is skipped first, whatever
  the key (the recheck below). Otherwise, a
  run whose key ID differs from the current secret's (`AUTH_SECRET` changed since the
  erasure) calls nothing and records nothing: it logs
  `members.erasure.billing_email_key_changed` with identifiers only and fails, so the
  job retries, and the sweep below resets it until it is abandoned, unless the earlier
  secret is restored first. A digest under the wrong key matches nothing, so such a
  run can't certify a clear. A payload queued without a key ID runs under the current
  secret. The household audit records
  `billingEmailCleared: true`, without the address or digest. Before calling out,
  the job rechecks that only this household links the customer. A replacement local
  email does not prevent clearing the erased address at Stripe. The adapter checks customer gym and household metadata and
  card ownership, then clears only a matching customer email, name and phone and matching specified card emails,
  preserving replacements, the card's name, other billing details and the
  attached card. A bank account Stripe won't leave without an email (a pre-authorized
  debit account, or a US bank account if Stripe refuses a blank email there) gets the
  fixed placeholder `erased-member@example.com` instead, and a bank account already
  holding it counts as cleared; a card holding it doesn't. Such an account has no
  notice address for the household's debits, so the job then revokes its local row in
  one transaction that locks the household first (no longer the default), audits
  `billing.card.revoked` with reason `notice_email_erased` and queues its detach.
  Once revocation commits, new charge attempts skip the account. An attempt
  reserved earlier can still create a Stripe PaymentIntent. If the runner sees
  the revocation at its final eligibility check, it cancels the unconfirmed
  intent. An intent that passed that check before revocation can still confirm
  once afterwards. If it was the default, charges skip
  while the household lacks an active default. A member can set up a new method,
  staff can select an active method on file, or a finishing card import can promote
  one even if it adds no new methods. Only bank accounts holding the placeholder are retired: a card holding the same
  address is not. It never revokes a method whose own email didn't match, one of
  another household, or one already revoked. A method write that fails doesn't stop
  the others: accounts already cleared are still retired, and the job fails and
  retries the rest. The household's outcome audit commits in the same transaction as
  the retirements, so recovery keeps retrying until both have committed. While a
  crashed job awaits retry before local revocation, the account remains eligible
  for selection.
  Stripe reads and writes cannot be atomic with concurrent external edits.
  A matched provider clear is audited with identifiers only, and so is a run that
  finds a bank account already holding the placeholder (a recovery after an earlier
  run rolled back), or that finds nothing left to clear after this erasure already
  retired a bank account (the revocation audit names the erasure, so a successful
  bank-account clear followed by its detach is still recorded once); a no-match run
  has a distinct audit and doesn't resolve its marker, though its completed job is
  not run again. Each outcome is recorded once per erasure: a run of an erasure whose
  clear or skip is already recorded writes nothing and calls nothing, and overlapping
  attempts serialize on an advisory lock on the erasure ID before writing a skip or a
  provider result, so a skip is written only while the erasure has no outcome, even
  after the household row is gone. Skipped reassigned customers and jobs removed by retention resolve their
  markers without claiming a clear. The daily
  `members.erasure.redact_earlier` sweep resets exhausted clear jobs through the
  queue's recovery API after 1, 2, 4 and 8 days from each final failure, with at most
  four durable reset audits per marker. Exhausted jobs at the cap are audited as
  abandoned, logged as an error with identifiers only, and tried again a week after each
  final failure (`members.erasure.billing_email_retried`) until settled; completed clears are
  excluded. A clear whose job retention removed can't be tried again, since only the job
  held its digests. The same sweep resets exhausted customer
  redactions it queued (`redact-earlier:<erasure>`) after 1, 2, 4 and 8 days, at
  most four times per marker, then audits and logs them as abandoned with
  identifiers only, never the customer ID in the log; a marker whose customer was
  redacted after it is never reset. While another redaction job for the customer
  is pending or running, the sweep neither resets nor abandons the marker. While
  another one the sweep queued has failed with resets left, it doesn't abandon the
  marker. For a marker out of resets held back either way, it
  logs `members.erasure.customer_redaction_abandon_deferred` at info (identifiers
  only) instead of the abandon audit and error, and a later run decides again.
  Health's **Erased customers in Stripe** tile is in error, naming the customers and what
  to do in Stripe, while a redaction given up (abandoned, or its job gone from the queue)
  has left a customer unredacted that no household links. A week after each is given up,
  the sweep audits `members.erasure.customer_redaction_retried` and queues the erasure
  again, so fixing the Stripe connection or deleting the customer in Stripe clears the tile.
  The tile also names each household's customer whose clear was given up, with the household to check.
  While Stripe is disconnected these jobs wait for a key instead of giving up, so the tile needs attention and names
  every customer still owed a redaction or clear; connecting the same account again finishes them.
  Without a working connection nothing can check Stripe, so owners and admins can confirm on the tile that
  they deleted an erased household's customer, or removed the old details from one a household still uses
  (`POST /api/health/erased-customers/confirm`). That records the redaction or clear as done, stops its
  retries (a job still waiting for a key ends without calling Stripe) and audits `members.erasure.customer_confirmed` with the user and the customer ID. The route answers 404 for
  any customer the gym's tile doesn't list, another gym's included.
  This state lives in gym-scoped tables with forced row-level security, not in
  audit rows (the audits stay as history): `erasure_customer_redactions` keeps
  each erased Stripe customer ID until a redaction of it succeeds, and the daily
  sweep drops the ID once no redaction job for it, and no card detach of the
  household's revoked methods, is pending or running. A detach that failed for good
  also keeps the ID, for up to 90 days from that failure, while staff can still retry
  removing the card; the ID goes at the next daily sweep once the card is removed. No
  detach keeps it once the household's customer link moved on (an unlink or a later
  erasure);
  `erasure_redaction_jobs` and `erasure_billing_email_clears` keep the queued
  jobs, their outcomes, resets and abandonments (members README). A clear's row also
  keeps the Stripe customer ID it was queued for, which the sweep drops with the erased
  customer's.
  Erasure and deletion unlink staff profiles and advance their revisions, so stale
  staff forms cannot restore the member link. They also queue
  `members.erasure.remove_logins` in their own transaction, with IDs only. That
  retrying job revokes the member's pending portal invitations; with the household's
  last member it also removes every household invitation and onboarding claim hold
  that existed at the erasure. If every attempt fails, those rows expire. Until it
  runs, an invitation for a deleted or erased
  member, or a deleted household, is refused; a payer invitation for a household
  whose last member was erased is also refused: every payer target requires a
  non-anonymized member, regardless of whether invitation revocation succeeded.

  An erasure removes every login that names the member, a payer login too. A deletion (a member added by mistake) keeps a
  payer login for the members who remain and only stops it naming anyone, audited as `household_user.member_changed`.

  **A limit: an erasure can leave the erased person's own login.** A payer login that names no member, as joining online
  creates it, stays while the household has other members, with its access, email and name. It may be the erased person's,
  or another adult's whom removing it would lock out, and names and addresses can't settle which, so the app removes
  nothing on its own. The erased member's profile tells staff with `portal_access.manage` when the household has such a
  login made before the erasure, and points them to Portal access. A login made after the erasure, from a payer
  invitation still unclaimed when it happened for instance, is not pointed out.

  **Revoking that login removes its sign-in identity too.** Revoking a payer login that names no member, in a household
  with an erased member, ends its access to the household and, in the same transaction, queues
  `members.erasure.remove_logins` for its identity (key `remove-revoked-logins:<login ID>`), which the job removes or
  keeps by the rules below. That holds whenever the login was made, so if it was another adult's, a new invitation makes
  them set up sign-in again. Revoking a login that names a member, or one in a household with no erased member, removes
  its access only and leaves the identity. The member's own record is what shows the erasure: once staff delete an erased
  member's record too, and no other member of the household is erased, such a revoke leaves the identity as well.

  The same job then removes each sign-in identity (`auth_user`) the erasure unlinked,
  whose invitation it revoked, or that such a revoke named, if nothing uses it any more: its sessions,
  accounts (password, Google), unused login links and email-change links go, then its
  row. Where history still references the row (an audit event, say), the row stays
  with its ID only, its email and name overwritten by the placeholders
  `<id>@erased-login.invalid` and `Erased login`. Either way the address is free to
  sign up again, as a new login. A password, Google or login-link sign-in under way
  at that moment is refused, and leaves no session or Google account on a row that stays.
  The job runs once more 15 minutes later, for one whose process stopped before it could
  refuse. Such a leftover opens nothing, since the row has no role or household. An email
  change under way is refused with a conflict.

  **A login still in use is kept, with its email, name, accounts and sessions.** It is in
  use while any gym of the install has a staff role, a household link or a staff
  profile for it (staff can give that person a role again), or an unexpired invitation or
  claim hold for it. So a parent with another household, or a
  coach, still signs in after their member record is erased; to remove that login
  too, end those first and then erase or delete its last member. A login kept for an
  invitation or claim hold is checked again a minute after that expires (an invitation
  lasts 7 days), also when staff revoked it earlier, and removed then unless it was
  accepted or the login is in use otherwise. A newer invitation puts the check off until
  that one expires. The job never says which applied,
  in its log or an audit, because a kept login could tell one gym that the person
  belongs to another. The check reads the other gyms one at a time, each in its own gym
  scope, and holds no lock meanwhile. A new link, role, invitation or claim hold leaves a
  mark the removal looks for under a lock on the login, so one made at the same moment
  either keeps the login or is refused with a conflict. A late or repeated run changes
  nothing more. The job belongs to the gym that erased the member. Deleting that gym hands
  its unfinished checks to a job of the install (`auth.erased_logins.remove`, login IDs
  only) in the same transaction, which applies the same rule to the gyms that remain.
  Logins left by erasures made before the job existed aren't swept.

  Erasing a household's last member also
  revokes its cards, clears each card's billing name, email, phone and address at
  Stripe before detaching it, and clears the Stripe Customer's name, email, phone,
  address, shipping details, description, individual and business names and invoice
  custom fields, and deletes its tax IDs. A card whose Stripe Customer was deleted
  outside the app counts as detached, and its billing details stay at Stripe, where
  the app can no longer reach them; the gym can ask Stripe to delete them. It also lists every attached payment method
  of every type and clears its billing name, email, phone and address, including methods
  with no active local row, while leaving them attached. Where Stripe refuses a blank
  billing name or email (a pre-authorized debit account), both the detach and this
  clearing write the fixed placeholders instead (name `Erased member`, email
  `erased-member@example.com`, phone and address blank), and a method holding only
  them counts as cleared; no member data goes in the write. Methods tagged for another
  gym are skipped with an identifier-only warning. Tax-ID and payment-method cleanup
  are both attempted, and a method error does not block later methods; the first error
  is rethrown for retry after cleanup. The household's open and past-due invoices
  are held for review, and the Checkout session a held invoice still stores is
  expired at Stripe by a retrying job after commit, unless by then the invoice
  stores another session or can't be paid. An invoice whose bank debit was still
  processing is held if that debit later fails. Every retry job of an erasure (each revoked card's detach, each held
  invoice's stored Checkout, the release of the erased photo and signature images,
  and the customer redaction) commits in the same transaction as the erasure, so a
  crash or a later failure cannot lose a retry between clearing the local data and
  queuing it; an erasure never runs without the job queue. Provider and storage
  calls run after commit, and waitlist promotion for the freed places runs last.
  Customers erased before this was complete
  are redacted once from the erasure audits
  (`apps/server/src/areas/members/README.md`).
* **Deleting a member.** Staff with `members.delete` (owners and admins) can delete
  a member added by mistake, with their attendance, bookings, ranks, signed waivers
  and signature images, lead, logins and links, and their household with its last
  member. A member with billing records (a pack purchase or credit ledger entry, an
  invoiced or discounted membership, or, as the household's last member, any
  household invoice, card, record of an unsaved bank method or Stripe customer)
  can't be deleted: the gym cancels or
  erases them instead, so the books never lose a record. The checks run under row
  locks on the member, household and memberships, so a charge or sale at the same
  moment either refuses the delete or fails with a conflict (409). A booking
  that waits on deletion also receives 409; missing and foreign-gym members stay
  404. The audit event carries IDs only. A sign-in identity nothing uses any more is
  removed by the same job, under the same rules, as for an erasure
  (`apps/server/src/areas/members/README.md`).
* **SMS.** The gym's `sms_config_encrypted` is bound to the gym and the `sms_config`
  secret class under `APP_ENCRYPTION_KEY`; restore and key rotation re-encrypt it.
  Only `integrations.manage` can read its safe projection, save or remove it under
  **Settings → Integrations**. Auth tokens and API key secrets are write-only:
  they never appear in responses, errors, audits or logs. Saving checks the
  account without sending, then sends one test only to the owner's typed,
  normalized number through the raw adapter, outside transactions; failed checks
  or tests leave the stored config unchanged. A revision check guards both the
  initial check and the final encrypted write. Audits record only account SID,
  auth kind, sender and resulting gym revision (`integrations.sms_saved` / `integrations.sms_removed`),
  or the test outcome (`integrations.sms_tested`). Demo saves are refused before
  any provider call. Multi-gym installs accept only Twilio's URL; single-gym
  installs may use an HTTPS Twilio-compatible provider URL.
  Settings and delivery share a config reader that ignores newer nested keys
  after rollback; new writes remain strict. The `settings.sms_test_failed` event
  records the failed step, error name, acceptance or suppression status, and
  the provider's HTTP status and numeric error code when available. Provider
  response text and test phone numbers stay out of the log. Unexpected errors return 500.
  Phone numbers and consent are gym-scoped personal data. Consent belongs to the
  normalized number and is checked against the current phone immediately before
  delivery. Household billing phones have separate notices consent. Member erasure
  and edits to a different or invalid normalized number clear consent in the same
  transaction. Reformatting the same number preserves consent; member, household,
  portal and people-import edits share this rule. Staff may grant notices
  after asking for verbal consent and withdraw either choice; only members or
  payers managing their children's profiles may grant announcements consent in
  the portal, or on joining. A payer cannot give consent for another adult.
  Portal phone and consent reads go through `forHousehold`: another household
  sees neither, and an adult non-payer sees only their own. Billing-phone consent
  in the portal is payer-only. Member consent uses `sms_consent.manage` for both
  portal roles with the same own-member/managed-child limits; household edits stay
  on payer-only `household.manage`. Consent writes require revisions, reject
  opting in an unparseable phone, and audit kind, before, after and source without a phone.
  Repeating a consent choice checks the revision and leaves the revision and audit
  history unchanged when the normalized number still matches. If a withdrawal
  finds consent stored against a stale number, it refreshes the normalized number
  and audits every consent it clears. A withdrawal with no stored consent leaves
  the record unchanged. Portal consent changes preserve unsaved household contact edits.
  The gym's list of numbers that replied STOP (`sms_opted_out_numbers`) is gym-scoped
  personal data, cleared when consent is recorded for the number and when no current
  member or household holds the number (after a phone change, hard delete, erasure, or
  a refusal that found no holder, and by a daily sweep of every listed number no
  current member or household holds, which audits only the count); reads return
  only its date, and only for records that store no consent.
  Staff can text `pay_invoice` and `update_card` links only to the consenting
  billing phone, or otherwise a consenting member at the billing email, as selected
  by `householdNoticePhones`. Both phone types must still normalize to their stored
  E.164 value for the gym's country. Other members remain visible but disabled with a
  payer-only reason in the invoice delivery list. The server refuses an ineligible
  recipient with `sms_payer_only` before minting and rechecks payer selection before
  delivery. Onboarding and waiver links can still go to any consenting member of
  the link's household with a valid phone.
  Member erasure
  clears normalized numbers and both consents, and clears the household's when its
  last member is erased. Provider error 21610 withdraws all consents at that number
  in the gym, with identifier-only audits. `sms_deliveries` holds no readable phone
  or body. Phone digests use `createKeyedCommandDigest` under `AUTH_SECRET`.
  Erasure clears the keyed phone digests from the member's announcement records and
  from every class cancellation and restore record for a phone they shared: those keyed
  by them, and those listing them among the members it covered or who had consented for
  the phone. Such a record then prevents a second text by member and household IDs and
  consent dates alone. One written before records listed the consent holders loses its
  digest only when the member it is keyed by is erased. New card campaign deliveries
  use recipient IDs, and erasure replaces older digest-keyed reservations in
  that household with identifier-only keys that still prevent replay. Delivery state is
  retained permanently; daily usage is install-local. Neither is exported. Demo
  texts are captured only in the scoped outbox, whose body is excluded from exports.
  SMS preparation has a 15-second deadline, including waits for the usage-row lock.
  Timed-out checks cannot call the provider, and their definite non-send remains
  retryable instead of aging into an uncertain delivery.
  SMS adapter errors and suppression logs never include phone numbers, bodies,
  provider replies or credentials (`apps/server/src/infra/sms/README.md`).
  The go-live SMS switch requires `go_live.manage` and a readable provider before
  enabling; disabling requires no provider. Cap edits require `integrations.manage`,
  use the gym revision and audit only the old and new cap (1–100,000, default 1,000).
  Caps remain editable in sandboxes and on operator-managed installs because
  they change no credentials.
  Health exposes only configuration status, switch, cap, local-day counts and last
  test metadata, never recipients. Outbox list/detail/preview require `settings.manage`
  in the requesting demo gym; texts have no HTML preview. Restore turns the
  SMS switch off with billing and member emails and records all three in `restore.completed`.
* **Delivery records.** `email_deliveries`, the record that keeps each email from
  being sent twice, holds no plain hash of a member's address once the member is
  erased, so nobody holding the database or a backup, without the install's
  `AUTH_SECRET`, can test a guessed address against it. A member notice (receipts, dunning) is keyed by IDs only. An emailed
  portal invitation's request digest is an HMAC under a key derived from
  `AUTH_SECRET`. Announcements and class cancellation and restore notices keep a plain digest of the
  address they went to, so an address gets each message once, and an erasure
  clears the erased member's in its own transaction. Only staff recipients' keys
  carry a hash of their address. An hourly job per gym deletes login-link rows once
  their five-minute link has expired (`apps/server/src/infra/email/README.md`).
* **Announcement texts.** `announcements.send` restricts text sends and tests to
  owners and admins. Announcement consent is independent of notices consent and
  email unsubscribe preferences. Each normalized phone receives one announcement;
  a durable reservation prevents replay after an accepted or uncertain outcome.
  Gym-scoped recipient groups store IDs and keyed phone digests, with forced RLS
  and composite references. Erasure removes the member from shared groups and
  clears the transport digest. The snapshot keeps its digest while another
  snapshotted member remains. Quiet hours use the gym timezone
  and are checked again immediately before provider delivery.
* **Medical notes** are readable only by owners, admins and coaches, and are never
  returned to signed links or the portal's household view.
* **Staff notes** on a member are readable by every staff role (`members.read`) and
  changed with `members.manage`, except that a coach or front desk user can neither
  read nor change the notes on their own member: one their portal login or their
  staff profile is linked to. A payer login names no member until an owner or admin
  says whose it is (on the invitation, or on the login with
  `PUT /api/households/{householdId}/users/{householdUserId}/member`, which needs
  `portal_access.manage` and `staff.manage`; front desk can't name one). Until then it
  doesn't say which member of the household is its user, so the notes on every member of
  that household are refused, until the login or the user's staff profile is linked to
  their member there. A recorded child (under 18 on the gym's date) is the exception,
  which keeps their notes open to a parent who coaches, unless the child may be the user:
  their email is the login's address, or they are the household's only member. A staff
  user with neither a portal login nor a linked staff profile can't be recognised, so
  nothing is hidden from them; revoking a login that hides the notes says so first, and so does
  clearing or changing the member or account of a staff profile that does. Linking a staff
  profile to a member of a household where the account's login names nobody opens the notes on
  the others who may be its user, so the form then says that the member must be the account's
  own person.
  Owners and admins can open all notes. So that front desk can't open the notes about
  themselves another way, they can't remove their own portal login (an owner, admin or
  colleague can), nor make a change that would open them while the login names nobody:
  a child's birth date on a member who may be them, another email on that child, or a
  second member in that child's household. For the same reason a coach or front desk
  user can't move their own sign-in email away from that child's under **Your account**,
  also while the child is the household's only member: a second one added later would open
  the notes. An address change and a change of the household made at the same moment take
  turns, so the later one is checked against the earlier. When the only member is a recorded
  child without the login's address, a colleague who adds a second member still opens the
  notes to that user, and nothing says so. Linking the staff profile to their member settles
  who they are and lifts these refusals, so do it for staff under 18. Like medical
  notes they never reach the portal, signed links, the kiosk, the gym's display pages or a
  public page; the gym's data export, for owners and admins, includes them.
* **Audit.** State-changing actions write an `audit_events` row (the app role can
  insert and read audits, never change or delete them), with secrets and
  sensitive fields left out. The one exception is a round timer's run actions
  ([Display link](#display-link)).
* **Logs.** The app logs one JSON line per event with IDs, never error messages,
  request bodies or credentials. A `billing.webhooks.handler_failed` line can
  include an allowlisted handler failure message in its `reason` field under
  the rules in `apps/server/src/areas/billing/webhooks/inbox.md`.
  Caddy's access log is off unless the owner turns it on. Its error and warning
  lines, written either way, can carry the request, without its query string,
  setup token header, or a link token (a private lesson cancel link's included),
  demo creation ticket, timer key or leaderboard photo reference in the path
  (`deploy/README.md`, "Access log").

## The server

The app container runs as `node` on a read-only root filesystem, with all Linux
capabilities dropped, `no-new-privileges`, a process limit and no Docker socket.
Only Caddy publishes ports, and PostgreSQL sits on an internal network only the
app can reach. The installer turns on the firewall (SSH, 80 and 443) and
unattended OS security updates. When one of those needs a restart, such as a new kernel, the
nightly update run restarts the server, at most once a night, in the gym's nightly window
(`SERVER_RESTART=off` in `.env` leaves it to the owner; `deploy/README.md`, "Overnight
restarts"). The app has no part in it beyond saying whether a restore runs. Release images pin every system package and are
scanned for known vulnerabilities each week, as are the PostgreSQL and Caddy images
`compose.yaml` pins and the `cloudflared` image the tunnel service of `compose.nas.yaml`
pins (`deploy/README.md`). Updates move the PostgreSQL and Caddy images, and a
one-file Compose install's `cloudflared` image too (`docs/update-reference.md`,
"PostgreSQL and Caddy images").

On a NAS, the Synology install script makes the project's `compose.yaml`, which can hold
the Cloudflare tunnel's token, and `.env` readable by their owner (root) only before it
writes their content, and does the same to an older install's files when it runs again.
Its report, `plaingym-setup.txt`, stays readable by whoever can read the shared folder, so
that the owner can open it: it holds the setup link until setup is complete, and a run
after that writes it without the link. The init keeps the bootstrap secrets out of both,
in a volume of their own. When that volume is lost beside an install that already had its
secrets, the init refuses to start rather than make new ones, which couldn't open the
database or its encrypted settings (`deploy/README.md`, "Secret files").

Automatic patch updates run on the host, as root, from a systemd timer, never in
the app: the app only answers whether they are on and records their results,
through `gym-app auto-update` in its own container. On the one-file Compose install
the same `update.sh` runs in the updater sidecar instead (`deploy/README.md`, "The
updater sidecar"), the only container that holds the Docker socket and the project
folder: it publishes no port, listens on nothing, shares no network with the app and
gets none of the bootstrap secrets, and it passes the app nothing but the results it
records and whether others can write in the folder. The scripts it runs and the signing
keys it trusts are its image's own, never files of the project folder, so each release
brings them with its updater image, whose digest the release's signed manifest names. The
folder's `compose.yaml` and `.env` still decide what runs on the server, as root, so only
administrators may write to the folder, and both files are as sensitive as the root
password, as is any other Compose file it loads (the install's own `compose.override.yaml`,
say, or one that updates keep there). While the mode of the folder or of one of these files
in it lets the group or others write, the updater warns in its log and the Health page shows
a warning; updates go on, because a held one would leave the gym without its fixes. The updater reads the version an owner asked
for with Update now from the app as untrusted, and installs it only when it is a newer
signed release of the install's channel whose rollback floor covers the running version. A
request lapses after 24 hours: the app no longer names it to the updater. After recording a rolled-back or failed
attempt, or a release refused for its manifest (`signature_invalid` or `manifest_invalid`, once per
version), the app emails the owners once through the gym's SMTP settings; it still holds no Docker socket. The updater installs only an
image named by a release manifest signed with the project's Ed25519 key
(`release-signing.pem` in the install directory, or in the updater sidecar's image), pulls it by digest and checks
the digest and version it got, and refuses a patch whose migrations differ from
the running image's. The same signed manifest names the PostgreSQL, Caddy and tunnel
images the update moves to, pulled by digest and limited to PostgreSQL 18, Caddy 2
and `cloudflare/cloudflared` (`docs/update-reference.md`, "PostgreSQL and Caddy images"). It reads only tag names from GitHub's list of releases; the
signed manifest decides what is installed (`deploy/README.md`, "Automatic patch
updates" and "Releases"). The release key never reaches CI: a stable release's
Release run leaves a draft with the unsigned manifest, and the maintainer checks the
draft against its tag, signs the manifest and publishes it on their own machine
(`pnpm release:sign`, `deploy/README.md`, "Signing a release"). Nightly prereleases of `next` are signed with a separate
prerelease key that only the prerelease job of the run on `main` can use. That job runs
`main`'s publishing scripts, the code the maintainer promoted, and takes from the `next`
commit it publishes only the deploy files, the migrations and the commit list, so a
change to those scripts reaches nightlies once it is promoted to `main`. The images and
the rollback floor it signs come from the build, which runs that commit's code;
`publish.sh` accepts as the floor only a version no later than the nightly's. An install that trusts
`release-signing.pem` refuses them, and the manifest check accepts a nightly
version only with the signed `channel=prerelease` (`deploy/README.md`, "Prereleases").

## Operator API

A multi-gym install's operator runs its gyms through the operator API under
`/api/operator/` ([operator-api.md](operator-api.md)), apart from every gym's own API:

* **Off unless configured.** It exists only with `TENANCY=multi` and
  `OPERATOR_API_TOKEN` set. Otherwise no operator path exists: each answers 404, as
  an unknown path. A configured token shorter than 32 characters, or with spaces or
  characters outside visible ASCII, stops the app at start.
* **One install secret.** Every operator request, its OpenAPI document included,
  sends the token as `Authorization: Bearer <token>`. The server compares SHA-256
  digests of the sent and configured tokens in constant time (`timingSafeEqual`).
  A missing or wrong token answers 401 before any route runs, so it changes nothing.
  The token never reaches a log line, an audit row, an error or the rate-limit
  counters, and operator responses are `Cache-Control: no-store`.
* **Failed attempts are limited per client address** (the same proxy-aware address
  as every other limit, [Requests](#requests)): 10 failures in a fixed one-minute
  window, after which every request from that address answers 429 until the window
  ends, a correct token included. The failures are counted in the database's shared
  rate-limit counters, so every app process sharing the database sees the same count.
  The operator API sits outside the install's flood limit, which runs per gym.
* **No gym from the hostname.** The operator API answers at any hostname the install
  serves, before tenant resolution, and names its gym in the path. Restrict where it
  is reachable at the proxy if only some networks should reach it.
* **Its own document.** `/api/operator/openapi.json` lists only operator routes, and
  the gym API's `/api/openapi.json` lists none of them. Operator contracts declare no
  gym permission, so they can't be mounted as gym routes.
* **Audited as the operator.** An operator action writes its gym's audit row with the
  `operator` actor, which names no user and no device.
* **Hostnames are proved before they resolve.** An added hostname is unverified and
  names no gym. Verify stores a new random token (32 bytes), commits, then fetches
  `https://<hostname>/.well-known/plaingym-hostname` outside every transaction, with
  no redirect followed, a 10-second limit and at most 1 KB read; the hostname is
  verified, in a new transaction, only if the body is exactly the token still stored
  for it, so a verify that raced a remove or a newer verify verifies nothing. A
  failed check clears its own token, never a newer verify's, and one that was raced
  answers that the hostname changed rather than a failure reason. The
  install serves the token, before tenant resolution, only for the unverified
  hostname the request's `Host` names, as `no-store` plain text; every other
  hostname gets a 404 there, so the path reveals no gym. A gym changes only its own
  hostnames (its own context), and one held by another gym is a 409. The default
  hostname and a gym's last verified one can't be removed. The fetched body never
  appears in an answer or a log. The operator chooses the hostname the install
  fetches; creating a gym, add and verify refuse an IP address and a name with no
  dot (verify answers one already verified unchanged and fetches nothing), though a
  domain name can still point at any address, the install's own network included.
  The fetch carries no credentials and returns only a failure reason.
* **Repeating a create never hands a gym back.** The transaction that makes a gym's
  first owner records it in the audit log, which the app can't change. A repeat of
  the create reads that record under a lock on the gym's row and grants no role
  after it. Until the create is marked finished, which follows a sent link, a repeat
  sends the sign-in link again, and only while that person has a role in the gym.

## Demo mode

`DEMO_MODE=true` (multi-gym only) provides a shared read-only showcase and private
copies from a ready pool. The showcase refuses writes before sessions and route
handlers, including public intake, kiosk, bookings and signed-link actions; it is
excluded from gym jobs and payment webhooks. One-click role sign-in and sign-out
still work; magic-link requests are refused to keep its outbox read-only.
Copy handoffs are gym-bound, single-use, expire after ten minutes and accept only
allowlisted local pages. The ticket a waiting visitor polls with
(`/api/demo/creations/<ticket>`) leads to the handoff. While it waits it lapses
when nobody polls it for five minutes, freeing its place, so a script can't hold
the queue without polling; it never waits more than an hour, and once served it
answers for at most ten minutes past that hour. Caddy cuts it from
the path in its logs. Creating a copy is limited to three an hour per IPv4
address or IPv6 /56, so a home connection's many /64s count once. Private copies expire after two idle
hours by default and at most 24 hours after allocation; discovery polls do not
extend that deadline.
A sandbox's one-click logins (`owner|coach|student.<gym-id>@example.invalid`) are
its own: wherever a visitor names a login's address (a staff invitation, a household
login, `/join`), an address in another sandbox's seeded form is refused as an invalid
address. Deleting a sandbox deletes its gym rows all or nothing, then each seeded
login in its own savepoint; a login another gym still references (a staff role,
household login or portal invitation) stays, is named in the deletion's
`demo.sandbox_deleted` log line, and never blocks the deletion.
The showcase stays available until its replacement is ready. It sends no email (an in-app outbox instead), disables
visitor uploads apart from bounded waiver signatures, refuses live Stripe keys,
and turns password sign-in off.
