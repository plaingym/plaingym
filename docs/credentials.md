<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Credentials

A credential is something a gym keeps on record about a person: a governing body membership, a coaching
license, a first aid certificate, a background check. The gym defines its own credential types, and staff
record each person's credentials on their profile, with a number, dates, the provider and a reference. A type
can also let members and staff send in their own for staff to check.

Nothing shows until a gym adds its first type: no member tab, no staff profile section. Nothing about a
credential is specific to a sport or a style of training.

## Types

An owner or admin adds types in **Settings → Credentials**. A type has:

| Field | Meaning |
| :--- | :--- |
| Name | Unique among the gym's types that aren't archived. |
| Who holds it | Members, staff, or both. A staff type shows on staff profiles; a member type on member profiles. |
| Has a number | Whether a record carries a number, such as a membership or license number. |
| Expires | Whether a record has an expiry date. An expiring type needs one on every record. |
| Usually valid for | Optional, 1 to 600 months. Suggests an expiry date when staff add a record. |
| Restricted | Chosen once, when the type is added, and never changed. See below. |

A type with no records can be deleted. A type with records is archived instead: its records stay and keep
their history, it takes no new records, and it can be restored.

## Records

Staff add a record on a member's **Credentials** tab, or on a staff profile (**Staff**, then edit the
profile). A record has a number (when the type has one), an issue date, an expiry date (when the type
expires), the provider and a reference. Staff who add a record have checked it: it is current, and the
record shows who checked it and when.

Front desk staff can't check a credential of their own or their household's: adding or renewing a record, approving
a submission, editing a current one, and attaching or removing the proof file of a current one, need an owner or
admin when the record is one they hold or sent in, or belongs to anyone in their household: a household they have a
portal login for, or the household of the member their staff profile is linked to, with or without a login.
That includes a child's record they never sent in, and a payer's portal login that names no member (one who signed up
online, say). Theirs are also the records on their staff profile and on the member it is linked to. Adding one of a
type they sent in for the same person while it waits for review needs an owner or admin too. Front desk staff still
check other households, edit, revoke or reject a submission that is waiting, and members still send in their own proof
through the portal. Front desk staff can't remove their own portal login either (an owner, admin or colleague can), so
they can't take themselves out of the household to check its credentials.

**Renew** adds a new record for the same type; the earlier one stays unchanged in the history. A submission
waiting for review is approved or rejected, never renewed: while one waits, **Renew** names the current record
before it, or the tab offers **Add** when there is none. **Edit** corrects a record's details. **Revoke** keeps a record in the history and stops it counting. A revoked
record doesn't change again. Revoking a submission still waiting for review deletes its proof file, as
rejecting it would.

When a type stops expiring, a record that kept its expiry date shows the date on **Edit** with a note, so staff
can clear it.

A coach or other staff member whose staff profile is linked to a member profile keeps their records on that
member, so the same records count for both. A staff profile with no linked member keeps its own. A linked
profile also reads any record kept on another profile linked to the same member (one added before it was
linked), so every profile on one member shows the same records.

Editing a staff profile to unlink it from its member, or to link it to another member, can take records with it. A
record that moves goes to the staff profile with its proof file, and the audit log notes each move:

* Records of a type both hold (**Who holds it** is **Members and staff**) are listed on the form with their dates and
  status, earlier ones included, and whoever edits checks the ones to move. The others stay on the member. All start
  checked, or none while another staff profile stays linked to that member. If the member's records change before the
  save, nothing is saved and the form shows the list again.
* Records of a type only staff hold (**Staff**) move without asking. While another staff profile stays linked to the
  old member they stay on the member, where that profile reads them.
* Records of a type only members hold stay on the member.

