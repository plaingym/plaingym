<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Members and households

A date of birth entered on a member (here or in the portal) must be 1900-01-01 or
later (`birthDateSchema`) and not after today's date in the gym's timezone
(checked when the member is created or updated), so a mistyped year such as `0012`
or `2102` is refused. A stored date outside that range still reads, and the member
can be edited in other fields: an update sends only what changed.

SMS choices are independent, initially off, and attached to the normalized phone
using the gym's country. `sms` on member and household reads reports validity,
normalized phone, and each consent's timestamp and source. The billing phone has
notices consent only. `PUT /api/members/{memberId}/sms-consent` requires
`members.manage`: staff may record verbal notices consent or withdraw either
choice, but may never grant announcements consent. The household equivalent at
`/api/households/{householdId}/sms-consent` requires `households.manage`.
Both writes require the current revision. An unparseable phone cannot be opted in.
Changing a member's phone clears both choices in that transaction; changing the
billing phone clears its notices choice. Each change audits the kind, previous
and new consent, and source without recording a phone.

When the provider refuses a text because the number replied STOP, `MemberSms`
clears consent on every member and household with that number and audits
`member.sms_opted_out` / `household.sms_opted_out`. It also records the number
in the gym's `sms_opted_out_numbers` list with the opt-out's time when a current
record holds it, and removes the row when none does. `GET /api/members/{memberId}`
and `GET /api/households/{householdId}` then report `sms.optedOutAt`, the time of
that opt-out, read by `readSmsOptedOut` (`sms-opt-out.ts`) inside the request's
gym transaction: it is the newest opt-out, consent-change or number-change audit
for the record when that audit is an opt-out. Without one, and only when the
record stores no SMS consent, it is the list's date
for the record's stored number (the staff reads use the number as read for a
record with none stored; the portal reads leave such a record out), so a member or household that takes an opted-out
number later (a new record or a phone edit) while another current record still holds it shows
the STOP line too. It is null once consent is recorded again or the record's number
changes to one not on the list. The portal's household, member and payer's member
list reads report the same date through the household query `smsOptedOut`, inside
the request's household transaction and limited to the login's grant. Recording
consent for a number (staff or portal consent, or a `/join` SMS choice) removes it
from the list in the same transaction. The number is also dropped from the list
once no current member and no household holds it: after a phone change, a hard
delete (member or household deletion, or abandoned join and drop-in cleanup), an
erasure, or a refusal that found no holder. A daily job,
`members.sms_opt_outs.sweep` (`members.jobs.ts`), also removes every listed number
that no current member and no household holds, whatever its age, and audits only
the count (`members.sms_opt_outs.swept` on the gym, when it removed any). Staff list
reads, the people export and imports omit the field. The staff and portal consent
panels show the date in the gym's timezone; the staff panels also ask staff to
confirm the person replied START before recording verbal consent again. When a member's
own number is also their household's billing phone, the staff and portal panels
each say so with the other record's notices consent; consent stays with each
record.

`announcementOptOut` says what holds announcement emails to a member's address back:
`household` when they, or a member of their household at the same address, opted out of
announcements (their unsubscribe page, or an opt-out passed on by an erasure or
deletion), and `elsewhere` when a member of another household at that address did. Only
`GET /api/members/{memberId}` and the request below fill it; lists, updates and the
portal leave it out, it names nobody, and both are false for an erased member. The
profile shows it to every staff role. `POST /api/members/{memberId}/announcement-opt-out/clear`
(`members.manage`, the current revision) deletes the household's opt-outs at the address
(`announcement-opt-out.ts`), once the person asked. Each member whose opt-out went gets a
`member.announcement_opt_out_cleared` audit, and the named member a new revision; with
none to clear it writes nothing. Another household's opt-out stays, as do `emailOptOut`
and the undeliverable mark, so the address may still be held back. Staff can't set the
opt-out, and no import or member update changes it. The request locks the household and
then its members without waiting, like an erasure, and can answer `member_busy`.

`leaderboardHidden` keeps a member's name off the gym's check-in leaderboard. Staff
member reads report it, and staff with `members.manage` change it through the member
update (`PATCH /api/members/{memberId}`). The portal changes it through
`changeMemberLeaderboardHidden`, after the household check (`areas/portal/household.md`).
Either way a change writes `member.leaderboard_hidden_changed` with the old and new
value and `changeSource` (`staff` or `portal`), beside the update's own
`member.updated`; an unchanged value writes no such audit.

`leaderboardPhoto` is the member's opt-in to showing their photo on the leaderboard,
off for everyone. Staff member reads report it. Staff with `members.manage` can turn it
off through the member update (`leaderboardPhoto: false`); an update with `true` is
refused (403), since only the member, or the payer for a child, opts in. The portal
changes it both ways through `changeMemberLeaderboardPhoto` after its manage check
(`areas/portal/household.md`), which refuses `showPhoto: true` from staff too. A change
writes `member.leaderboard_photo_changed` with the old and new value and `changeSource`;
an unchanged value writes no such audit.

`language` is the member's own language: a shipped pack's tag, or null to follow the
gym's. Staff member reads report it, the member page shows it (or **Gym default**) to
staff who can only view the member, and staff with `members.manage` set it through the
member update (`language`, a listed tag or `null`; not on create, where a new member
follows the gym). The portal sets it through `changeMemberLanguage` after its manage
check (`areas/portal/household.md`), and `adoptMemberLanguage` keeps the choice an adult made
with the sign-in page's switcher at the member's first portal read when none is saved. Each change
writes `member.language_changed` with `changeSource` (`staff`, `portal` or `sign_in`) and
no tag, since erasure keeps audit rows and clears the saved language; an unchanged value writes none.
The single-member read also returns `leadLanguage`, the language their lead chose on a public form
(null when none, or once the member is erased): the member page names it as the fallback while none is
saved, and the edit form's gym default option names it always, since clearing the language falls back to it.
A member's language, for a message to them, is their own, else the one their lead
chose on a public form. Where several members share one email address or phone,
`addressLanguage` (`household-recipient.ts`) is the one rule every household notice
follows: the household's payer (a member a payer login is linked to) decides when at
that address, with their language or else the gym's; when no payer is there, a
language is used only if every member at the address has it, else the gym's. A
household that has payer logins, none of them linked to a member (`/join` and
onboarding create them so), has its payer at the household's own address instead:
the one adult there (not erased, 18 or older today in the gym's timezone, a member
with no date of birth counting as an adult); with no adult or several, the
every-member rule stands. It reads only the household's own members.

