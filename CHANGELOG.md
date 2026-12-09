<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Changelog

Notable changes are recorded here using [Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/)
and [Semantic Versioning 2.0.0](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Upgrade notes

- Billing now records its follow-up work in a table of its own. Rolling back to the previous minor release after this
  upgrade can lose the billing follow-ups recorded since the upgrade and not yet run: receipts, membership activations,
  failed-payment notices, payment retries, duplicate-payment refunds and staff notices. Once you upgrade again, the
  follow-ups recorded while rolled back are caught up within 15 minutes, and each still runs only once.
- Billing also keeps each follow-up's automatic recovery, its exhaustion, staff retries and dismissals in that table. A
  rollback to the previous minor release also loses the recovery state recorded since the upgrade: Health stops listing
  follow-ups whose recovery was exhausted since then and can list again one that a staff Retry closed since then, and
  automatic recovery forgets the resets it counted since the upgrade. Dismissals are kept while rolled back. Once you
  upgrade again, the exhaustions, staff retries and dismissals recorded while rolled back are caught up within 15
  minutes.
- An unsaved bank method's revocation, skip and completed collection are now kept in a table of their own. The upgrade
  fills it from the earlier audit records. A method revoked, skipped or collected while you are rolled back to the
  previous minor release is caught up within 15 minutes of upgrading again, and before a payer's card setup or a Stripe
  event can save a method.
- Whether a payment settled its invoice or was an excess refunded as a duplicate is now the payment's own `accepted`
  field, which billing and the revenue report read instead of the payment's audit row. The upgrade fills the field
  from each payment's audit row. A duplicate card payment recorded after rolling back to the previous minor release
  is caught up within 15 minutes of upgrading again; until then it can count as a settling payment. A staff refund waits
  for the catch-up, so refunding such a duplicate leaves its invoice paid.
- Each restore is now also kept as a record of its own, which billing's check after a restore reads to find the latest
  restore. The upgrade fills the records from the earlier audit entries. A restore that the previous minor release runs
  after you roll back leaves no record; a background catch-up gives it one from its audit entry within 15 minutes of
  upgrading again, and before billing's check for the restore, so the check runs. If that part of the catch-up fails,
  a retry of the check runs it from the audit entry instead of the check ending without having run.
- An invoice's payment retry schedule, and whether its retries stopped, are now kept on the invoice, and who charged a
  payment attempt on the attempt. The upgrade fills them from the earlier audit records. They are missing for failures
  and charges recorded while you are rolled back to the previous minor release. A background catch-up fills the
  retry schedule and the stop from the audit records within 15 minutes of upgrading again, and before billing's next
  retry: an invoice that first failed meanwhile is then retried on its schedule, and one whose retries a bank failure
  stopped isn't retried. Who charged an attempt isn't caught up: a charge still unfinished at that upgrade sends no
  failed-payment notice if it then fails on a one-time invoice, and a last-day retry that is given up on can lose its
  extra next-day retry.
- The saved Stripe mode, the latest switch from test to live and which disputes are test-mode ones are now kept in
  tables of their own, filled by the upgrade from the earlier audit records. A Stripe key saved, a switch made or a
  dispute recorded while you are rolled back to the previous minor release is missing from them once you upgrade again,
  until the app's background catch-up fills it in, within 15 minutes. After it, a switch from test to live made
  meanwhile no longer gets a live key refused as another account's, a late bank debit recorded after that switch, while
  you were rolled back or before the catch-up, counts as a live one again, and a test-mode dispute recorded meanwhile
  isn't alerted as a live one. Until then, one can be when its invoice also has other payments. A switch from test to
  live made after upgrading again keeps the live cards you imported while rolled back: it runs the catch-up first, and
  if a part it needs fails or takes more than a few seconds, it changes nothing and asks you to try again in a few
  minutes.
- The bank debits an invoice is or was waiting for are now kept in a table of their own, filled by the upgrade from the
  earlier audit records. Those that start, fail or need checking while you are rolled back to the previous minor release
  are added in their order within 15 minutes of upgrading again, and before billing's next job runs, the hourly check of
  unsettled debits included, and before "Stop waiting for this bank debit" on an invoice acts, which asks you to try
  again in a few minutes until they are.
- How a refund came about, what Stripe later reported about it and when an invoice was first refunded are now kept on
  the refund and the invoice, filled by the upgrade from the earlier audit records. Refunds and Stripe reports recorded
  while you are rolled back to the previous minor release are caught up within 15 minutes of upgrading again. What
  billing did with such a refund before then isn't redone, such as a staff notice it didn't send.
- Erasures and the unlinks of a household's Stripe customer, the once-only decisions about a signature image's deletion,
  a gym's first staff password cleanup and a gym's deletion or suspension, and the request IDs of public private lesson
  bookings are now kept in tables of their own, filled by the upgrade from the earlier audit records. Those that the
  previous minor release records while you are rolled back to it are caught up within 15 minutes of upgrading again.
  Until then the daily erasure check can miss such an erasure, a signature image deleted meanwhile can still be
  claimed by a new signature, the staff password cleanup can run once more, and a repeated public booking can make a
  second prospect. The catch-up redacts a customer again when it can't tell the order, so an erased member's customer
  is never left unredacted.
- Staff can now remove a member's unused private lesson credits, with a reason. While you are rolled back to the previous
  minor release, removed credits stay removed, but the **Private lessons** tab of a member whose latest credit history
  has a removal doesn't load.
- When Stripe was disconnected and which Stripe payment pages expired are now kept in tables of their own, filled by the
  upgrade from the earlier audit records. What an earlier release records while you are rolled back to it is not caught
  up. If you disconnect Stripe after upgrading again, an unpaid online join whose payment page expired while you were
  rolled back can stay open for staff to void. If you rolled back to a nightly release and disconnected and reconnected
  Stripe there, check in Stripe the card refunds of private lessons cancelled before that disconnect: the app can send
  one you already refunded in Stripe yourself.
- How much of a payment a dispute is about is now kept with the dispute record. The previous minor release neither
  reads nor writes it, so a dispute opened while you are rolled back has no amount after you upgrade again. One still
  open then gets its amount from Stripe's next update of it, but one also lost while you were rolled back keeps none,
  and the app counts the whole payment as repaid by the bank, though the dispute may have been for less. A staff refund
  of what is left of that payment is then refused as exceeding it, and cancelling a private lesson paid by it neither
  refunds the rest nor counts it as owed back. Check in Stripe the amount of any dispute that was opened and lost while
  you were rolled back, and refund the rest of the payment there if it is owed.
- A refund that staff record with **Already refunded in Stripe** is now matched to Stripe's own report of that refund,
  so it counts once. The previous minor release doesn't know the difference: while you are rolled back to it, Stripe's
  report of a refund recorded that way is saved as a second refund of the same money. The invoice then shows more
  refunded than it was and can count as fully refunded, which takes back a class pack's credits. When the two together
  exceed the payment, a refund the app started on that payment and has no answer from Stripe for yet is marked failed
  to make room; when there is none, the report fails and shows as a failed Stripe webhook on the **Health** page, and
  replaying it after you upgrade again (`gym-app replay`) records it once. Upgrading again doesn't merge the two
  refunds. After a rollback, check in Stripe the refunds of
  every payment on which staff recorded one that way, and compare them with the invoice's refunds.

## [1.2.0] - 2026-12-05

### Added

- serve the hostname check and the suspended notice from the running server
- delete a gym and its uploads through the operator API
- suspend and resume a gym through the operator API
- add, verify and remove a gym's hostnames through the operator API
- serve the operator API from the running server
- create a gym through the operator API
- add the operator API base for multi-gym installs
- lead the demo with the leaderboard
- draw the Race leaderboard board and slide rows that change places
- draw the Week grid and Gym pulse leaderboard styles
- draw the Podium and Pips leaderboard styles
- let members opt in to leaderboard photos, each adult deciding their own
- show opted-in member photos on the leaderboard through the display link
- let members set portal photos, adults their own and the payer each child's
- draw the leaderboard by board style, with per-day counts and gym totals
- show off gym displays in the live demo
- give a timer a new public address, and the server's time on the staff list
- add round timers from content pack presets
- show gym documents on the display link
- let staff, members and payers hide a member from the leaderboard
- add the weekly check-in leaderboard to gym displays
- add the round timer screen, its public page and the display link's controls
- manage round timers in the admin and the staff API
- add the gym display link, its hub and the round timer run state
- let the updater update itself before a release it doesn't understand
- add a weekly class on several weekdays at once
- link private lessons from the gym website and list it second in the demo menu
- close a workflow's failure issue when its scheduled run passes
- show private lessons, class cover and the gym website in the demo
- let a multi-gym install open payments alone to gym owners
- filter the invoice list to the invoices owed back in cash
- add a coaching report of classes each coach taught
- wire the class cover emails and dashboard tile into the runtime
- email staff about cover requests and their covers
- add class cover screens and a dashboard tile
- warn when the database clock and the job worker's clock drift apart
- let coaches ask for cover on a class
- import how a household pays with the people CSV
- show cash owed back for cancelled private lessons on the billing dashboard
- continue an unpaid portal pack purchase and list only buyable packs with tax
- let households pay at the gym, and list who owes cash
- add the public private lesson booking page
- book a private lesson in the member portal
- cancel an erased member's future private lessons
- buy a private lesson pack in the member portal
- add private lesson lists, attendance and cancellation
- add private lesson booking
- add private lesson packs
- add instructor availability windows and time off
- add private lesson types, instructors and their prices
- add private lesson settings
- add the private lessons base
- let self-hosted installs follow nightly prereleases
- publish nightly prereleases of next as vX.Y.0-nightly.N

### Changed

- read a gym's local time through one shared helper
- describe the Race bars now that a row's count matches its days
- read the leaderboard photo opt-in with the portal's household members
- describe the Race board in the displays module notes
- bundle the timer screen script from the shared phase rule
- add a browser check for round timers and the display leaderboard
- wait for the status read the setup wizard restore cases count
- share one age rule between waivers and the leaderboard
- list gym documents and leaderboard hiding in the docs index
- withdraw the cover requests the sweep passes over
- fail when a route file exports more than its Route
- measure the memory a large people import preview holds
- aim the sweep's cover actions at the cover class and a coach at a staff profile
- say when a hand-pulled image can be listed for removal
- cover coaching report timing and prospect trial promotion
- aim the cross-gym sweep at another gym's cover request
- give the coaching report's cover case a cover notice sender
- start deploy tests on every release script and check smoke variables both ways
- read the cross-gym snapshots over one date range
- give the runtime cover case's class a program
- run more deploy checks on task branches and check two test copies
- sweep the staff private lesson booking routes across gyms
- match the image smoke's dump and restore to the app and count an unfiltered push
- sweep the private lesson catalog routes with private lessons on
- give the private pack sweep the options its grant pass reads
- say how a manual private lesson payment comes back on a cancel
- say which cancelled private lesson credits don't come back
- cover nightly schema floors in the startup check and the updater
- read each expiring lot's own movements through a lot index
- stop naming 1.0.0 as the current version
- report image scan errors apart from advisories and scan arm64 too
- say the linked check's query count differs for a staff address
- keep migrations that landed on next append-only
- run every check on next and reuse passed runs on main and next
- refresh the product screenshots from 1.1.0
- link the public demo and recommend at least 1 GB of RAM
- name auth test helpers so code scanning doesn't read them as passwords

### Fixed

- fit demo gym displays on a TV and keep showcase codes off tablets
- let overlapping gym deletions succeed and keep a half-deleted gym paused
- show the waiver preview on a gym's second hostname
- report a raced hostname verify truly and refuse IP hostnames
- keep a repeated gym create from handing ownership back
- keep the leaderboard timing test steady on a busy machine
- bring the household browser check up to date
- open the demo board for an unknown style and load demo photos in end-to-end
- fit every leaderboard style on a 1080p screen and show initials for a missing photo
- take a leaderboard row's count from the days it draws
- give the portal photo routes and the leaderboard the install's uploads
- cut private lesson cancel link tokens from Caddy's logs
- cut link tokens and timer keys from Caddy's error log
- cut round timer keys from the Caddy access log
- forward the display and timer pages through the dev proxy
- let a demo kiosk check-in count on the leaderboard
- refresh the leaderboard by script and stop display screens on an old link
- sweep unnamed waiver template uploads and give oversized document uploads their reason
- give round timer reads from one address room of their own
- read the link revision in the gym documents runtime test
- refuse timer state reads over their limit before the gym lookup
- keep each display document's file its own and sweep unnamed uploads
- give gym documents the install's file storage
- keep timer screen state reads out of the app's flood limit
- reseed the demo showcase and pool after an update
- clear two code scanning alerts without changing behavior
- take the zlib security update in the runtime image
- float the demo controls in the corner instead of a row above every page
- pass the update channel to the app on installs with an older compose.yaml
- keep a job slot for batch and notice jobs that the other can't take
- order a session's bookings as its lock serialized them
- keep the invoice list's cash owed back filter in the URL
- say on System health when the latest check can't be read
- say when a screen couldn't be read again after a staff action
- wait for an erasure's own redaction job in the daily erasure check
- send a skipped cover email when a swap gives the class back
- keep an import preview's planned rows out of its transaction result
- expire the Checkout a held invoice keeps when its household is erased
- keep the newer portal Checkout of one login open
- name the signer fields for a blank signer on the join and signing forms
- read every earlier prospect a private lesson request ID made
- say why settings can't be saved while the gym settings can't be read
- keep admin screens and typed input when a background read fails
- keep a refused row from being a household's first in the people import
- hide invoice actions after a saved action whose invoice can't be read again
- queue no second customer redaction beside one still waiting or running
- resend a restored class's cover email past a later request, and skip one after a coach swap
- answer checkout_in_progress to an overtaken portal Checkout start
- split route components out of the web entry bundle
- leave an assignment's new invoices to its collection in the daily run
- record a pack sale request ID once when two members send it at once
- name the signer fields for a blank signer name or relationship
- keep the winner's Checkout open when a simultaneous start revoked the loser's link
- offer no settings save while the gym settings can't be read
- keep screens and typed input when a background read fails
- keep the reset sweep off a marker a linked skip settled
- close a started class's cover request, and send an unsent cover email after a restore
- record an unusable saved method on a paid or processing invoice and lock its attempt
- say how many owed invoices the cash owed back card leaves out
- recheck an unusable saved method's collection under the failure transition's locks
- give a student at the billing address the private lesson payment result
- answer 409 to a portal Checkout start a simultaneous one revoked
- refuse a self signer for a visitor who needs a guardian at admission
- refuse updated household members that disagree in a people import
- keep admin screens when a background summary read fails
- leave other new invoices to their assignment, and read only $0 invoices without a Stripe key
- link a class needing cover by query string, and explain each cover refusal
- stop offering cover for a started class, and skip the cover email for a cancelled one
- record a continued portal pack purchase's request ID on its sale
- name why the demo's rollback-floor check stopped and read the running nightly once
- show open disputes during a currency mismatch and link each invoice owed back
- check the private lesson page's waiver signers before admitting
- leave an exhausted redaction a gym-wide linked skip settled
- skip the PIN lock recheck just before a lock's end
- keep private lesson settings current after stale and timed-out saves
- read portal private lesson credits through the household scope and word cancellations truly
- hold earlier overdue invoices at an assignment, and skip card invoices without a Stripe key
- continue a portal pack purchase under the member lock, at the amount shown
- let the demo move on past a release older than its nightly
- keep cash owed back through a currency mismatch and list held cash invoices
- wait for the latest private lesson rules after a stale save
- check browser drop-in signers before admitting
- queue an erasure again after an older job's gym-wide linked skip
- keep the demo off a release older than its running nightly
- count an annual switch's resume shift from the days the resume recorded
- keep households that pay at the gym out of card collection and notices
- word private lesson cancellations by what could have come back
- keep the PIN lock warning steady through rechecks and drop it on time
- promote the waitlist only when a member's booking rights can have changed
- link a nightly's version on server pages and describe a run's lead attempt
- keep a newer job lease and settle a linked redaction skip only while linked
- steady the upgrade browser walk and run deploy tests on task branches
- check a changed catalog currency under the gym row lock
- grant, settle and isolate sales in the private pack sweep
- spend one intake participant per public private lesson request ID
- settle pending image pulls every run and finish the nightly texts
- share the portal private lesson grant check and keep invoice state from non-payers
- email only manifest refusals, keyed by reason, and stamp a run first
- cap a renewed job lease at two leases, and drop the retry's lease-bound wait
- word private lesson cancels by an expired credit and a cash payment
- lock the gym currency for catalog creates and tighten availability edges
- system erasure cancellations, a linked skip's own marker, and the signer refusal text
- put private pack credits back in the reversal sweep too
- keep one visitor record per public private lesson booker
- report refused nightlies after every night's result, and email owners about refusals
- keep the portal private lesson cancel answer to the household's own view
- compare new branches with next in the checks and tidy repository tooling
- never shorten a job lease, and end a late retry's wait inside the lease
- refuse cancelled members in portal private booking and recheck the grant
- skip uncharged bank defaults in the billing run and keep focus on billing actions
- pick the switch error page by the token and keep slots for repeated failures
- list cut-off infrastructure pulls, read quoted .env comments, report held nightlies
- put private lesson pack credits back when a full refund fails
- allow a hidden price in the portal booking confirmation
- wire portal and public private lesson booking into the runtime
- refuse portal pack purchases the sale can't complete for the household
- hand back manual payments in person and retry erased members' lesson cancellations
- tighten release, verification, memory reuse and CLA tooling
- even out the linked check and lock the password cleanup only once
- count the job heartbeat from the claim and hear abandoned renewals
- expect no return to an expired lot in the pack expiry test
- wire private lesson cancellation and portal pack sales into runtime
- stop retrying customer redactions that can never settle
- check waiver signers on every signing path before storing
- keep expired credits and other households' payments out of lessons
- count only frozen days in an annual switch and name uncharged cards
- keep focus when menus close and invoice actions remove their button
- keep ceiling slots for refused messages and answer failed switches
- tighten the updater's image list, results and channel reading
- give the private lessons runtime test's instructor a staff login
- wire private lesson packs and booking into the runtime
- keep the private lesson availability routes in the access sweeps
- check the smoke test's table count in tests and restore as the app does
- promote skipped waitlist entries when the member can book again
- keep a full pool's renewals bounded, retry hung ones sooner, and start a claim's lease inside its transaction
- expect the private lesson tables in the production smoke test
- log a v1 value refused in multi-gym mode
- show a returned sign-in error to a signed-in browser, and answer the switch form's limit with a page
- nightly channel candidates, channel value, Settings text and new majors
- first nightly floor, per-commit filters, image-first prune and a contract check
- answer a Checkout release that meets a bank debit, count only a usable default, and redraw a refused keep's card panel
- keep the focus on Account or Menu when its control goes
- keep the login-link ceiling slot for refused recipients and messages
- smoke each release's settings as shipped and exercise the image's dump tools
- report nightly versions for updates by hand and failed restores
- keep an old nightly's tag when pruning its release
- refuse drop-in waiver signers with line breaks
- reword the kiosk and pending refund notices, and drop the login page's back-forward handler
- run only main's scripts in the job that holds the prerelease key
- recheck the portal's status rule when promoting the waitlist
- refuse v1 stored-secret envelopes on read in multi-gym installs
- remove leftover staff passwords once, and clear a cookie under its own name
- keep more of the auth library's errors in its log, and key the account page fallback's limits
- show a PIN lock in the household panel while the server still holds it
- report PostgreSQL and Caddy failures under their own reasons and show updates by hand
- hold matching for a household two customers name, and retry exhausted customer redactions
- limit the sign-in switch page and redirect refused form switches
- keep one lease renewal in flight per job
- close edges of the contributor agreement check
- keep the keyboard focus on what changed in go-live, invoices and restore
- check host-file rewrites and name every lock holder
- apply an unusable saved method only to a still-eligible invoice
- keep the email change proof when mail can't be prepared, and lock in request's order
- switch an annual membership now after a resume, never resume to a past date
- answer bank-debit and Checkout releases truly, and say why a keep was refused
- clean up unused PostgreSQL and Caddy images and report a failed restore
- announce pending sign-outs and keep focus where it belongs
- give back unsent login-link slots and even out the ceiling's work
- load an owner's own Compose files in every updater call
- keep sign-in query errors off the console and log router 500s
- let the CLA check comment on pull requests

### Upgrade notes

- Migrations: yes; take a pre-upgrade snapshot.
- Rollback floor: 1.1.0.
- Manual steps: review and copy the changed host files before updating: deploy/Caddyfile, deploy/compose.yaml, deploy/install.sh, deploy/lib.sh, deploy/rotate-key.sh, deploy/update.sh. Reload systemd if a unit changed. See deploy/README.md.

## [1.1.1] - 2026-11-28

### Changed

- The README and the demo guide link the public demo at tryplaingym.app, and the
  install, self-hosting and README server requirements recommend at least 1 GB of RAM.
- The README and the demo's product page show screenshots taken from 1.1.0.

### Fixed

- Updates and rollbacks, the nightly patch included, load an install's own Compose
  files (`compose.override.yaml`, or the other files in `COMPOSE_FILE`), so settings
  such as a custom packs mount are kept. An own file that sets the app's image is
  refused by a manual update and skipped by the nightly run (`own_app_image`), and a
  rollback whose start fails with own files tries once without them.
- A failing sign-in lookup no longer writes the submitted email address to the console.
  Such errors, and every 500 the sign-in routes answer, are logged as
  `auth.handler_error` without the error's message.
- The contributor agreement check can post its signing prompt on a pull request.

### Upgrade notes

- Migrations: none.
- Rollback floor: 1.0.0.
- Manual steps: none. The update installs the new deploy/update.sh and deploy/lib.sh
  itself. An install that moved to 1.1.0 with the 1.0 updater moves PostgreSQL and
  Caddy to 1.1's pinned images during this update.

## [1.1.0] - 2026-11-27

### Added

- A **Sign waivers** campaign: the New campaign screen lists the active, trial, visitor
  and frozen members missing a signature on a current waiver and sends each one a
  signing link.
- An onboarding link offers **Keep this card** when the household already has a usable
  card or bank account on file in Stripe, so a member moving from another system
  doesn't have to enter it again.
- Staff who manage households see a kiosk PIN lock on the member profile's household
  panel and can clear it.
- A prospect who holds a usable class pack credit can book in the member portal and
  check in at the kiosk. Their status doesn't change.
- Updates move PostgreSQL and Caddy to the images a release pins. The updater pulls and
  checks both before anything stops, recreates PostgreSQL after the pre-upgrade
  snapshot and Caddy once the new app is healthy, and puts both back if the update
  fails. The images an install runs are recorded in `.env`.

### Changed

- Portal bookings and waitlist entries need an active, trial or visitor member, the
  statuses the kiosk checks in. Other members are asked to contact the front desk.
  Staff bookings are unchanged.
- Attendance can't be recorded more than five minutes in the future.
- Changing a household's family discount needs plan management. Front desk can still
  change the billing day.
- The kiosk's standing check shows past-due and no-credit reasons only to staff with
  billing access; others are told to see the front desk.
- While the browser holds a staff or member session, the kiosk shows a notice with
  Sign out instead of setup and check-in.
- On a multi-gym install, the Health page no longer shows disk figures, since the
  volumes are shared by every gym.

### Fixed

- Freezing an annual membership no longer skips a year. The billing date stays put
  while frozen, and resuming moves it later by the days frozen. Monthly memberships
  are unchanged.
- A staff void now releases a card attempt waiting for authentication and a stored
  Checkout session first, instead of refusing the invoice.
- When Stripe's expired-Checkout webhook clears an invoice's session first, a void,
  cash payment, charge run or pay link now carries on instead of reporting that the
  invoice changed.
- A charge whose saved payment method Stripe no longer has fails once and starts
  dunning, instead of failing silently every day for a week.
- A background job's lease renewal is retried promptly after a failure and never holds
  up the job's completion, so one slow renewal can't run a job twice.
- Setup's backup step keeps a backup blob key the gym already has, so pruning existing
  snapshots keeps working.
- A refund that comes back failed, canceled or pending shows a message on the invoice.
- A page restored with the browser's Back button is loaded again, so it can't show the
  previous account's screen after a sign-out.
- An owner's `compose.override.yaml` stays loaded while the updater's schema guard is
  in place.
- A manual update checks that a release tag names the pulled image's own version, a
  rewrite of `.env` can't be cut short by a full disk, and a re-run of the installer
  waits for a running update.
- The trial, drop-in and join forms bound the address fields and refuse line breaks in
  names.

### Security

- Inviting staff, or granting a role, on a login whose password nobody proved removes
  that password and ends its sessions, so it can't later sign in as staff. In password
  mode, a staff invitation to an existing login that has a password is refused.
- Password checks when accepting an invitation or claiming an onboarding link count
  against the sign-in limit.
- A gym sends at most 100 login links an hour to addresses that aren't linked to it,
  and a dropped request answers like a sent one. Wrong setup tokens count against the
  install limiter.
- Opening another login's sign-in link while signed in asks for confirmation before
  switching accounts.
- Changing a sign-in email first proves the login, with its current password or a link
  sent to the current address.
- Name-and-PIN check-in locks a household's PIN for 15 minutes after five wrong
  guesses in a row. The count starts again after 15 minutes without a wrong PIN.
- A campaign links only the Stripe customer whose metadata names the household.
- The sign-in account limit stores a keyed digest of the address instead of a plain
  hash. Open limit windows start again once at the upgrade.
- The sign-in library's log lines go through the application log with email
  addresses removed.
- The app image's `libpam` packages are updated (CVE-2025-6020), and PostgreSQL and
  Caddy are pinned at 18.7 and 2.11.9.

### Upgrade notes

- Migrations: yes; take a pre-upgrade snapshot. Migrations 0045 and 0046 add the kiosk
  PIN lock columns to households. `./update.sh` takes the snapshot itself.
- Rollback floor: 1.0.0.
- Manual steps: none. The update installs the new deploy/update.sh and deploy/lib.sh
  itself. deploy/compose.yaml changes only its PostgreSQL and Caddy pins, which updates
  apply through `infrastructure-images.yaml` without editing `compose.yaml`. The update
  to 1.1.0 still runs the 1.0 updater, so those two images move at the next update
  after it. deploy/install.sh changes only new installs and installer re-runs.

## [1.0.1] - 2026-11-27

### Fixed

- The one-command installer now waits, for up to 10 minutes, while a new server is
  still installing its own first-boot updates, instead of stopping at once with apt's
  "Could not get lock" error. If apt still fails, it says to run the same command again.
- A payer who comes back from Stripe Checkout after paying a pay link now sees "You're
  all set" with the payment confirmed and a link to the member portal. Before, the
  payment's webhook usually completed the link first, and the page said only "Already
  done".
- When a restored gym's payments still need checking in the current Stripe mode,
  turning billing on in Go live now says to choose "Check restored payments again",
  instead of "These settings changed elsewhere".
- The README, versioning guide and deployment notes name 1.0.0 as the first stable
  release.

### Upgrade notes

- Migrations: none.
- Rollback floor: 1.0.0.
- Manual steps: none.

## [1.0.0] - 2026-11-26

The first stable release of PlainGym. One install runs a gym's staff admin, members and
households, classes and booking, attendance, ranks and promotions, a check-in kiosk, an
installable member portal, billing through the gym's own Stripe account, waivers and an
optional public website. Install it on a new server with the one-command installer
(docs/install.md). From 1.0.0, patch releases (1.0.Z) carry fixes only and no database
changes, and installs apply them each night with automatic rollback (docs/versioning.md).

### Added

- A server-rendered product page on the demo entry host, with direct showcase and
  GitHub links. Old entry-host `/demo` links redirect to the product page.
  It shows what card payments and text messages cost and how member data is protected.

### Changed

- Over HTTPS (production), every cookie the app sets carries the `__Host-` prefix, so a
  page on another hostname under the same parent domain can't set a cookie this gym's
  site then receives: sign-in cookies are `__Host-better-auth.*` (were
  `__Secure-better-auth.*`), the signed-link Checkout receipt is
  `__Host-plaingym_link_checkout` and the pending join `__Host-plaingym_join`, which
  moves from `Path=/join` to `Path=/`. 0.11.0 is the first release with these names.
  Single-gym installs read the old names only in the 0.11 prereleases; 1.0.0 stops
  reading them, so sessions, pending checkouts and pending joins started on a release
  before 0.11.0 end once (those members sign in again). Multi-gym installs read only
  the new names, as before. Development over plain HTTP keeps the unprefixed names.

### Fixed

- A Compose install's Source code link now follows the running release's tag instead of
  the repository root. An existing install gets it without changing its `compose.yaml` or
  `.env`, because a `SOURCE_URL` that is only the repository root now counts as unset.
  Any other `SOURCE_URL` is still used.
- Private demo start pages show their current deletion time and how activity extends it;
  the product page and read-only showcase show no deletion notice.

### Upgrade notes

- Migrations: initial schema (fresh installation).
- Rollback floor: 1.0.0.
- Manual steps: none.