To bring many records over at once, from another system or a governing body's roster export, import a CSV
of credentials ([importing.md](importing.md#credentials-columns)). An import never takes a restricted type, and
rows match members only: a staff profile with no linked member has its records added by hand. A later record an
import brings renews the earlier one, and updating a match that is waiting for review approves it.

## Proof files

A type can take a proof file: a photo or PDF of the card or certificate. An owner or admin turns this on in
the type's editor (**Settings → Credentials**, edit the type, **Proof files**), and chooses what happens to
the file:

* **Keep it until it's replaced.** Staff attach a file when they add, renew or edit a record. The file stays
  until a renewal replaces the record (the earlier record's file is deleted then; the record itself stays in
  the history), until staff remove it, or until the person is erased.
* **Delete it once the record is approved.** The file is only for checking: once a record is approved its
  file is deleted, and the record keeps its number and dates. A record staff add is approved as they add it,
  so it takes no file. Switching a type to this deletes the files its approved records still hold.

Turning proof files off for a type deletes no file by itself: the files its records already hold stay, and staff
can still open them, until one goes the usual way above (staff remove it, a renewal replaces its record, a
submission is rejected or revoked while it waits, its type deletes on approval, or the person is erased). The **Proof files**
panel says so when a type in use is turned off.

A file is a PNG, JPEG, WebP or PDF of at most 10 MB. The server checks the file's contents, not its name, and
refuses a PDF with scripts, forms or attached files. The admin redraws a photo before sending it, which drops
its location and camera details. Staff open a file from the record (**Open proof file**); it is never at a
public address, and only the gym's staff can open it. A restricted type never takes a file. The server takes only a
few large files at once: one sent while it is full gets "The server is busy with other files", and can be sent again a
moment later. A file over 1 MB that arrives too slowly is stopped (a 10 MB file may take about four minutes); try again on a
faster connection, or send a smaller file. For two minutes after that, the same person gets the busy message whenever another
large file is being sent at the gym.

The install setting `CREDENTIAL_PROOF_RETENTION` ([configuration.md](configuration.md)) picks the choice a type
starts from, or makes every type delete its file once a record is approved; Settings then shows that choice
as fixed. An hourly job deletes any file that is no longer kept, and retries a deletion that failed.

## Sent in by holders

A type can let its holders send in their own records for staff to check. An owner or admin turns this on in
the type's editor (**Settings → Credentials**, edit the type, **Sent in by holders**); it is off for every
type until then. A restricted type is never sent in by its holder.

* **Members** send one in from the member portal's **Credentials** page, which lists each household member
  the login can see with their credentials, states and earlier records. An adult member sends in their own;
  the payer sends in their children's. An adult member who isn't the payer sees only their own, and nobody
  sees or sends in for another household.
* **Staff** send in their own from their account page (**My credentials**). It lists every credential the gym
  keeps for them; a restricted one shows its status and dates only, and is never sent in this way.

A submission carries the number (when the type has one), the dates, and a photo or PDF of the card or
certificate when the type takes proof files, which it then requires. A type that takes no file refuses one.
It waits for review and never counts as held until approved: a holder with a current or expiring record
keeps it, and one whose record has expired shows as waiting for review. Each holder
has at most one submission of a type waiting at a time; a member and the staff profiles linked to it count as
one holder, so a submission waiting on either side blocks one from the other. A member whose linked staff profile
already holds a type (an approved record that hasn't expired) sees it as held in the portal: it outranks a record of
their own that is expired or waiting, or that is expiring while the profile's isn't, and it
shows as expiring while every record on the profile is. A current record of their own still shows, with its dates.
**Send** is withheld only while the profile's record is
outside the type's expiring window (or doesn't expire), and the page then says the gym has it on file; a renewal a
reminder links to still opens once that record is expiring. A submission waiting beside the hold still shows as waiting.
The portal learns only those two yes or no answers, never the staff record.

Staff review submissions at **Credentials to review** (`/admin/credentials/review`, oldest first), or on the
holder's **Credentials** tab, where a waiting one shows with its details. While any submission the user may see
waits, the **Members** list shows a **Credentials to review (n)** link for every staff role, and **Settings →
Credentials** links **Review credentials sent in** (also while a type takes submissions); with none waiting
neither shows anything new. Owners, admins and front desk staff approve or reject (a restricted type's records:
owners and admins only). Only an owner or admin approves a submission the reviewer holds or sent in themselves, or
one for anyone in the reviewer's household (as under **Records**), a child say. Approving makes the record current, checked by the reviewer at that moment, and applies
the type's proof file choice. It also deletes the files of the holder's current records of that type it
replaces: those expiring on or before it, or, when it has no expiry, those issued on or before it (none when
either has no issue date). A record expiring later, one issued later, or one with no expiry when the approved
one has one, keeps its file, so approving an older card sent in by mistake never deletes the scan of a newer
one. A submission whose expiry date no longer fits its type (sent before the type started or stopped expiring)
can't be approved until staff correct the date: **Edit** it in the waiting submission on the holder's
**Credentials** tab, then approve. Rejecting needs a reason. The
holder gets an email either way, in their language, with the reason when rejected; nobody is emailed when the
holder has no address that takes email. A [credentials import](importing.md#credentials-columns) that verifies a waiting
submission sends the approval email too.

## States

A person's standing for a type comes from their best record, computed for today in the gym's time zone
and never stored:

| State | When |
| :--- | :--- |
| Current | A record that doesn't expire, or whose expiry date is further away than the expiring window. A record stays current through its expiry date until the gym's midnight. |
| Expiring | A record expiring within the expiring window, today included: the type's longest reminder day when it sets reminders, else 30 days. |
| Expired | The best record's expiry date has passed. |
| Waiting for review | A record is waiting for staff to check it, and no record is current or expiring. |
| Missing | No record, or only revoked ones. |

When a person has several records of a type, a current or expiring one wins over one waiting for review,
which wins over an expired one; among equals, the latest expiry wins.

A type's settings decide what its records' fields mean. When a type is changed to stop expiring, an expiry date
its records kept from before stays stored but no longer counts: the records are judged as never expiring (no
**Expired** or **Expiring** state, no reminder, not in the digest's date sections or the report's date filters),
and the record views, the portal and the report don't show the date. In the same way, a number a record kept
after its type stopped taking one stays stored but isn't shown. **Credentials to review** is the exception for a
date: a submission waiting there still shows it, with a note, because it must be cleared before approval.

## Restricted types

A restricted type is for something like a background check, whose details a gym keeps private. Its records
hold only a status, the provider, a reference and dates: never a number and never a file. Only owners and
admins see a restricted type or its records. A coach or front desk user never learns that one exists: the
type list, the profile tabs, the record routes and the history all leave it out for them, and asking for a
restricted record by its ID answers "not found". A restricted type is in no email: it sends no reminders and
is never in the staff digest.

## Expiry reminders

Reminders are off until a gym turns them on for a type. In **Settings → Credentials**, an owner or admin opens
an expiring type's editor and sets, under **Expiry reminders**, up to five days before expiry (such as 30 and
7) and whether to remind on the expiry date itself. A restricted type and a type that doesn't expire have none.

Every morning (08:20 in the gym's time zone) a job looks at the gym's calendar day: a current record that is
the holder's best record for its type and has reached a reminder day gets one email for that day. Each step
goes once per record, whatever happens to the job: the step is recorded in the same transaction that queues
the email, so a retried job or a restart finds it taken, and the email itself goes at most once. A record
added or turned on late gets only the nearest step it has reached, not every earlier one; a record past its
expiry date gets none. The day turns at midnight in the gym's time zone.

Recording a renewal stops the rest: once a newer record is the holder's best, the old one gets no further
reminder, and one already queued is dropped before it goes. Turning a type's reminders off, archiving the
type or revoking the record drops queued ones too. Editing a record's expiry date in place drops a reminder
still queued for the old date, and frees its reminder day for the new date unless an attempt may already have
reached the holder (then it counts as sent). Moving the date later starts the reminder days again for the new
date, each once; a reminder already sent that still fits an earlier date counts for it.

The email goes to the holder the weekly digest and the Credentials report list the record under:

| Holder | Address |
| :--- | :--- |
| An adult member (or one without a birth date) | Their own address, else their household's billing address. |
| A member under 18 | The household's billing address, read by its payers. |
| A current staff profile | The address of its staff login, or of another current login linked to the same member when that profile has none. With neither, a record kept on the member goes to that member as above, unless they are cancelled or erased; one kept on the profile itself sends nothing. |

So a record of a type members hold goes to the active or frozen member, also when it was left on a staff profile linked
to them, a former coach's included (their login lost its staff role). A record of a type staff hold goes to the coach's
staff login: also when it sits on a member whose membership ended, or on a former profile while the same member has a
current one. A type both hold goes to the member while they are active or frozen, else to the staff login. A record of a
type members hold, kept on a trial, visitor or prospect member, reaches them too, though the report doesn't list it; for
a type both hold, only while they aren't also a current coach.

A record kept on a coach's own profile has one more way to reach them. When the linked member can't be
written to (their address bounced or is missing, the gym has member emails off, or their status gets no reminder for
this record), it goes to that profile's staff login, or, when that profile has no current login, to the login of
another current profile linked to the same member. It doesn't when the member opted out of email, or when
the login's address is the one that bounced or, for a coach read at the household's address, opted out. The same
happens for a record of a type members hold that was left on a current coach's profile with no member linked (the
type changed since it was recorded): it goes to that profile's staff login. A former
coach's login is never written to, and a staff type's record that no current coach holds sends nothing.

It is in the reader's own language, else the gym's. Like other member notices, the email to a member skips an address
that opted out of email or bounced, a cancelled or erased member, and every member while the gym has member emails off
(a coach is still reached as staff, as above).
When the morning job finds no address it can use, it leaves the step open, so the reminder can still go on a
later day before the expiry date.
Nothing is sent, and no step is taken, while the gym has no email settings. When the type lets holders send
their own records, the email's button opens the renewal form for that credential: on the member portal's
**Credentials** page for the member (`/portal/credentials?member=…&type=…`), or on **Your account** for staff
(`/admin/account?type=…`). A member who is also staff, reading the reminder at their staff login's address, gets
**Your account** too: the portal sends a staff login to the staff area. The form opens once the holder is signed in, if they can still send that credential
in — carrying the link through sign-in when they start signed out (in the same browser for Google and email
sign-in links) — and the query is cleared so reloading doesn't open it again.
A staff login that reads a reminder about someone else, such as a parent who coaches reading a child's, has no
screen to send it from. That email has no button: it says to send the new details to the gym, whose staff add them on
the member's profile.
For a type that doesn't take submissions, the email says to renew with the gym and has no button. So does the email
for a type members hold that reaches a coach's profile with no member linked, since **Your account** has no form for
it.

## Weekly staff digest

The digest is off until an owner or admin turns on **Weekly staff digest** in **Settings → Credentials**. On
Monday at 08:00 in the gym's time zone it emails each owner, admin and front desk user, in their own language:

* records expiring in the next 30 days;
* records that lapsed in the last 30 days and weren't renewed;
* records waiting for review;
* coaches assigned in the next 14 days to a class whose type requires a credential to coach (all classes, or
  classes with the type's tags) that they won't hold on the class's day. This is the same check as the class's
  coach badge, so the two always name the same coaches and types; each line gives the coach's first such class
  and how many there are.

Restricted types are never in it, since front desk gets it too. The expiring and lapsed sections leave out the records
of a type members hold when the member isn't active or frozen (a trial, visitor or prospect, or a cancelled or erased
member, as on the Credentials report). The waiting section lists a trial, visitor or prospect member's submission too,
so it doesn't sit unseen; it still leaves out a cancelled or erased member's. All three leave out records of a staff type that no current coach holds. Each record is listed under the same holder as on the Credentials report: a current coach linked to a cancelled
member still has the records kept on that member, a former coach's records of a type members hold stay in under the
active or frozen member they are linked to (in the waiting section, also a trial, visitor or prospect member), and a former profile's record of a staff type counts for a current profile
linked to the same member. A week with nothing in any section sends nothing.
Each address gets one digest per week: a job that retries, or a schedule catching up after a restart, doesn't send a
second.

## Warnings

A type can warn staff where they act on a person. Warnings are off for every type until an owner or admin
ticks **Warn staff** in the type's editor (**Settings → Credentials**, then edit the type) and saves it.

With warnings on, a person who can hold the type and whose state for it is expiring, expired, waiting for
review or missing gets a badge naming the type and the state (with the expiry date when there is one):

* beside the status on the member's profile, and on their staff profile in the **Staff** list;
* on each row of a class's roster, and in the result of a check-in staff record there (a walk-in included);
* on the ranks page's list of members ready to grade, and in the member profile's promotion form;
* beside the coach of a class, under the **Coach** select of a weekly class, a session's coach swap and its edit
  form (for the coach picked), and beside **Cover this class** for the coach about to take the cover.

A warning never blocks anything: staff still check in, promote and assign as before (a requirement, below, is
what can refuse a promotion or a coach). The check-in kiosk's own
screen never shows a warning, since others can see it. A type applies to the people who can hold it: a member
type to members, a staff type to staff profiles, both to both, and a member and a staff profile linked to each
other count for both. An archived type warns of nothing. A restricted type's warnings show only to owners and
admins; a coach or front desk user never sees one.

Turning warnings on or off is a change to the type: it needs the type's current revision and writes an audit row.

## The check-in requirement

A type that holds members can be required to check in, for a credential such as a governing body membership that
carries the gym's insurance. The requirement is off for every type until an owner or admin ticks **Required to check
in** in the type's editor (**Settings → Credentials**, then edit the type), sets a **Grace period** in days (14 by
default, 0 to 365) and saves it. A type that holds only staff can't take it, and an archived type requires nothing.

With the requirement on, it covers every **active** member (not trial, visitor, prospect, frozen or cancelled
members). A member holds the type when they have a current or expiring record of it; a record on a staff profile
linked to the member counts, and a submission waiting for review doesn't. A member who doesn't hold it has a grace
period, counted on the gym's calendar days in its time zone:

* after an expired record, from the day after its expiry date (the latest one when there are several);
* for a member who never held the type (or whose records were revoked), from the day the member joined.

Either way it never counts from before the day the requirement turned on: each grace period counts from the later of
its own start and that day, so turning the requirement on refuses nobody at once, and a member whose record expired
long before gets the full grace period from then.

During the grace period nothing changes. Once it has passed:

* the check-in kiosk sends the member to the front desk, by name and PIN and by QR code alike. The kiosk says only
  "see the front desk", never which credential. The member's **Kiosk check-in** tab tells staff that a required
  credential is missing or expired and names the missing types the staff user may see (a restricted type only to
  owners and admins);
* a staff check-in, from a class's roster (a walk-in included) or as an open training visit on the member's
  profile, opens a dialog asking for a reason, listing the required types the staff user may see (a restricted
  type only to owners and admins). With a reason the visit is recorded with it, and an `attendance.credential_override`
  audit row keeps the member and the types, and that there was a reason; closing the dialog records nothing.

A staff check-in is judged on the visit's own day, so a visit recorded late for a day still within the grace period
needs no reason. A renewal recorded at the desk ends the refusal at once. Turning the requirement on records when, so
every grace period counts from then at the earliest; turning it off clears that, and nothing is refused while it's
off. Changing a type to hold only staff turns its requirement off. A requirement still on starts again from the day
the type is restored after an archive, or holds members again, so nobody is judged from a time it covered no member.
Changing the requirement is a change to the type: it needs the type's current revision and writes an audit row.

## Promotion and coaching requirements

A type can be required for promotion, for coaching, or both. Both are off for every type until an owner or admin
turns them on in the type's **Requirements** panel (**Settings → Credentials**, then edit the type):

* **Required for promotion** (a type that members hold): every program's promotions need it. A member who doesn't
  hold it current (or expiring) isn't ready to grade: the ranks page, the member's promotion form and the
  dashboard show a **Required credentials held** criterion next to the others. Promoting such a member is refused,
  naming the types they lack. A promotion is judged on its own day in the gym's time zone: a backdated one compares
  each record's expiry date with that day and counts only records issued on or before it (one without an issue
  date counts). A record's status is still the one it has now: a record keeps no revocation date, so one revoked
  since doesn't count. A bulk promotion where any member lacks a required type promotes none of them.