An email to a household's own billing address follows that single adult's
language (or the gym's, when they chose none), when they are a linked payer or
counted as the payer as above: also an announcement, a class notice, a sign-in
link and an invitation that names no member, which reach the address as some
member's own (`readOneAdultChoices`; the sign-in link `oneAdultChoice`). A link
or invitation that names a member stays in that member's language, and a private
lesson's emails in that of the member they are sent to. An email to members keeps the rule for members at an address when it reaches
several households or a member of another household has the address. A sign-in
link reads only the login's own household, and does so when exactly one of the
login's households bills that address; a login linked to a member still follows
that member. A text to a phone keeps the every-member rule.

`householdRecipient` reports the reader's
`language` with the address: the named member's, else the choice among the members
whose own address is the household's, else null. `householdLanguage` gives billing
notices and signed links the same choice (a billing text first takes the language
of the first member whose own phone it is who has one, in its member order).
`reader-language.ts` picks whose language a message to an address or phone shared
by members is written in (`readReaderLocales`: for an email to a household's billing
address, the one adult's choice above; else the choice among the members who own
it when one of them has a language, else the households' email reader, else the
gym's); booking promotions and staff cancellations read it too. A message that
follows its reader's language renders under
`withLocale(personLocale(language, gym), ...)` (`core/language.ts`); each area's
messages do so as they are translated, and until then they read in English. The portal
invitation email follows the member it names, else (when it names none) the choice
among the household members whose own address it is; when none applies, the gym's.

`sms-recipients.ts` owns notice recipient selection. Call `householdNoticePhones`
or `memberNoticePhones` inside a gym transaction. Results group by `phoneE164`;
`memberIds` and `householdIds` identify whom the notice covers. Pass the separate
`consentMemberIds` and `consentHouseholdIds` as the corresponding IDs to `MemberSms`
so its final consent check uses the actual consent holders. Billing notices use
the consented billing phone first, otherwise consented members at the trimmed,
case-insensitive billing email. For billing notices a phone counts only while its
stored number still normalizes to its E.164 value for the gym's country (the same
test the household read uses), so a billing phone left stale by a country change
falls back to the consenting members. Class notices prefer each member's consented
phone, otherwise their consented billing phone, under the same current-phone test,
so a member phone left stale by a country change falls back to a current consented
billing phone. Only notices consent qualifies;
anonymized members are excluded. A shared parent phone yields one entry naming
all children covered. Delivery must still use `MemberSms` to recheck the current
phone and consent, switch and cap immediately before sending.

Member list search splits on whitespace. Every word must match at least one of
first name, last name or email, ignoring case; literal `%` and `_` stay literal.
The admin members list and the member pickers use this same query. With
`checkInEligible=true` (query strings `true` or `false`; omitted means `false`) it
leaves out erased and Cancelled members before paging, so the total counts only
who can be checked in; frozen, trial, visitor and other statuses stay. The session
dialog's **Check in someone else** picker and the staff booking picker
send it; the Members page does not, and still lists every status.
The member profile puts its tabs directly below the heading, with general details
in the Profile tab and erase/delete actions in a separate final section.

Erasure clears the household billing email when it matches the erased member's
address, ignoring case and surrounding spaces, even if another member remains. A different household
address is preserved, and so is one a remaining member has too, unless the household's contact name is
the erased member's (joining online gives every member the contact's address, as it does the phone) or they hold the
household's payer login and no other payer uses the address (`isPayersOwnAddress`, read before the erasure deletes the
login). A payer login linked to them is theirs. When none of the household's is linked to a member, one is theirs only
when they are the one adult at the address and it alone has their name: joining online creates the login with the
contact's name, and that contact may be a parent who is no member. Another payer uses the address when they sign in with
it or their linked member has it. In every other case (two adults at the address of an unlinked login, a login an
invitation created, which has no name) the address stays, and the form's advice to check the billing email covers it.
Logins' names and addresses are install-wide, so the erasure reads them just before its transaction, on the
authentication pool (`infra/auth/login-identities.ts`), and only compares them; a login linked in between counts as
another payer's. The Stripe customer's email follows (below). Receipts and notices stop for a cleared address until staff
enter a new billing email. A remaining member's own record keeps the address either way. An opt-out or undeliverable
mark on the erased member would otherwise stop counting for the address, so `keepAddressSuppressed` copies each to the
household's remaining members who have it, with a new revision and a `member.email_suppression_kept` audit. An
announcement-only opt-out (`announcement_opt_outs`) is copied to them too, with an audit row of its own
(`after: { announcementOptOut: true }`) and no new revision. `deleteMember`
does the same, since the household keeps its billing email. While another member remains, the household's contact name becomes
`Anonymized household` when it is the erased member's (ignoring case and extra spaces), and its contact
phone goes, with its text consent, when it is theirs (compared as E.164, or by digits when either has no
E.164 form). Joining online gives every member the contact's phone, so a phone a remaining member has too
goes only when the contact name is the erased member's. The `household.pin.cleared` audit says so (`contactNameCleared`, `contactPhoneCleared`). The
household's address stays; the erase form asks staff to review the household.

