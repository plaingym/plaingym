<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Credentials

A credential is something a gym keeps on record about a person: a governing body membership, a coaching
license, a first aid certificate, a background check. The gym defines its own credential types, and staff
record each person's credentials on their profile, with a number, dates, the provider and a reference.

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

**Renew** adds a new record for the same type; the earlier one stays unchanged in the history. **Edit**
corrects a record's details. **Revoke** keeps a record in the history and stops it counting. A revoked
record doesn't change again.

A coach or other staff member whose staff profile is linked to a member profile keeps their records on that
member, so the same records count for both. A staff profile with no linked member keeps its own.

To bring many records over at once, from another system or a governing body's roster export, import a CSV
of credentials ([importing.md](importing.md#credentials-columns)). An import never takes a restricted type.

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

A file is a PNG, JPEG, WebP or PDF of at most 10 MB. The server checks the file's contents, not its name, and
refuses a PDF with scripts, forms or attached files. The admin redraws a photo before sending it, which drops
its location and camera details. Staff open a file from the record (**Open proof file**); it is never at a
public address, and only the gym's staff can open it. A restricted type never takes a file.

The install setting `CREDENTIAL_PROOF_RETENTION` ([configuration.md](configuration.md)) picks the choice a type
starts from, or makes every type delete its file once a record is approved; Settings then shows that choice
as fixed. An hourly job deletes any file that is no longer kept, and retries a deletion that failed.

## States

A person's standing for a type comes from their best record, computed for today in the gym's time zone
and never stored:

| State | When |
| :--- | :--- |
| Current | A record that doesn't expire, or whose expiry date is more than 30 days away. A record stays current through its expiry date until the gym's midnight. |
| Expiring | A record expiring within the next 30 days, today included. |
| Expired | The best record's expiry date has passed. |
| Waiting for review | The only record is waiting for staff to check it. |
| Missing | No record, or only revoked ones. |

When a person has several records of a type, a current or expiring one wins over one waiting for review,
which wins over an expired one; among equals, the latest expiry wins.

## Restricted types

A restricted type is for something like a background check, whose details a gym keeps private. Its records
hold only a status, the provider, a reference and dates: never a number and never a file. Only owners and
admins see a restricted type or its records. A coach or front desk user never learns that one exists: the
type list, the profile tabs, the record routes and the history all leave it out for them, and asking for a
restricted record by its ID answers "not found".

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

A warning never blocks anything: staff still check in, promote and assign as before. The check-in kiosk's own
screen never shows a warning, since others can see it. A type applies to the people who can hold it: a member
type to members, a staff type to staff profiles, both to both, and a member and a staff profile linked to each
other count for both. An archived type warns of nothing. A restricted type's warnings show only to owners and
admins; a coach or front desk user never sees one.

Turning warnings on or off is a change to the type: it needs the type's current revision and writes an audit row.

## Who sees and changes what

| Action | Roles |
| :--- | :--- |
| See credential types and records | Every staff role (restricted ones: owner and admin) |
| See warnings | Every staff role (restricted types: owner and admin) |
| Add, renew, edit and revoke records | Owner, admin, front desk (restricted ones: owner and admin) |
| Open a record's proof file | Every staff role |
| Attach and remove proof files | Owner, admin, front desk |
| Add, edit, archive, restore and delete types, set their proof files, and turn a type's warnings on or off | Owner, admin |
| Open the Credentials report and see the dashboard tile | Owner, admin, coach (restricted ones: owner and admin) |
| Turn the dashboard tile on or off | Owner, admin |

Every change to a type or a record writes an audit row in the same transaction. A record's audit row names
its type, holder, status and dates, never its number, provider or reference.

## The Credentials report and the dashboard tile

**Reports → Credentials** lists, for each live credential type, every active member (member types) and every
staff profile (staff types) with their state today: who holds it, who lapses next, and who is missing one. A
staff profile linked to a member shares the member's records and, for a type both can hold, is listed once,
as the member. Archived types are left out. Filter by type, by holders (active members or staff) and by state
(current, expiring, expired, missing or waiting for review), set **Expiring within** to a number of days in
place of each type's own warning period, and sort by expiry date (dated rows first), name, credential or
needs-action-first. The CSV download holds the rows shown, except restricted types: owners and admins see
those on screen, marked, but they are never in the file. Coaches see the report without restricted types.
Front desk can't open Reports.

The dashboard's **Credentials** tile is off until an owner or admin turns it on in **Settings → Credentials**
(**Dashboard tile**). It shows staff who can open reports how many people and credentials need action
(expiring, expired, missing or waiting for review), a line per state, each opening the report filtered to
that state.

## Erasure and export

Erasing a member's personal details deletes their credential records and their proof files; deleting a
member deletes them too.
The owner's full data export includes every credential table, restricted records included.

## For contributors

The server side lives in `apps/server/src/areas/credentials/` (its README lists the files) and the screens
in `apps/web/src/features/credentials/`. The routes are in the OpenAPI document under `/api/credentials`.
`holders.query.ts` reads each holder's best record and state for many holders and types in one batch, for
any screen or job that needs standings. Screens show warnings through `warning-badge.tsx`, which reads every
holder a screen lists with one `POST /api/credentials/warnings`; no screen computes a state itself.
