<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# QR check-in

`createCheckinCodeService` re-derives a member's code using the gym's encrypted
random key through `createGymKeyResolver`. The HMAC input separates the check-in
purpose, gym, member and version. Only lowercase SHA-256 hashes are persisted.
Reads never issue or reactivate codes. Staff create/replace and revoke actions
increment the version and revision and audit only version metadata. Erased
members cannot read, change or use codes.

Replacing a gym's key (`gyms qr-key`, `createGymKeyReplacer` in `areas/settings/gym-keys.ts`) stores every active
code's hash again under the new key at its current version, in the transaction that stores the key, so both change or
neither does. `rehashCheckinCodes` writes 500 members per statement, which keeps the member locks short.

`createQrCheckin` authenticates the code for one member, evaluates the same
inactive/waiver/billing standing providers as name/PIN check-in, and records
through the attendance service. Every session selection authenticates the QR
again. Explicit `null` means open training (no class); omitted session IDs select exactly one
current booked class or prompt for a choice. Unknown or blocked codes return
only `see_front_desk`. Successful identities contain first name, last initial
and an optional short-lived photo link. No private standing details or amounts
are returned.

Production composition configures the staff and kiosk services with the existing
encrypted gym-key resolver and photo storage. Both QR and name/PIN check-in use
`kiosk/checkin.ts` for private identities, current sessions, the real
`class_bookings` query (`booked` only), and attendance recording. Exactly one
booked current session is selected automatically; several offer only booked
sessions, while zero offers all current sessions. Live open mat is deduplicated
per member per gym-local day by the attendance service under a member row lock,
including retries after a lost response and simultaneous QR and name/PIN requests.

The staff read/replace/revoke endpoints use the shared check-in-code contracts
and require `members.manage`. Device tokens remain restricted by the existing
kiosk middleware to check-in endpoints and cannot access these staff routes.

The registered `memberTabs.checkin-code` staff tab is mounted, and the kiosk start
screen offers **Scan a QR code** and **Name and PIN** as two choices: the page owns
which flow is open, and the QR flow closes back to the choice. The camera starts when
a member chooses it (a device without one, or with access denied, is offered name and
PIN instead);
native `BarcodeDetector` is preferred, with local `jsqr` 1.4.0 (Apache-2.0)
fallback. Frames are never uploaded. Results reset after eight seconds, and
unfinished scans and session choices after sixty seconds. Codes stay in memory
only and are cleared with the result. Camera tracks and polling stop on exit.
The staff tab renders codes using zero-dependency `uqr` 0.1.3 (MIT).

Camera access failures offer **Try again** directly; failed device enumeration
uses the unavailable-camera message. Before each lookup or check-in, production
kiosks check `/healthz` against their bundle's release and reload on a mismatch.
The kiosk parses answers with the web app's `parseResponse`: a field its bundle
doesn't know is dropped and never shown, and every field it reads must still match
the shared response schema. The shared
version guard prevents repeated reloads if a stale bundle is served again.
Whitespace-only setup fragments do not replace a saved device token. A failed
replacement save still requires setup rather than silently using the old token.
Demo handoffs retain their fragment and show the storage error if saving fails.

Tests exercise the actual area route registrations with device middleware,
staff permission matrices, gym/household isolation, revocation and regeneration,
revision races and the restore maintenance `rekey` path. Scanner tests decode a
real generated QR with the fallback and cover camera errors and cancellation.
