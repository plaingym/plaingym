<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Importing from another system

How to bring members, memberships, ranks and attendance, and credentials over from your old gym
software using CSV files. You can import during the [setup wizard](self-hosting.md#setup-wizard)
(its last step) or any time later from the admin's **Import and export** page
(`/admin/imports`). Importing never charges anyone, never changes your plans and sends
no email, except the approval notice for a waiting credential submission a credentials import verifies.

Plan for a few days of running both systems side by side: import, check the result,
collect cards ([card-recollection.md](card-recollection.md)), and only then turn
billing on ([going-live.md](going-live.md)).

## 1. Get CSV files out of your old system

Export one file per kind of data. Each must be:

* UTF-8, up to 20 MB, 100,000 data rows and 200 columns, with one header row;
* made of uniquely named columns, with the same number of cells in every row (the
  upload is refused otherwise).

The importer reads four kinds of file, and you import them in this order.

| Import type | What it brings in | Needs first |
| :--- | :--- | :--- |
| **People** | Members and their households | Nothing |
| **Memberships** | Active memberships and their next due dates | The people, and your plans created in **Billing catalog** |
| **Ranks and attendance** | Promotion history and attendance records | The people, and the programs and ranks (from the content packs you chose in setup, or created under **Ranks & promotions**) |
| **Credentials** | Members' credentials, and those of coaches linked to a member profile: governing body memberships, certificates, courses, with numbers and dates | The people, and your credential types in **Settings → Credentials** ([credentials.md](credentials.md)) |

### People columns

Each file's columns are matched to these fields in step 3. Names that look like a field
(`First Name`, `Email`, `DOB`, `Customer ID`, `Member ID`) are matched for you; you
can change any match.

| Field | Notes |
| :--- | :--- |
| First name, Last name | Required. |
| Email, Phone | Optional. Siblings may share an email. |
| Date of birth | `YYYY-MM-DD` is safest. Day-first and month-first dates are understood when the file is consistent; otherwise the ambiguous cells are errors to fix. So is a date in the future or before 1900, and, when a match is updated, a new date under 18 for a member with their own portal login: revoke that login under **Portal access** first. |
| Status | Common labels are understood: prospect, trial, active, frozen (also "on hold", "paused", "suspended"), cancelled (also "inactive", "former", "expired") and visitor. Anything else is an error, never guessed. |
| Household external ID, Household name, Billing day | Link relatives: give each family member the same household ID, or point relatives at the primary member's ID. Names or a shared email alone never join a family. An existing household's billing day changes only when matched members are updated. If two updated members of one existing household give different billing days, the later row is an error, as in one family. A row that is an error because of its own cells, because it repeats an earlier row, or because it disagrees with its family (or uses another family's Stripe customer or payment method), doesn't count as the first. A relative joining an existing household shows no billing day in the preview, since joining doesn't change it. |
| How the household pays (`collection`) | Optional: `automatic` (the billing run charges the saved payment method) or `manual` (pays at the gym), in any letter case. Give a family one value; different values are errors. An empty cell keeps an existing household's setting, and a new household is automatic. As with Billing day, an existing household changes only when matched members are updated, two updated members of it that give different values make the later row an error, and a joining relative shows no value in the preview. |
| External ID | Your old system's member ID, used inside the file for family links and duplicates. It isn't kept as a member ID. |
| Email opt-out, Tags | Optional. Opt-out accepts yes/no, true/false, 1/0. |
| Stripe customer ID, Stripe payment method ID | Optional, and only useful when your old system used **your own Stripe account** ([card-recollection.md](card-recollection.md#cards-already-in-your-stripe-account)). |

People CSVs can bring in saved Stripe bank accounts for a linked customer. Use
a US bank account for a USD gym or a Canadian bank account for a CAD gym. Connect
the Stripe account that holds the payment method so PlainGym can check its type
and the customer it belongs to, including customers brought over from another
system. An incompatible bank account is a row error. A Canadian bank account
also needs an active, reusable mandate from a successful Stripe setup for
off-session payments. A new `pm_` payment method ID requires a connected Stripe
account. Preview skips Stripe lookups. The dry run and import check the new
`pm_` IDs with Stripe and report row errors, including missing reusable mandates,
missing **Mandates** read access, and lookup failures. The import saves the other
valid rows.

Staff can also import saved cards and compatible bank accounts from the
household's linked Stripe customer in Billing. A Canadian bank account without a
reusable mandate is skipped. If an existing Stripe key lacks **Mandates** read
access, the job skips the affected accounts and continues importing cards and
other eligible accounts. The completion entry in the audit trail shows separate
card and bank-account counts and counts accounts skipped for missing permission.

PINs and medical notes are never imported: remove those columns, and any unrelated
ones, from the mapping.

### Memberships columns

Import people first, then their memberships. A newly imported active membership
sets its member to **Active**, even when the people file omitted status or said
Cancelled or Frozen. Inserting a membership wins an existing lead; it never creates
a lead. Updating an active membership or moving its billing date derives the member's
status without changing the lead stage, so a lost lead stays lost. An existing pending
membership stays pending when updated and does not win its lead. People without an imported membership keep the status
from the people file (Prospect when omitted).

Membership imports use the member's current state when reconciling status; a changed
member revision alone does not reject a chunk. Membership, household and plan revision
checks still protect the imported billing changes, and erased or moved members are refused.

Each row needs an email (or both names), the **plan's name** (or its ID) exactly as
it is in **Billing catalog**, and **Next due date** as `YYYY-MM-DD`. Optional: amount in
cents, billing interval (`monthly` or `annual`), currency (it must equal the plan's),
commitment end date, billing day. Missing prices and intervals use the plan's. The
catalog is never changed by a price in the file. The preview shows the member each row matched. An amount must be one Stripe can charge:
a multiple of 100 in ISK and UGX (whole units), and of 10 in BHD, JOD, KWD, OMR and TND.

Check the next due dates. Each membership keeps the date as given, even a past one.
When billing is later turned on, a membership due in the past is invoiced for each
missed period, and the go-live page asks you to confirm every one first. Export
after your old system's last billing run and before its next, so a date isn't billed
twice.

When updating an existing membership, moving its next due date earlier also moves
a scheduled plan switch to that date. A scheduled catalog price change keeps its
announced date. Changing the imported price or interval clears a pending switch;
the import's audit event records the cleared plan and date.

### Ranks and attendance columns

Each row is either a **promotion** (program, rank, promotion date, optional sub-rank
and optional certificate number up to 100 characters)
or an **attendance** record (attendance date, optional program and class tags), never
both. Rows are matched to existing members by email or by first and last name
(plus date of birth if you map it); a row that matches nobody, or several people,
is an error. A date without a time is the start of that day in your gym's timezone;
future dates are refused. Map a stable visit ID to External ID so a re-import
doesn't duplicate attendance.

### Credentials columns

Each row is one credential record on an existing member. It needs the member's **email**, or
their **first and last name with their date of birth** (a name alone isn't enough), and the
**credential type's name** (or its ID) exactly as in **Settings → Credentials**. Every
identity column you map must match the member; a row that matches nobody, or several people,
is an error. The preview shows the member each row matched. Optional: **credential number** (only for a type that has a number, at most 100
characters) and **issue date**; **expiry date** is required for a type that expires and must be
empty for one that doesn't. Dates are `YYYY-MM-DD`, and the issue date can't be after the expiry.

An import never takes a **restricted** type, such as a background check: such a row is an error,
and staff record it on the member's profile instead. A staff-only type needs a member whose staff
profile is linked to them; the record lands on the member, as one added by hand does. Archived
types and erased members never match. Rows match members only, so a staff profile with no linked
member can't be imported to: add its records on the profile.

Imported records are **current**. When someone imports from the admin, each record shows them as
the person who checked it. A member's live record (current or pending) of the same type and expiry
date is a duplicate: *Skip* leaves it, *Update one match* writes the file's number and issue date on
it (empty cells keep what is stored), and *Report an error* refuses the row. *Update one match* on a
record waiting for review also approves it, as
[approving it in review](credentials.md#sent-in-by-holders) does (the type's proof file choice applies, and
the current records it replaces give up their files), and the member is emailed that it was
approved, as in review, once the rows around it have been saved. That email goes only when a
person runs the import, and only from a gym with email set up. A row that fails to save
sends nothing.

A record with a later expiry date is a new record that renews the member's latest earlier current
record of that type, as **Renew** does: the earlier one stays as history and its proof file is
deleted. A record that never expires renews only an earlier dated record issued on or before
it, and none when either has no issue date, as approving a submission decides. The file's order
doesn't matter, also for a member's rows more than 100 rows apart: a submission an update
verifies gives up its file only when a record this import saved renews it, or another
submission it approved replaces it, as in one batch; a record the file merely matched or
changed takes nothing, nor does one that you or a colleague add or approve by hand while the import runs, and
records a system run saved are not counted. A later row naming the same member, type
and expiry date as an earlier row in the file is an error. Each imported record has an audit event naming the import, without its number.

## 2. Upload, match, check, commit

For each file, in order:

1. Open **Import and export**, choose the **Import type** and the **CSV file**.
2. **Match columns.** Check every row of the mapping; choose *Ignore column* for
   anything you don't want. Each field can be matched to one column only.
3. Choose how to treat **Duplicates**: *Report an error* (the default; safest for a
   first import), *Skip* (keep what is there), or *Update one match* (apply the file to
   the one existing member that matches; several matches can't be updated).
   Members match by full name plus email or date of birth.
4. **Preview and dry run.** The preview lists each row as create, update, skip or
   error. A dry run checks the whole file and writes no member data. Fix the errors
   in your CSV and upload it again until the dry run is clean. Changing the type,
   duplicates setting or column matches needs a new dry run. A preview may miss
   changes made in the last few minutes, such as a member you have just edited;
   a dry run is always up to date.
5. **Commit.** The import runs in the background in batches; a progress count shows
   how far it is. When it reports *Complete*, check **Members**.

Preview computation has a two-minute limit, starting after it gets a turn to run.
Large files wait for other previews to finish; small files can run together.
The page shows queued or preparing progress and checks for the result automatically.
If the preview queue is full, it asks you to try again shortly; choose **Preview**
again to retry. Each app process allows at most 16 waiting previews, with at most
three waiting previews per gym. Gyms take turns as memory becomes available. A gym
joining with no previews in progress or queued gets a turn ahead of the gym that
most recently started a preview. Each gym's previews start in request order.
Preview stays disabled while the upload's previous preview is pending, even if
you change its settings.
The page retries temporary network or server errors while checking progress. If
the computation stops renewing its lease, the ticket reports failure within 30
seconds of the last renewal.
The page shows the API's explanation when a preview for the current plan fails.
If the preview took too long, split the file into smaller files and preview each one.
For people, keep every member of a family in the same file: family links work only
within one file, so relatives in another file would get a separate household. For
promotion history, keep each member's history for a program together so it can be
checked in order. Dry runs and commits run in the background and do not have the
preview's two-minute limit.

An import that checks every row shows **Complete** when there are no errors, or
**Finished with N row errors** when some rows could not be imported. The committed
count shows how many rows were saved; review the error report before importing
corrections. A finished run with row errors does not mean its saved rows were lost.

If a run fails part-way, rows committed before the failure stay saved. Read the
error report, correct the CSV, choose *Skip* (keep existing records) or *Update one
match* (apply corrections), and run a fresh dry run before committing again.
Re-importing an unchanged file creates nothing new.

During setup, the same steps appear in the wizard's last step, which offers
**Credentials** once the gym has a credential type to import into; **Finish with this
import** completes setup once the import is committed. Billing and member emails
stay off after setup.

## 3. Check the result

* **Members** shows the people and their households. People keep the statuses you
  mapped until a membership change; importing an active membership sets its
  member to Active so the kiosk's member-status check admits them.
* A member's profile shows their membership, rank history and attendance.
* **Settings → Go live** lists members, memberships and past-due dates under its
  checklist ([going-live.md](going-live.md)).
* Uploaded CSV files are kept for 24 hours and their run records for 30 days, then
  removed automatically.
* Signed waivers aren't imported: every member signs the current waivers again in
  PlainGym. Send them a **Sign waivers** campaign before they start checking in
  ([Re-signing waivers after a switch](card-recollection.md#re-signing-waivers-after-a-switch)).

## Exporting your data

The same page's **Export gym data** makes a ZIP with one CSV per dataset. The download
link expires after an hour; create another export if it has. Credentials, secret
hashes, audit payloads and email bodies are not included. Technical details of the
import and export pipeline are in `apps/server/src/areas/imports/pipeline.md` and
the mapper notes next to it.

`payment_methods.csv` includes the method type, bank name and Stripe mandate ID
when present. `payment_attempts.csv` includes when a bank debit started processing
and how the attempt was started (automatically, by a retry or by staff).
`invoices.csv` includes when dunning started, its retry days, when automatic
retries stopped and when the first refund succeeded; `refunds.csv` and
`class_pack_sales.csv` include their billing markers. Each of these columns is
empty while billing hasn't recorded that state.
