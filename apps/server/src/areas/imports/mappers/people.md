<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# People CSV mapper

The whole-file index retains shared families and compact per-row flags. A
customer-keyed family of one is rebuilt from its source row during analysis,
including when the member has an independent external ID.

`createPeopleMapper` lets the dry run and import resolve new Stripe payment
method IDs before opening each chunk's database transaction. Preview skips
Stripe lookups. The mapper analyzes with the supplied read-only handle and
writes in chunks of at most 100 rows. Preview and dry runs do not change domain
data. Importing stores processor references for later billing.

Map the source columns to first and last name, optional contact details, birth
date, status, email opt-out, tags, household references/name/billing day/collection
and Stripe IDs. `collection` is how the household pays: `automatic` or `manual`, in
any letter case. Unknown statuses and invalid cells become errors instead of guessed values.
Birth dates accept ISO dates and unambiguous numeric dates. A consistently
day-first or month-first date elsewhere in the file resolves ambiguous cells;
otherwise change those cells to YYYY-MM-DD. A date in the future or before
1900-01-01 is a row error. Unmapped optional cells preserve
existing member values on update. PINs and medical notes are never imported.
Remove medical notes and unrelated fields from the suggested mapping.

A household reference links relatives to a primary member's source ID, or
groups rows by a common household ID. A shared Stripe customer also groups rows
without explicit family links. Names or shared email alone never join families.
An existing matched member or the saved customer locates an existing household.
If the family matches several households, correct the links before importing;
the mapper never moves an existing member to another household. When creating a
household, its contact details and other shared values come from the first
nonempty cell in that family. Conflicting shared values are reported.

Source IDs identify duplicates and family links within the file; they are not
persisted as member IDs. Existing members match by normalized full name plus
email or birth date. A row without either detail matches by full name; it also
remains a duplicate candidate when another row supplies those details. Siblings
can share an email because names are part of the identity. Review homonyms and
use birth dates to distinguish them. Anonymized members are never matched.
Within-file repeated identities are errors on later rows, even under skip or
update policy. Existing duplicates use the pipeline's error/skip/update policy;
multiple existing matches cannot be updated. Identical reimports create no new
members. Indexes cover the immutable full file, including families and repeated
identities spanning chunks; database matches always use the supplied gym scope.
Existing-member candidates use the gym-first partial index
on the generated `lower(last_name)` column (migration `0019`), excluding anonymized
members. Query names are folded by PostgreSQL too, preserving its collation's
case matching without treating wildcard characters as patterns. Identity and household matching rules
are unchanged; edits automatically update the generated value.
The whole-file index keeps no mapped row: for each row only its family and the
issues the file decides (a repeated identity, a family mismatch, a customer or
payment method another family uses), and for each family of several rows,
its shared values, last names and lookup keys; a family of one is read from
the row itself, preserving whether its household key or customer key won. Each
chunk maps its own rows again, with the date order the file decided.

Before writing its rows, a chunk locks all their existing households in ID order
when there are several, as a price change, a membership import and the billing
catch-up do, so they wait for each other instead of deadlocking. For an update
row that is the household its member is in at that moment, read just before the
lock, since the member can have moved after the analysis. Each row then
still locks the household it writes. A new member of an existing household is
stamped with a time read after that lock (`household_joined_at`, by the database's clock), so the member counts as joining after
an erasure that held the household first (a failing debit of that household is
then held). These locks leave foreign-key checks free
(`FOR NO KEY UPDATE`), so an announcement or a waiver link that holds a member
while it adds a row for the household doesn't wait for the chunk. Filling a
missing customer ID still takes the full lock, because that column is in a unique
key.

Member updates read the member's household ID unlocked, lock that household, and
re-read the member's household ID unlocked before locking the member. If the
member moved to another household in between, the update follows the member to
its new household for up to three rounds, always locking each household before
taking the member lock; once the household matches, it locks the member and
checks that the member is still in that household and not anonymized before
checking revisions and writing (an anonymized, missing, or repeatedly moved
member still fails). When the followed household differs from the household
analyzed for the row and the row carries a Stripe customer or payment method,
the job rolls back the chunk and analyzes it again against the member's new
household on retry, where that row gets an error instead of storing the Stripe
values; rows without Stripe values follow the member as above. Household
updates take the same household lock and check its revision. Created
members and households store their phone normalized with the gym's country,
without SMS consent. A changed member phone is normalized the same way. If its
normalized number changes, the update clears the member's notices and
announcements consent in the same transaction. Unchanged numbers, including
formatting-only edits, keep consent when it belongs to that number. A
formatting edit also clears stale consent whose stored normalized number
differs, so normalizing cannot revive it; blank or unmapped phones preserve the
existing phone and consent. Consent changes are audited with the `import`
change source and contain the consent kind, time and source, never the phone.
Other audit payloads contain only the import run ID, with no names, contact
details or processor IDs. Existing household names and contact details, including the
billing phone and its notices consent, are preserved; updates can change billing
day and collection, or fill a missing customer ID. An empty or unmapped cell leaves
either value as it is, and a new household then gets the default (billing day 1,
automatic collection). When update rows for members of one existing household write
different billing days (or collections), each row that differs from the first of them
in the file is an error, as in one family, wherever the rows are; a row writes its
family's shared value, and an empty value is never compared. A row the file itself
refuses (an invalid cell, a repeat of an earlier row, or a disagreement within its
family) is never the first; a row refused for what only the database decides (it
matches several members, or its Stripe customer or payment method is another
household's) still is. During a run, each household keeps the first row an earlier
chunk found, including one that matched several members, even after the run's own
updates changed the details that row matched by, or the run passed midnight UTC.
These first rows are kept in memory only: a run resumed after a crash or an error
finds each one again from the members as they are then, so it can accept a value the
preview refused. Members the run itself added don't count. A relative joining an existing
household shows no billing day or collection in the preview, since joining doesn't
change them. A customer or payment method already owned by another household is
rejected. Existing saved methods, including revoked methods, are preserved; new
methods only become default if the household has no default. Stripe IDs remain
case-sensitive. A new `pm_` ID produces a row error when the gym has no Stripe
connection.

For a verified bank account, the type must match the gym's currency (US bank
account for USD or Canadian bank account for CAD) and the Stripe customer must
match the household's. The Stripe import read accepts an untagged customer in
the gym's account. It refuses bank accounts tagged for another gym and enforces
the customer's household tag when present. A Canadian bank account without an
active reusable mandate from off-session setup produces a row error. A denied
mandate read and other provider lookup failures produce row-specific errors
while valid rows proceed. The mapper writes the bank type, bank name, masked
digits and any mandate ID supplied by Stripe. Unresolved references keep the
existing ID-only import behavior. If
the gym settings revision changes before a prepared bank account is written,
the job rolls back the chunk and prepares it again on retry.