* **Required to coach** (a type that staff hold), for all classes or only for classes with chosen class tags: a
  coach who doesn't hold it current (or expiring) on the class's day can't be made a class's coach. That covers the
  coach of a weekly class (judged on today), a class's coach swap and edit form, and taking a cover request (judged on
  the class's own day). Changing a class's tags checks only the requirements the change adds for its coach; moving
  a class to another day checks its coach again on the new day.

There is no grace period: an expired record doesn't count. Staff who still want to go ahead give a reason in the
refusal's form; the promotion or coach then goes through, and an audit row records the override with the types and the
promotion or class. A promotion's reason is kept on the promotion, and the audit says only that there was one; a coach's
is in the audit row.

A requirement is checked when a coach is set, never afterwards. A coach whose credential lapses later stays the
class's coach: the class shows a badge beside the coach naming the lapsed type, until it is renewed or the coach
changes.

A requirement on a restricted type is enforced for every role. A coach or front desk user who is refused, or who sees
a class's badge, reads only that the person doesn't meet the class's (or the promotion's) requirements, never the
type's name or state; owners and admins see the type. The promotion criterion counts it without naming it.

Archiving a type turns its requirements off until it is restored. Setting the requirements needs the type's current
revision and writes an audit row.

## Who sees and changes what

| Action | Roles |
| :--- | :--- |
| See credential types and records | Every staff role (restricted ones: owner and admin) |
| See warnings | Every staff role (restricted types: owner and admin) |
| Add, renew, edit and revoke records | Owner, admin, front desk (restricted ones, and adding, renewing or editing their own or their household's: owner and admin) |
| Open a record's proof file | Every staff role |
| Attach and remove proof files | Owner, admin, front desk (on a current record of their own or their household's: owner and admin) |
| Add, edit, archive, restore and delete types, set their proof files and submissions, turn a type's warnings on or off, and set its check-in requirement | Owner, admin |
| Check in a member past a check-in requirement's grace period, with a reason | Every staff role that records attendance |
| Set a type's promotion and coaching requirements | Owner, admin |
| Go ahead with a promotion or a coach despite a requirement, giving a reason | Whoever may promote, set the coach or take the cover |
| See a class's lapsed coach badge | Every staff role (restricted types unnamed except to owner and admin) |
| Open the Credentials report and see the dashboard tile | Every staff role (restricted ones: owner and admin) |
| Turn the dashboard tile on or off | Owner, admin |
| Set a type's reminders and turn the staff digest on or off | Owner, admin |
| Get the staff digest | Owner, admin, front desk |
| See the submissions waiting for review | Every staff role (restricted ones: owner and admin) |
| Approve and reject submissions | Owner, admin, front desk (restricted ones, and approving one they hold, sent in or that is their household's: owner and admin) |
| Send in their own credentials | Every staff role, from their account page |
| See and send in credentials in the portal | Adult members for themselves, the payer for the household's children |

Every change to a type or a record writes an audit row in the same transaction. A record's audit row names
its type, holder, status and dates, never its number, provider or reference.

## The Credentials report and the dashboard tile

**Reports → Credentials** lists, for each live credential type, every active or frozen member (member types)
and every current staff profile (staff types) with their state today: who holds it, who lapses next, and who is
missing one. A frozen member stays in, so a credential that lapses during the freeze shows. A current staff profile
is one whose login still holds a staff role, or that has no login (a guest or imported coach); a former staff
member's profile, whose role was revoked, is left out. A
staff profile linked to a member shares the member's records and, for a type both can hold, is listed once,
as the member. Archived types are left out. Filter by type, by holders (members or staff) and by state
(current, expiring, expired, missing or waiting for review), set **Expiring within** to a number of days in
place of each type's own warning period, and sort by expiry date (dated rows first), name, credential or
needs-action-first. The CSV download holds the rows shown, except restricted types: owners and admins see
those on screen, marked, but they are never in the file. Coaches and front desk see the report without
restricted types. Front desk, who can't open the other reports, gets a **Reports** page with only the
**Credentials** tab.

The dashboard's **Credentials** tile is off until an owner or admin turns it on in **Settings → Credentials**
(**Dashboard tile**). It shows every staff role how many people and credentials need action
(expiring, expired, missing or waiting for review), a line per state, each opening the report filtered to
that state.

## Erasure and export

Erasing a member's personal details deletes all their credential records and their proof files, including those on a
staff profile linked to them. It also clears the reasons staff gave for checking them in or promoting them despite a
requirement (audit rows from earlier releases keep theirs).

Deleting a member added by mistake deletes their records of the types members hold, with their files. A
coach's records are kept: when a staff profile is linked to the member, each record of a type staff hold
(**Who holds it** is **Staff** or **Members and staff**) moves to that staff profile first, with its proof file and history, and the audit
log notes each move. When several staff profiles are linked, the one created first gets them. With no
linked staff profile, deletion removes every record, as erasure does.
The owner's full data export includes every credential table, restricted records included.

## For contributors

The server side lives in `apps/server/src/areas/credentials/` (its README lists the files) and the screens
in `apps/web/src/features/credentials/`. The routes are in the OpenAPI document under `/api/credentials`.
`holders.query.ts` reads each holder's best record and state for many holders and types in one batch, for
any screen or job that needs standings. Screens show warnings through `warning-badge.tsx`, which reads every
holder a screen lists with one `POST /api/credentials/warnings`; no screen computes a state itself. A screen asks
only while the gym has a type with warnings on that the user may see. The read refuses a list naming a holder who
isn't in the gym, so after that refusal the screen halves the list until that holder stands alone and the others
keep their badges. Linking
or unlinking a staff profile and a member, and erasing or deleting a member, read the warnings again at once.
`requirements.ts` holds the promotion and coaching checks that ranks and the schedule call inside their own
transactions; a refusal is a 409 `conflict` whose `details.reason` is `credential_requirement`.
