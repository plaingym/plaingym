<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Kiosk check-in

`configureKiosk({ pinSecret, uploadsFor, clock })` supplies the same random gym
key resolver as member management, plus gym-scoped photo storage. The production
runtime configures it before serving requests. Unconfigured PIN lookup fails
closed. `createKioskCheckinRoutes(service)` supports isolated route tests.

The device middleware authenticates each request and limits PIN lookup and
submission to 10 failed PIN attempts per minute per device. The limit of a client
address starts at 10 and grows with the gym's registered kiosks (`../devices.md`). A
search matching no household, or more than three, counts as a failed attempt too.
Requests reserve a slot while verification runs; a uniquely verified household
PIN releases its own slot, including when standing returns the neutral front-desk
result. Prior failures remain counted. Every
submission verifies the name and household PIN again, reloads the household's
members, and evaluates standing. A guess is checked against at most three
households where a member's first or last name, or a word of the household
name, starts with the search; a wider match
goes to the front desk, and a first and last name narrows a common surname.
When the search names households exactly (a member's full name, or a household
name, equals it, ignoring case and spacing), only one of those can be picked: the
one whose PIN matches, so a guess through one family's name never checks in another
family whose PIN it happens to match. A search that names none picks the only
household whose PIN matches. Two named households whose PIN matches, or two matches
with none named, go to the front desk.

Each household also counts its wrong PINs in a row (`households.pin_failed_count`).
A guess that was compared and picked no household counts as wrong on every one of
its unlocked candidate households whose PIN it didn't match. When the search names
households exactly (a member's full name or the household name equals it), it counts
only on those, so a guess at one family never counts against others whose names start
the same, and a guess naming a locked household counts on no household. A guess that
matched no household or more than three counts on no household either, only against
the device limiter. The candidate rows are locked
in ID order while the guess is checked, so simultaneous guesses each count. The count
starts again after 15 minutes without a wrong PIN (`pinCountWindowMs`,
`households.pin_failed_at`, the time of the latest counted wrong PIN; a count stored
without one starts again at the next wrong PIN). The fifth wrong PIN in a row
(`pinLockAfter`) locks that household's name-and-PIN check-in for 15 minutes
(`pinLockMs`, `households.pin_locked_until`), starts its count again and writes a
`household.pin_locked` audit event (system actor, `after.lockedUntil`). While it is
locked even its right PIN gets the front-desk answer, changes no count, and spends
the device limiter's budget like a wrong PIN. Its PIN is still compared, so it keeps
its part in the tie rule: another household sharing that PIN is never picked in
its place. A right PIN clears the count, its time and an ended lock, and staff setting or
clearing the PIN (`PUT /api/households/{id}/pin`) clears all three. These kiosk writes never
change the household's `revision`. Staff who manage households see a lock in force on the
member profile's household panel (`GET /api/households/{id}/pin-lock`) and can clear it
(`POST /api/households/{id}/pin-lock/clear`, `areas/members/README.md`); QR check-in isn't
affected.
PIN matches the name can't tell apart, invalid PINs, locked households,
members outside the household, and failed checks receive the same neutral
front-desk result. Lookup displays only first names, last initials, and optional
five-minute photo links. Credentials, roster data, and standing reasons are
never persisted in browser storage; only the revocable device token is saved.

The browser caches the current household roster in component memory so members
can change the family selection without another lookup. Returning to the search
screen, finishing check-in, or inactivity clears that roster and the PIN. Reads
are not an authorization grant: the server rechecks every submission. Late
responses cannot repopulate a screen that was reset.

`createStandingChecks` accepts providers implementing `KioskStandingCheck`.
Inactive, missing-waiver and credential checks are enabled, along with the billing and
class-credit checks from the billing area, in name-and-PIN and QR check-in alike.
The credential check (`credentialStanding`, reason `credential`) sends an active
member to the front desk once a credential type the gym requires to check in has
been missing or expired for longer than its grace period, judged on the gym's
calendar day (`checkinRefusals` in `areas/credentials/checkin.ts`); its reason
names no type on the device, and a gym requiring none pays one read. The inactive check (`inactiveStanding`)
decides by the portal's booking rule (`portalMayBook` in `areas/bookings`), so
check-in, portal booking and waitlist promotion agree: it
passes an `active`, `trial` or `visitor` member who isn't erased, and a
`prospect` who holds a usable class credit (`usableLots` from
`areas/billing/packs`: a lot with credits left that hasn't expired) and is a
pack holder (`isPackHolder`, so a pack refunded in full counts for nothing even
before its credits are reversed), read in the same transaction as the status; the member's status doesn't change. `frozen` and
`cancelled` members see the front desk whatever credits they hold. Each waiver family's latest version is required unless retired;
membership agreements are excluded. Provider failures fail closed. Only the
staff standing route exposes reason codes; device responses contain no reason
text or billing fields. `GET /api/kiosk/standing/{memberId}` gives the billing
reasons (`past_due`, `no_credits`; `billingStandingReasons` in
`areas/billing/kiosk-standing.ts`) only to staff with `billing.read`; for others
they become one `see_front_desk` in the first one's place, and the profile's kiosk
tab says another check sends the member to the front desk. With the `credential`
reason it adds `credentialTypes`, the names of the refusing types the caller may
read (`refusedCredentialNames` in `standing.ts`; a restricted type only with
`credentials.restricted`, so the list can be empty), and the kiosk tab lists them.

Sessions open for check-in one hour before starting and close at their end.
A single booking is selected automatically; otherwise the member chooses among
current sessions or open training (no class). Attendance goes through `createAttendanceService`
with `source: 'kiosk'` and the device audit actor. The attendance service
deduplicates session check-ins under concurrency. Live session-less open-mat
visits count once per member per gym-local day, including concurrent retries
after a lost response. The browser makes one attempt per submission, never
queues offline visits, and never retries an uncertain write automatically.

The kiosk works with keyboard input or the touch keypad and offers the browser's
fullscreen control. Feedback uses visible result labels and optional short
audio tones. Completed results clear after eight seconds; unfinished screens
clear after sixty seconds without interaction. The source-code footer remains
part of the shared application shell.