`createMembersService` implements staff member, household, tag, medical-note and
anonymization operations. Mutations compare revisions and audit their action and
target in the same gym transaction. Audits deliberately omit personal details,
medical notes and credentials so anonymization does not leave copies in the
append-only log. Normal member projections exclude medical notes and check-in
credentials. Medical writes require both `members.manage` and `medical.read`.
Staff notes (`members.staff_notes`, at most 5,000 characters) are general notes only staff
see: `GET /api/members/{memberId}/staff-notes` needs `members.read` and `PATCH` needs
`members.manage` and the notes' `revision`; blank text clears them. Both refuse a coach or
front desk user (403, reason `own_staff_notes`) on a member their portal login or staff
profile is linked to. With a payer login linked to no member (its state until an owner or
admin chooses one) and no staff profile linked in that household, they are refused
every member of it except a recorded child who is neither its only member nor has the
login's address as their email. The rule is in `staff-notes.ts`. Gym data access can't
read a sign-in address, so when a child's notes depend on it `withLoginAddress` runs the work
again in one of the auth module's transactions (`withLoginEmail`), which reads the address each
time the rule is asked: `createMember` and `updateMember` ask it under the household's lock.
Front desk can't remove their own login
(403, reason `own_login`), nor make a change that would open such notes to them: a child's
birth date (403, reason `own_birth_date`), another email for that child, or a second member
in their household (403, reason `opens_own_notes`). A coach's or front desk user's change of their
own sign-in email away from that child's is refused with the same reason, also while the child is
the household's only member (`refuseAddressOpeningNotes`, which the account routes run). Locks
between logins and households: a write that holds a household takes the acting login next, through
its audit row's reference, while accepting a portal invitation holds the login and waits for the
household. So the address change, which holds the login, takes the household's lock only when it is
free (`lockWithoutWaiting`); otherwise it rolls back, waits for the household holding nothing, and
starts over (`restartWhileBusy`). Owners and admins are never refused. The service takes the reader as
an argument, so a new caller has to say who is asking. They have their own
projection like medical notes, so no roster, portal, kiosk, display or public read
returns them, and their audit (`member.staff_notes.updated`) leaves the text out.
`birthdaysOn(gymId, date)` lists the active members whose birthday is a gym-local
date (`birthdays.ts`: a 29 February birthday counts on 28 February in other years,
the day of birth itself doesn't), at most 100 by name with the full count, each with
the age the birthday marks; the dashboard's birthdays widget reads it.
Changing a household's family discount, or creating a household with one, also
requires `plans.manage` (the routes pass it as `mayChangeDiscount`), and the
`household.billing.updated` audit holds the billing day, discount and collection before and after.

A household's `collection` (in its billing settings, under `households.manage`) is
`automatic` (the default: the billing run charges its saved card) or `manual` (**Pays
at the gym**: the daily run, retries and assignment collection never charge it, and staff
record each payment; a staff charge still uses its saved card). `POST /api/households`
takes it optionally; the billing settings save always sends it, and a
`PATCH /api/households/{householdId}/billing-settings` without it keeps the stored value.

SMS consent belongs to `phone_e164`. Staff, portal and people-import phone edits
use `smsPhoneChange` in `member-write.ts`. Reformatting the same normalized number
keeps consent. An edit to a different or invalid number clears consent and writes
the consent audits in the same transaction, followed by one
`member.sms_number_changed` / `household.sms_number_changed` audit holding only
the change source (`auditSmsCleared`). Join normalizes the new phone and records
only explicit choices. Consent writes check the revision. Repeating a choice
leaves the revision and audit history unchanged when the normalized number still
matches. A withdrawal refreshes a stale normalized number and clears all consent
stored against it, even if the requested choice is already off. A withdrawal
with no stored consent leaves the record unchanged. When a household grants
notices on a different normalized number with existing consent, it writes three
audit entries with the same time: the old consent clearing, the number change,
then the fresh grant from empty consent. All three commit with the new number and consent in a single
revision. Staff, portal and
join read the gym's country only when at least one phone needs it for national
parsing.

Staff can set a member's status, and that edit stands until their next membership
change. Assignment, any staff edit of a membership (such as its discount, due date
or plan), activation, freeze, resume and cancellation (including the daily
trial-end and resume-date job) then derive it: any active membership wins,
then any trial, then any frozen membership, then cancelled if all are cancelled
and at least one ever left pending (read from membership audit history).
Pending-only live memberships, or no memberships at all, leave the staff-set
status unchanged. Cancelling memberships that never left pending also preserves
it, including an abandoned join's prospects. This preserves prospect, visitor
and pack-only members. Imported memberships use the same rule, so an active
membership overrides an omitted or cancelled status in the people file. A
member with all memberships cancelled after a trial or activation is cancelled
even with pack credits left and must go to the front desk to check in. See the
[membership lifecycle](../billing/memberships.README.md#member-status) for audit
and transaction details.

Anonymization erases a member's personal data on request; ordinary off-boarding sets
the status to `cancelled` instead. It keeps member, household, invoice and attendance
identifiers. It
clears the member's contact details, birth date, emergency contacts, medical
notes, staff notes, own language, photo and check-in hash, clears the notes, certificate numbers and credential override reasons on its promotion history (ranks
and dates stay, and each revision advances), clears the credential override reasons on its visits, deletes its credential
records and those on its linked staff profiles with their proof files, deletes the public request IDs it was made under (`public_requests`, so a
repeated public request makes a new person), clears its lead's lost reason and language and deletes its lead contact rows
(the lead row stays for aggregate history), clears the reasons on its class credit adjustments and private lesson credit removals (the credit ledger rows stay), clears the commitment override reason on its memberships, deletes the member's signed waivers and their signature images,
removes tag and member-login links, revokes
member-specific signed links, cancels the member's memberships (in the same
transaction, so an erased member is never billed again; any plan switch scheduled
on them is dropped), and clears the household
PIN. When the household
keeps other members and has a Stripe Customer, the erasure
queues `members.erasure.clear_billing_email` in that transaction (key
`clear-billing-email:<erasure audit ID>`, 12 attempts) when the member's address or the household's contact name or phone
goes. The address goes from Stripe unless it stays the household's billing email (the rule above); one staff had already replaced
goes from the customer whoever else has it. It stays on the saved methods while another member of the household who isn't
erased has it, compared trimmed and lowercased (joining online gives every member the contact's address): a
pre-authorized debit account, which must keep an email, would otherwise be retired and its automatic payments stop. This
applies only to an address that wasn't the household's billing email at the erasure (replaced, or removed), which the job's
payload says (`addressReplaced`), and that isn't the erased person's own. It is theirs when they hold the household's payer
login and no other payer uses it, or when the contact name is theirs and nothing says the address may be another's. It may
be when a member who stays has that name too (a child named after a parent), when the erased member's birth date makes
them a minor (the contact need not be a member; an unknown birth date counts as an adult's), or when a payer login that
isn't linked to them uses it (it signs in with it, or its linked member stays and has it). The erasure judges this and the
payload says so (`erasedOwnAddress`). Who still has the address is judged when the job runs. With no such member, for the
erased person's own address, and for one that was the billing email, it goes from everywhere, whatever staff enter before
the job runs. So does the address of a job queued without `addressReplaced`; one queued before payloads had
`erasedOwnAddress` keeps it for a member who has it. An address kept this way isn't cleared later, when no member of the
household has it any more (their email changed, or they were deleted or moved): it stays at Stripe until the whole
household is erased, or a member is given the address again and then erased.
The contact name and phone go when the erasure cleared the household's own. The household audit carries
`after.billingEmailCleared: true` whenever erasure clears its email, including the
last member's erasure.
The job carries the household, customer and erasure audit IDs, every unrevoked card's
processor ID, and a versioned HMAC of the trimmed, lowercased erased address rather
than its plaintext (neither when no address goes). `nameDigest` and `phoneDigests` name the cleared contact name and
phone the same way, with the gym's `country` to read a national number at Stripe. `billingEmailSecret` receives `AUTH_SECRET` through `configureMembers`;
the payments helper derives a separate key with HKDF. The secret is never queued.
The digest remains personal data and lives only in the retry
queue, under its normal retention; it is never added to the audit or logs.
Before calling Stripe the job checks that exactly this household still links the
customer. Entering a new local billing email does not prevent clearing the old
copy at Stripe. The payments
adapter checks gym and household metadata and card ownership before any write,
then clears only matching customer and card emails (no method is written while the saved methods are kept,
`keepSavedMethods`), and the customer's name and phone when they match. Card names,
other contact fields, payment history and the card attachment stay intact. A retry rereads the fields
and preserves any replacement. A name or number Stripe holds in another form than the household did doesn't match and
stays, which is why the erase form asks staff to review the household. As with other provider operations, the
link check and external call cannot be one transaction; an external edit during
the call cannot be made atomic with erasure. `configureMembers` accepts the
gym-scoped `clearBillingEmail(gymId, customerId, options)` callback backed by
`Payments.clearCustomerEmail`; an absent callback or HMAC secret fails the job so it retries.
Already queued jobs with an unkeyed digest and one card ID still drain. The callback
returns whether anything matched, which of the job's bank accounts hold the
placeholder email `erased-member@example.com` (a bank account Stripe won't leave
without an email: a pre-authorized debit account, or a US bank account if Stripe
refuses a blank email there), and which methods it couldn't write (the provider still
writes the others). A card holding the placeholder is never reported. A bank account holding the placeholder has no notice address left for
the household's debits, so the job retires each one in one transaction: it locks the
household, revokes the household's unrevoked row (no longer the default), writes
`billing.card.revoked` with `reason: 'notice_email_erased'` (and the erasure ID, when
the payload has one), and queues a plain
`billing.payments.detach` (no `redactBillingDetails`: the name may be a surviving
payer's) under `detach:<row ID>`. A card or other method holding the same address is
never retired. No new charge attempt selects a retired account; a charge the billing
runner already created and released from its final eligibility check before the
revocation committed can still confirm once. Retiring
its default leaves it with no active default, and its charges skip as `no_saved_card`
while that is true. A member can set up a new method, staff can select an active
method on file, or a finishing card import can promote one even if it adds no new
methods. Retiring a non-default account keeps the household's default. A
retry finds the rows revoked and changes nothing. The outcome audit below commits in
the same transaction as the retirements. When a method couldn't be written, the job
still commits the retirements, writes no outcome audit and fails with `Billing email
erasure incomplete`, so it retries. The job needs the erasure job queue
(`jobs`) and fails without it. A matching provider clear writes
`members.erasure.billing_email_cleared` with customer and erasure IDs only, as does a
run that finds one of the job's bank accounts already holding the placeholder (the
recovery of a run that rolled back after its provider writes), and so does a run that
finds nothing left to clear after this erasure already retired one of the household's
bank accounts (its revocation names the erasure, so a clear that succeeded before an
incomplete run is still recorded once after the account's detach has run); a no-match
run writes `members.erasure.billing_email_no_match` and leaves its marker unresolved.
Each outcome audit is written once per erasure ID: a run whose erasure already has its
cleared or skipped audit writes nothing and makes no provider call, and a repeated
no-match writes no second one. Overlapping attempts of one erasure (a reclaimed job
lease, say) take a transaction-scoped advisory lock on the erasure ID before
rereading its outcomes, on both the skip and the provider-result path, so the skip is
written only while the erasure has no outcome, even when the household row is gone. A
legacy payload without an erasure ID writes its outcome on each run.
The job itself completed, so the sweep never runs it again; the marker resolves as
`members.erasure.billing_email_job_missing` once retention removes the job.
A failure writes no completion audit. A skipped reassigned customer writes
`members.erasure.billing_email_skipped_linked`, resolving its marker. The erasure also writes the ID-only
`members.erasure.billing_email_queued` marker, and records the clear in `erasure_billing_email_clears` (below), where
each outcome, the retired method and every reset and abandonment are recorded too. The daily `members.erasure.redact_earlier`
sweep reads those rows and uses the queue's `JobRecovery` API to reset exhausted email
clear jobs, retaining their payload and key. Completed clears are excluded. Resets wait
1, 2, 4 and 8 days after each final failure, with a maximum of four resets recorded as
`members.erasure.billing_email_reset`. An exhausted job at that cap writes
`members.erasure.billing_email_abandoned`, logs an error with identifiers only, and is given up. Markers whose jobs
retention removed resolve with `members.erasure.billing_email_job_missing`, without
claiming that any email was cleared. Health's Erased customers in Stripe tile lists both kinds (`clearsToCheck`) while
nothing settled them and the household has the Stripe customer the clear was queued for, which its row stores
(`stripe_customer_id`), also when it was unlinked and linked again. A clear queued before the row stored it counts for the
household's customer while no customer generation in `stripe_customer_creations` is newer than the erasure. While Stripe
is disconnected the tile lists every other unsettled clear too, as waiting. The sweep resets an abandoned clear's failed job again seven days
after each final failure (`retryGivenUpClears`, audited as `members.erasure.billing_email_retried` on the marker); one
whose job is gone can't be retried, since only the job held its digests, and waits for staff's confirmation. The sweep pages outstanding markers 200 at a time
and resets at most 200 jobs per gym per run; it uses the queue's `failedJobs`,
`retryFailed` and `existingJobs` recovery methods. No digest or secret enters these audits.

The queued payload also carries `keyId`, a 16-hex-character ID of the key its digest was
made with (`billingEmailKeyId`, derived from the same key as the digest; it reveals
neither the secret nor an address). After the HMAC secret changes, the digest matches
nothing, so a bank account already holding the placeholder could otherwise certify an
erasure while another method still holds the address. A run whose customer is no longer
linked to the household is skipped first, whatever the key: it writes
`members.erasure.billing_email_skipped_linked` as above. Otherwise, a run whose `keyId`
differs from the current secret's makes no provider call and writes nothing (no outcome audit, no
retirement): it logs `members.erasure.billing_email_key_changed` at error with the gym,
household and erasure IDs only and fails with `Billing email erasure key changed`, so
the job retries and the sweep resets it as above until it is abandoned. Restoring the
earlier secret lets the next retry finish as usual. A payload without `keyId`, queued
before the payload carried one, runs under the current secret as before.

When the household
has no remaining identifiable members, its contact details and remaining portal
and signed-link access are also removed. Other household members remain intact.
Erasure cancels booked and waitlisted places in sessions that haven't started,
under each session's row lock, clears their waitlist positions without
renumbering others, and unlinks staff profiles from the erased member, advancing their revisions so an open form cannot restore the link. Bookings
for sessions that have started stay as history. For a household's last member it
also revokes active cards, clears the local Stripe customer ID and holds open and
past-due invoices for review. It records `billing.invoice.held` with reason
`household_anonymized` for each, including invoices already held, so unpaid join
cleanup keeps the join regardless of whether the runner held its invoice first.
An invoice whose bank debit is still processing is locked but not held: a debit that fails later
holds it then (`holdErasedDebit`, `../billing/transitions/README.md`). That check orders the erasure against
the household's joins and the debit's start, so `anonymized_at` comes from the database's clock, as
`household_joined_at` does. The column's default sets that for a new member, inserted under the household's
lock; a write that changes a member's `household_id` must set it again (`databaseClock`) under both
households' locks. No service moves a member today.
For each held invoice that stores a Checkout session it queues
`members.erasure.release_checkout` (key
`release-checkout:<household erasure audit ID>:<invoice ID>`, 12 attempts, no
delay), which expires that session at Stripe and clears it from the invoice as
recording a cash payment does, unless by then the invoice stores another session
or can't be paid; the invoice stays held. A release that fails (Stripe is
unreachable or refuses the key) is tried again after a growing delay of at most an
hour, using no attempts, for 24 hours after the erasure (the payload's
`erasedAt`), logged each time as `members.erasure.release_checkout_deferred`.
From then on a failure counts as an attempt, so the job ends up failed. A session
that was paid is never cleared this way: with the household's customer link gone
the payment can't be recorded, so it waits for staff on the invoice
(`../billing/transitions/README.md`, "A completed Checkout that can't be recorded") and
the job is done. A job queued without
`erasedAt` uses its attempts from the first failure.
`eraseMember` takes the job queue and the gym's
timezone as a required argument and inserts every cleanup job in the erasure
transaction, so the erasure and its jobs commit or roll back together:
`billing.payments.detach` for each card it revoked (key `detach:<card ID>`,
12 attempts, a one-minute delay; its payload carries the cleared customer ID as
`customerId` when the household had one), `members.erasure.release_files` for the photo and signature images
it released (key `release:<member ID>`, 12 attempts, a one-minute delay), and,
when it cleared a customer ID, `members.erasure.redact_customer` carrying that ID
(key `redact:<household erasure audit ID>`, 12 attempts, a one-minute delay). It returns `files`,
`revokedCards` and `erasedCustomerId` (the cleared Stripe customer ID) for an
immediate attempt after commit. The runtime passes the billing detach callback,
the customer redaction callback (`Payments.redactCustomer`), the billing email callback (`Payments.clearCustomerEmail`), the
Checkout release callback (the payment service's `releaseStoredCheckout`, as the system), file storage and the
job queue (required) through `configureMembers`; without a queue the erasure route
refuses with `unavailable` before changing anything. After commit the route
detaches each card, redacts the customer and marks the files deleted, each attempt
logged on failure (identifiers and safe error classifications, never message text)
and left to its job. While Stripe is disconnected, the detach, redaction and billing email jobs wait
for a key without using up their attempts (`untilStripeConnected` in
`areas/settings/stripe-disconnected.ts`), and Health lists the customers of the last two as waiting; a gym that never
saved a key fails them as any error does.
An immediate detach that Stripe refuses because the customer has no
gym tag (recognised by its `PaymentObjectUntagged` class, when a people CSV linked it) is
instead logged at info as `members.erasure.detach_deferred` (identifiers only) and left to
its job, which adopts the customer or fails with the job's error. Any other immediate
detach failure is logged as `members.erasure.detach_failed` at error with its safe
classification, and is also left to its job. A card whose own customer was deleted at
Stripe (`PaymentMethodCustomerDeleted`) counts as detached, since Stripe can no longer
charge it for the deleted customer: the immediate attempt records it as for a detach that
succeeded, with no failure log, and its job, when it runs, logs
`billing.card.detach_customer_deleted` at info and writes no second audit. The card's
billing details at Stripe stay as they are; the deleted customer no longer reaches them.
A card whose immediate detach succeeds gets its one
`billing.card.detached` audit (system actor) at once, so the card list shows it removed
from Stripe before the job runs; a failure to write that audit is logged as
`members.erasure.detach_record_failed` and the card stays pending until its job
records it. Then it promotes the
waitlist of each session the erasure freed a place in, logging a session whose
promotion fails (`members.erasure.promotion_failed`) and going on with the rest.
The existing `bookings.recover` sweep retries failed waitlist promotions every
five minutes for upcoming scheduled sessions, subject to the cancellation cutoff.
Last, it cancels each of the member's private lessons that starts later and is held
or confirmed, as the gym's cancellation by the erasing staff member
(`cancelForErasedMember` in `areas/privates/erasure.ts`): the credit comes back, an
unpaid invoice is voided or a paid one refunded, and no email goes to the erased
member. This is a head start: the erasure's transaction queues one
`privates.erasure.cancel` job per such lesson, keyed by booking, which runs the same
cancellation a minute later and does nothing for one already cancelled. A lesson
whose head start fails is logged (`members.erasure.private_cancel_failed`,
identifiers only), the others go on, and its job tries again.
The request succeeds once the erasure commits. The release job checks that every
key carries the job's gym prefix and retries a storage failure; marking a file
deleted again is harmless. The
`household.anonymized` audit event records the cleared customer ID. The Stripe
Customer is kept for the books: its name
becomes `Erased member` and its email, phone, address, shipping details, description, individual and business names and invoice
custom fields are cleared and its tax IDs deleted. Customer redaction also lists and clears
the billing name, email, phone and address of every attached card, including cards
added in the provider dashboard and previously revoked cards still awaiting detach.
It paginates and leaves the cards attached. The detach jobs carry `redactBillingDetails: true`, so each card's billing
name, email, phone and address are cleared before the card is detached (Stripe updates only an attached card). A method Stripe
won't leave without a billing name or email (a pre-authorized debit account) gets the name `Erased member` and the email
`erased-member@example.com` instead, in both the customer redaction and the detach. A failed attempt
is logged with identifiers only and the erasure still succeeds, since its committed job retries it.

The erasure cleanup keeps its state in three gym-scoped tables (`packages/db/src/schema/erasure.ts`, forced row-level
security), never in audit rows: the audits named below are still written beside each change, as history only.
`erasure_customer_redactions` holds, under the erasure's ID (its `household.anonymized` audit's), each last-member
erasure that cleared a Stripe customer, with the customer ID, when a job's redaction of it succeeded, and when the
household's link moved on (an unlink, or a later erasure of the household). The customer ID is kept until the
customer is redacted: the daily check drops it once no redaction job for it and no `billing.payments.detach` job for a
revoked method of its household is pending or running (a detach queued before the erasure finds its customer through the
ID), leaving the row's identifiers and times. A detach that failed for good also keeps the ID, while the queue
keeps the job (90 days from that failure) and the card has no `billing.card.detached` audit, so staff's retry of the
card removal can still find the customer; the ID goes at the next daily check once the card is removed. A redaction that
failed for good keeps nothing, and once the household's link moved on no detach does. The billing email clears queued for
that customer before the redaction lose its ID with it, unless their household has the customer again; one still open is
recorded as skipped (with its audit), since the redaction removed what it would have. A clear queued after the redaction,
by a household that reused the customer, keeps its ID and stays open. A run reads at most 1,000
redacted erasures that still keep an ID, oldest first, 200 at a time and past those it keeps.
`erasure_redaction_jobs` holds each job the daily check queued (its marker), with its key, how it
ended, what released it (a linked skip, or the retry of one given up) and its resets; `erasure_billing_email_clears` each billing email clear an
erasure queued, with the customer it is for, its outcomes, abandonment, retired method and resets. An upgrade fills all three from the audit
rows the cleanup read before. An earlier release that runs after that upgrade (a rollback) writes only the audit rows;
once the install upgrades again, the audit catch-up (`erasure.catchup.ts`, `areas/health/README.md`) adds what they say
before the daily check reads the tables. It adds missing rows and fills in missing times, a job's end, newer linked
skip and larger reset count, and never writes a customer ID to a row that exists, so a dropped one stays dropped.

An earlier release also leaves what it doesn't know when it erases a member, who can't be erased again: the reasons on
their removed private lesson credits, the language saved on them and on their lead, their public request record
(`public_requests`), and the credential override reasons on their visits and promotions. The audit catch-up reads `member.anonymized` audits and, for each member they name who is erased
now, blanks those reasons (the `erasure` step, leaving the entries' credits and dates), clears both languages and deletes
that record (the `erased_member_languages` step, with a mark of its own, so an install whose `erasure` step already read
past those audits before it cleared languages still clears them), and clears those override reasons (the
`erased_override_reasons` step, with its own mark for the same reason).

Customers erased before the redaction covered every field are handled by `members.erasure.redact_earlier`, a daily job
(`erasure-redaction.ts`): per gym it reads the pending redactions above and queues one
`members.erasure.redact_customer` job per erasure under the stable key `redact-earlier:<erasure ID>` (its payload
names the customer, the same erasure and the job's marker), with a marker (a row in `erasure_redaction_jobs` and a
`members.erasure.redaction_queued` audit, both under the same ID) naming the erasure (committed with its job), so a rerun queues nothing new even after the queue prunes
finished jobs, and a customer erased, reused for another household and erased again is queued again. An erasure whose
customer a redaction succeeded for afterwards (recorded by `guardRedaction`, with a `members.erasure.customer_redacted`
audit) needs none, so the check queues an erasure whose own job ran out of attempts or never redacted. It reads only the
gym's own rows (row-level security), selects and limits in SQL (`erasure-redaction.query.ts`, at most 200 erasures per run; the
next run continues), and needs no start-up wiring. It skips a customer that a household of the gym links today (the gym
reused it). The same daily run resets an exhausted `redact-earlier:<erasure>` job through the queue's recovery API after
1, 2, 4 and 8 days from its final failure, at most four times per `redaction_queued` marker, each reset audited as
`members.erasure.customer_redaction_reset` on the marker; the next exhausted failure after the fourth is audited as
`members.erasure.customer_redaction_abandoned` and logged as an error with identifiers only (never the customer ID), and
that marker is never selected again, nor one that can no longer settle: its customer was redacted after it, its own job
skipped its customer as linked (`members.erasure.customer_redaction_skipped` with `reason: 'linked'`, on the marker), a
redaction with no marker (the erasure's own attempt or job, or a daily check job queued before its payload named the
erasure) skipped its customer as linked after it (the same audit on
the gym, with the customer ID, settling every earlier marker for the customer), or its job is gone from the queue (the
same audit with `reason: 'missing_job'` on the marker, written by the run that finds it gone). Seven days after a marker
is given up (abandoned, or its job gone), while its erasure is still unredacted, a run audits
`members.erasure.customer_redaction_retried` on it and releases it, so the erasure is queued again with a new marker,
whose key names that audit, and four resets of its own. Until a redaction succeeds, Health's Erased customers in Stripe tile
names the customer (`unredactedCustomers`), unless a household links it; while Stripe is disconnected it names every
unredacted erasure's customer, since the job waits for a key and is never given up. Staff who deleted the customer in Stripe
themselves can confirm it there (`confirmErasedCustomer`), which records the redaction as a successful run does and audits
`members.erasure.customer_confirmed`; for a household's listed clears it records them as cleared. It settles only what the
gym's tile lists, and nothing retries it afterwards: a job that waited for a key ends without calling Stripe
(`customerSettled`, read by `guardRedaction`, or the clear's recorded outcome). Another daily check job's
linked skip settles only that job's marker, so an exhausted marker for the same customer is still reset, and redacts
the customer once no household links it. A linked skip on a marker settles it for the reset sweep for good: once a
household lets the customer go without an erasure, an erasure whose marker its own job's skip settled is queued again,
with a new marker whose `after.key` names the new job's key, `redact-earlier:<erasure audit ID>:<skip audit ID>` (the
first job keeps its key), and the settled marker's exhausted job is left, so one job redacts the customer. Each job's linked
skip settles the marker its payload names; one queued before payloads named their marker settles its erasure's newest
marker. A daily check job whose payload doesn't name its erasure (queued before payloads did) skips on the gym instead;
after an unlink, a gym-wide linked skip written at or after a marker naming the erasure counts as that marker's own, so
the erasure is queued again under that skip's ID, and the reset sweep then leaves that marker's exhausted job (a
linked skip settles the marker it is on, and a gym-wide one the markers written before it, for the reset sweep whether
or not a household still links the customer), so one job redacts the customer. Any other marker whose job failed is
still reset up to the cap. The check queues an erasure, the first time or again this way, only while no
`members.erasure.redact_customer` job for its customer is still pending or running (the queue's `unfinishedJobs`, asked
for every marker's key and every erasure's own `redact:<erasure audit ID>` of that customer, including a redacted
erasure that still keeps the ID), and only while no redaction of its customer was recorded at or after it, read after that check; an erasure left waiting keeps no place in
the run's 200, which reads on past it, asking for the waiting jobs of a page of up to 200 erasures at once. The reset
sweep likewise leaves an exhausted job while another job for its
customer is pending or running, so one job redacts the customer; a job queued between the check and the queuing
(another erasure of the customer while the run goes through that page) can still redact it a second time, which the
provider accepts. A job
that has used its four resets waits the same way, and also while another of the check's jobs for its customer has failed
with resets left: the sweep writes no abandon audit and no error for it, logs
`members.erasure.customer_redaction_abandon_deferred` at info with the gym, household, erasure and job IDs only (once
per run while the other job holds it back), and a later run with no such job abandons the marker, unless a redaction
of the customer or a skip has settled it by then.
`guardRedaction(redact, { clock, scope })` wraps the provider redaction: it checks again when the redaction runs,
skipping, logging (`members.erasure.redaction_skipped_linked`) and auditing (the linked skip above) a customer a
household links by then, and records and audits a redaction that succeeds. The erase route's immediate attempt
(`immediate: true`) redacts without recording it: details can still reach the customer just after it (a card saved on a
setup page left open), so the erasure stays due until its own job redacts once more, a minute later, and records it. If
that job fails for good, the daily check queues the erasure as above. A job ends without a call only when every erasure of
the customer is recorded as redacted, by another job or by a staff confirmation. The guard also checks after the provider call and logs an
error, `members.erasure.redaction_relinked`, if a household linked the customer during that call; the external call and
a local link cannot be atomic. Redaction is idempotent, so a repeat is harmless.
Unused households can be deleted; referenced households return a conflict.

Deleting a member (`deleteMember`, `DELETE /api/members/{memberId}`, `members.delete`: owners and admins) is for a
member added by mistake, such as a duplicate, a typo or a test. It is allowed until the member has billing records and
refused after that with a conflict whose `details.reason` is `billing_records` (`memberDeleteBlockedReason`); Cancel
(the `cancelled` status) or erasure applies then. The billing records are: a pack purchase or any class credit ledger
entry for the member; a membership that has been invoiced (an invoice line references it) or has a discount applied;
and, when the member is the household's last, any invoice of the household (so any payment, payment attempt or refund),
any saved card on it (revoked ones too), any record of a bank method it never saved (revoked or skipped) or a Stripe
customer ID. A household's card, customer and invoices don't block
deleting a member while another member stays in the household, since they stay with it. Everything else goes with the
member in one transaction: memberships that were never invoiced, attendance and bookings, the check-in code, rank
history and promotion notes, signed waivers, tag links, the lead and its contacts, announcement recipients and opt-outs
(the delivery records lose their address digests, as on erasure), their own login and member links. A payer login that names
them stays while someone who isn't erased remains in the household, and names nobody from then on (audit
`household_user.member_changed`); an erasure removes it, since it is the erased person's. A payer login that names
nobody (as `/join` creates it) stays through either while others remain. It may be an erased person's own, so the profile
of an erased member tells staff with `portal_access.manage` when the household has one made before the erasure
(`ErasedLoginNotice` in the web app, which reads `GET /api/households/{householdId}/users`); nothing is removed for them
(`docs/security-model.md`, Erasure). A staff profile
linked to the member is unlinked and its revision advances, after the oldest linked profile takes the member's credential
records of a type staff hold (`keepStaffCredentials` in `areas/credentials`; the member's other records go with them). With the household's last member the household goes too, with its portal logins,
signed links (with the Checkout session rows each started), Stripe customer link rows (a customer a test-to-live switch cleared; one still linked refuses the
delete) and Stripe customer creation state. The household is locked first, then the links the delete removes, the member (`FOR UPDATE`) and the member's memberships, before
the checks, so a charge, sale or card that starts at the same moment either commits first and the delete is refused,
or waits and then fails its own reference to the deleted rows. Bookings, check-ins, tags, promotions, pack sales
and staff profile links report a conflicting reference as 409 and log the constraint name. In bookings, tags, promotions,
pack sales and staff profile links a member
visible before waiting for its lock but deleted meanwhile also produces 409; a check-in that waited answers 404, as for
a member that is gone. A missing or foreign-gym member still produces 404. A delete that loses such a race answers with a conflict and logs
`members.delete.foreign_key` for a failed foreign key. The delete test checks the database's foreign-key catalog by name,
so adding a reference to members, households, memberships or signed links requires an explicit cleanup or refusal decision.
Upcoming places are freed under each session's row lock and the route promotes their waitlists after commit. A
delete removes bookings without cancellation audits; erasure cancels and audits the bookings it retains.
An erasure locks the household, then its unrevoked signed links by ID, then the member, and a last member's erasure holds
the unpaid invoices at the end: links come before the member, as signing a waiver link locks them, and before invoices, as
Checkout and voiding an invoice do. While it holds the household it never waits for a link, the member or an invoice,
since others lock one of those first and then the household: a staff pay link or a bank account's removal the invoice, a
new waiver link the member, an onboarding claim its link. When another transaction holds one, the erasure rolls back,
waits for it while holding nothing, and starts over, up to three times (`erasure-locks.ts`), so it also revokes a link
created meanwhile. If one is still busy it answers 409 with reason `member_busy`, and nothing is erased. A delete takes its
links and the member the same way, with the same conflict and nothing deleted, so a link created meanwhile goes with the member.
The release of the photo and signature images commits with the delete as a `members.erasure.release_files` job (key
`release-deleted:<member ID>`), so the route needs the job queue like erasure does, and the route marks the files
deleted after commit as a head start. The `member.deleted` and `household.deleted` audit events carry IDs only.

An erasure and a deletion each queue `members.erasure.remove_logins` in their own transaction (keys
`remove-logins:<member ID>` and `remove-deleted-logins:<member ID>`, 12 attempts), with the IDs of the logins whose
household links they removed. `createErasedLoginCleanup` (`infra/auth/erased-login-cleanup.ts`) does the work on the auth
pool: it revokes the member's pending portal invitations, or with the last member every invitation and onboarding claim
hold the household had at the erasure, then removes each unlinked or invited login that no gym uses any more
(`docs/security-model.md`, Erasure). The job queues itself again (`remove-logins-after:<job ID>`) when the cleanup
answers with logins to look at next: at once to name the invited ones, or later for a login an invitation still keeps
or one it just blanked. If the gym is deleted first, the deletion hands what is left to the install's
`auth.erased_logins.remove` job (`infra/auth/README.md`). Until it runs an invitation for a deleted
or erased member, or for a deleted household, is refused when accepted. A payer
target also requires at least one member without `anonymizedAt`, checked with an
indexed existence query while holding the household lock. A payer invitation for
a household whose last member was erased therefore fails even if revocation failed.
Tests can replace the cleanup through the `removeLogins` option of `createErasureJobs`; production needs no extra runtime wiring.

An erasure keeps a payer login that names no member while others remain, so revoking one in a household with an erased
member queues the same job for its sign-in (`household-users.ts`, key `remove-revoked-logins:<login ID>`), in the revoke's
transaction. Any other revoke removes the household link only. The revoke locks the household first, so it waits for an
erasure under way and sees its member as erased. Its payload names an erased member and never the household's last, so
the job's invitation step revokes only what that member's erasure does.

Delivery cleanup clears the member's own announcement and cancellation digests, shared-address announcement digests
for announcements they were a recipient of, and shared-address cancellation digests. SQL computes the sender's exact
JSON/sha256 digest once per known announcement and updates through the command-digest
index; cancellation notices retain their indexed delivery key range update. No
notice history is loaded into JavaScript.

`hashHouseholdPin` and `verifyHouseholdPin` take the per-gym secret, gym ID,
household ID and the PIN. They preserve leading zeros, use a domain-separated
HMAC, and compare hashes in constant time. The secret comes from the injected
`pinSecret(gymId)`; the runtime passes `createGymKeyResolver`
(`areas/settings/gym-keys.ts`), which decrypts the gym's random 32-byte key from
`gyms.qr_key_encrypted`. That key is restored with the gym, so PINs survive a restore,
and the separate HMAC domain keeps PIN hashes unrelated to check-in codes. The resolver
runs before the mutation transaction opens. A missing or short key fails closed.

Household responses carry `pinSet`, whether a PIN is set, computed in SQL from
`pin_hash is not null`; no response, log or audit carries the PIN or its hash.
The profile's household panel shows it, and offers **Clear PIN** only when a PIN
is set. Since each hash is bound to its household, `PUT /api/households/{id}/pin`
finds a shared PIN by verifying the new PIN against every other household of the
gym that has one (one HMAC each, inside the same transaction). It still saves the
PIN and answers `sharedPin: true`, never naming the other household, so the panel
can warn that members with similar names may not be able to check in by name and
PIN (the kiosk refuses a name and PIN that match two households). Clearing a PIN
answers `sharedPin: false`. Setting or clearing a PIN also clears the kiosk's
wrong-PIN count, its time and the lock for the household (`pin_failed_count`,
`pin_failed_at`, `pin_locked_until`; `areas/kiosk/standing/README.md`).
`GET /api/households/{id}/pin-lock` (`households.manage`) answers `lockedUntil`, the
lock's end while it is in force and otherwise null, and nothing else; the panel's PIN
form shows it as a warning with **Clear lock** when a PIN is set, and a lock read that
fails shows nothing. An open panel reads a shown lock at least every 30 seconds, or up to
32 seconds apart when the lock's end follows a read within 2 seconds. At the
lock's end by the staff device's clock it hides the warning and reads the lock again;
while the server still answers the same end (that clock runs ahead) it shows the
warning again and reads the lock 2 seconds later and then every 30 seconds. No other
read hides the warning while it is in flight or when it fails: the warning goes when a
read answers no lock, within 32 seconds of the server lifting it whichever way the
device clock is off, as long as reads succeed.
`POST /api/households/{id}/pin-lock/clear` (`households.manage`,
with the household's `revision`) starts the count again and lifts the lock, also when
nothing was locked, advances the revision and writes `household.pin_lock.cleared`
(`before.lockedUntil`, the stored end or null). No household response carries the
count, its time or the lock.

Photos are resized to at most 512 pixels on the client and re-encoded as JPEG
pixels, dropping source metadata. The server bounds the request, accepts only
JPEG/PNG/WebP signatures, and stores at most 512 KiB through an injected
`(gymId) => Promise<Uploads>`. Keys are immutable and scoped to both gym and
member. Reads require member-read staff access and use private, uncached binary
responses. Uploads happen outside transactions; attaching a photo compares the
member revision and writes `member.photo.updated` with the change's source
(`changeSource: 'staff'`, or `'portal'` when a member sets it from the portal,
`areas/portal/household.md`); the photo service's `remove`, which the portal
uses, clears it the same way with `member.photo.removed`. Staff remove a photo
through the profile update (`photoKey: null`), audited as `member.updated`. Replaced, removed and anonymized photos are marked for deferred
deletion. Storage failures after a database commit are repaired by the cleanup
job; already completed database changes remain committed.
If attachment fails, cleanup errors are logged and the original save error reaches
the caller, including a revision conflict that asks staff to reload.

`createMemberPhotoJobs` reconciles uploads left by failed or interrupted requests.
Before retiring an unreferenced key it locks the member and advances its revision,
invalidating an unfinished attachment's compare-and-set. The one-hour age filter
avoids interrupting normal uploads; correctness comes from this revision change.
Actual deletion remains the storage subsystem's backup-aware sweep.

## Composition

The runtime calls `configureMembers({ pinSecret, uploadsFor, clock, detachCard, redactCustomer, clearBillingEmail, releaseCheckout, billingEmailSecret, jobs })` and registers
`createMemberPhotoJobs(uploadsFor)` with the worker, using its gym-scoped uploads
resolver. Until `configureMembers` runs (or when a test passes its own service without
storage), photo operations and setting a nonempty PIN fail closed. The web feature
registration enables the Members nav entry; the profile renders every enabled,
permitted `memberTabs` registration.

Every JSON endpoint uses the shared `membersContracts`, including member, household and tag
deletion, a member's assigned tags, and photo upload. The photo read
(`GET /api/members/{memberId}/photo`) returns the image bytes, so it is declared in
`members.routes.ts` rather than as a JSON contract. The household login contracts
(`listHouseholdUsers`, `createHouseholdUser`, `setHouseholdUserMember`,
`revokeHouseholdUser`) are served by the portal area's `access.routes.ts` over
`household-users.ts` here.

A member with a `member` portal login keeps an adult birth date: clearing it, or setting
one under 18, is a 400 with the reason `member_login_birth_date` until the login is revoked.
The people import reports a row that would set one as an error, and checks again with the member
locked at commit (`areas/imports/mappers/people.ts`).

A payer invitation that names a member is accepted also when its address got the household's
payer login meanwhile, through the onboarding link say. The login stays as it is, and the
`household_user.claimed` audit then holds the member it names and the invited one
(`memberId`, `invitedMemberId`); an owner or admin chooses on the login.

Stored household addresses and member emergency contacts strip unknown keys on
read, so a rollback can read extensions a newer minor stored. A stored household
address whose known fields don't parse (a lowercase country code, say) reads as
empty, so one row can't fail the households list or record. Create and update
requests still reject those keys. An update that leaves the address or contacts
out keeps the stored JSON intact; one that sends them replaces that field in full,
and the portal's household and member forms send them with every save.

## Verification

`members.test.ts` uses a real PostgreSQL database and exercises every implemented
route for all staff roles, foreign-gym resource IDs, and non-staff principals
(household payers/adults, signed links, kiosks and anonymous requests). It also
covers revision races, tag filtering, PINs, anonymization with retained accounting
and attendance rows, and photo storage/cleanup.

`members.delete.test.ts` covers member deletion: what goes with the member, the household removed with its last
member, a refusal for each kind of billing record, manager-only access, stale revisions, another gym's member (404),
and a concurrent charge that either commits first (the delete is refused) or waits and fails.

`erasure-transaction.test.ts` covers erasure/job commit and rollback, including
failure after the writes and the no-customer case, with the fake and PostgreSQL queues.

The gate is `pnpm check-types`, `pnpm lint`, `pnpm test` and `pnpm compliance`.

An emailed portal invitation replay with an uncertain delivery returns `data.outcome: "unknown"`, without issuing another invitation or sending email. The access form keeps the pending generation across reloads and offers a deliberate Send again action when the earlier email may have arrived.

When a passwordless online join or sign-in link resend encounters a staff address,
it records `household_user.invite_refused` on the household with `after: { reason: "staff_identity" }`.
The refusal audit has no address or account identity. Updating a household's email
to a different normalized address still records `household.email_changed` without any address,
though the hint no longer reads it. The gym-scoped `inviteRefused` read feeds the staff Portal
access tab while the household has a non-blank email that is a staff login in this gym, no payer
login, and its latest refusal or successful invitation, ordered by timestamp then ID, is a refusal.

The staff invitation endpoint reports the reason under `error.details.reason` for
`already_linked_household`, `member_has_login`, `staff_account` and
`adult_birth_date_required`. The Portal access dialog explains each reason.
