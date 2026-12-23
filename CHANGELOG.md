<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Changelog

Notable changes are recorded here using [Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/)
and [Semantic Versioning 2.0.0](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Upgrade notes

- If your install has a Compose file of its own (`compose.override.yaml`, or one `COMPOSE_FILE` lists), the updater of `v1.1.1` to `v1.3.0` refuses this update, saying the file names an image for the app, even when it names no image or only another service's. It refuses before it installs the new host files, so the nightly check refuses it too. Install this release's own `update.sh` and `lib.sh` first, checked against its signed manifest (docs/update-by-hand.md, "When the updater is too old for the release"), then run the update again.
- On a NAS (the one-file Compose install), the updater now runs the scripts and trusts the signing keys of its own image, not files in the project folder. The `update.sh`, `lib.sh` and `release-signing.pem` an earlier updater left there have no effect once this update has finished, and can be deleted. Only administrators should be able to write to the folder; the Health page warns when its permissions let others (docs/install-nas.md, "Who can change the project folder").
- On a server set up with the installer, or one where you added the update timer, the nightly run now restarts the whole server when an Ubuntu security update needs it, at most once a night, in the hours chosen for the nightly update, also when automatic updates are off. The gym's site, portal and kiosk are offline for usually one to three minutes, and so is anything else on that server. If the server can't start without a person, for example because it asks for a disk encryption passphrase, it stays offline until someone starts it: add `SERVER_RESTART=off` to `/opt/plaingym/.env` before you update, and before you install the new `update.sh` and `lib.sh` by hand, then restart it yourself when the updater's log says a restart is waiting. The one-file Compose install (a NAS) never restarts its machine (docs/updating.md, "Overnight restarts").
- The gym data export's `class_templates`, `class_sessions` and `attendances` CSV files no longer have a `kind` column, which the app had stopped using. Change any spreadsheet or script that expects it.

## [1.3.0] - 2026-12-10

### Added

- shorten the setup, sign-in, account and update banner screens
- show less text at first glance on the settings, health and import screens
- tidy the billing catalog, invoice and report screens
- give one gym of a multi-gym install a new QR check-in key
- let an owner disconnect a Stripe key that no longer works
- let staff record a lesson already refunded in Stripe
- let an owner disconnect Stripe in Settings
- show private lessons, gym packs and languages on the demo page
- record the app server's memory figures in the capped memory check
- check the billing state tables' values and index their lookups
- let regenerating the display link also change every timer's address
- let staff remove a member's unused private lesson credits
- catch up erasures, once-only markers and public requests an older release recorded
- catch up the Stripe saves, switches and disputes an older release recorded
- catch up Stripe customer links, imported cards and creations
- catch up webhook recovery, unsaved bank methods and link sessions
- catch up the bank debits an older release recorded, in their order
- catch up retry schedules and restores an older release recorded
- catch up refund markers and duplicate payments an older release recorded
- catch up billing follow-ups an earlier release recorded
- add the audit catch-up job, its marks and its place before billing's jobs
- keep refund provenance and once-only markers in fields
- keep an invoice's processing, late and review payment intents in a table
- find open card setups in the link sessions table
- keep the Stripe write fence, saved mode and test-mode disputes in tables
- keep an invoice dunning schedule and an attempt reservation in fields
- keep each restore in a record the billing restore check reads
- keep a refund's release correction and a pack sale's ungranted credits as fields
- keep unsaved bank methods' revoke, skip and collection state in a table
- keep billing follow-up recovery and dismissal in the effect table
- create, publish and complete billing's follow-up work in its own table
- keep Stripe customer creation state in a table
- read app-linked Stripe customers and imported cards from their tables
- keep each payment link's Checkout sessions in a table
- keep webhook dispatch recovery state in stripe_event_recovery
- keep once-only security markers outside the audit log
- keep member erasure's Stripe cleanup state in its own tables
- add Stripe switch and customer state tables
- add billing state columns and tables
- optional secret header for installs behind Cloudflare's proxy
- find a repeated public request in a table of its own
- add billing's follow-up table and payment acceptance field, with their backfill
- ship an adult and a kids program in each martial arts pack
- send one digest when a burst of trial and drop-in requests passes 20 notices an hour
- count a rank in every program on the same rank system
- let an owner record a checked settlement of a flagged bank debit
- let content packs carry their name and summary in each language
- give back a credit whose pack has expired when the gym cancels a private lesson
- name the language a member's notices use and keep language tags out of member audits
- ship the Unicode CLDR notice in the third-party licences
- count an announcement's text segments for each language of its readers
- save a class with no program and wrap the week view badges
- break the attendance report down by class tag
- show the demo page's screenshots in the page's language
- send billing notices to staff in each staff member's language
- capture the product screenshots of another demo flavour
- Muay Thai and functional fitness demo flavours
- run the demo as several kinds of gym
- judo club and karate dojo demo flavours
- demo seed flavours, with the jiu-jitsu academy as the first
- show members, staff, ranks, leads, announcements and the demo in Portuguese
- show settings, setup and the dashboard in Brazilian Portuguese
- show the portal, kiosk, sign-in, attendance and bookings in Portuguese
- give the runtime's senders a translator that follows the current language
- schedule, private lessons, gym displays and timers in Portuguese
- billing in Brazilian Portuguese, with notices in each recipient's language
- show public pages, website, links, waivers and PDFs in Portuguese
- let each person choose their own language
- choose the gym's country, language and currency in setup and settings
- mount the request language middleware in the runtime
- show health, imports and reports in Brazilian Portuguese
- languages base with a translator, a request language and formats by locale

### Changed

- shorten the dashboard, member, lead, staff and waiver screens
- walk private lessons, gym displays, round timers and the privates pages in the UX pass
- add a UI and UX guide, with help popovers and disclosures
- index the booking-time lookup by gym and session
- add rollback notes for lost dispute amounts and refunds recorded by hand
- correct the Stripe disconnect refusal and the zone formatting rule
- update the comments on debit mismatches and event recovery
- say how a dispute in another currency counts for a cancelled lesson
- say what now resets a Stripe event and offers a flagged debit
- say lessons owed back can hold card payments
- say a catch-up step may correct a stored value
- say that a card detach also keeps an erased customer ID
- read accepted payments once and make billing follow-up tests check stored state
- say which order the customer creations catch-up step compares
- correct comments and README text the payment intent and refund fields made stale
- name the card setup readers of the link sessions table
- read a payment's acceptance from its own field
- set the table counts the four new migrations bring
- say how a password login can start using Google
- read billing's follow-up work through one test helper
- cover class credits, the member's billing page and dialog recovery in the household browser check
- stop a server test run started from the package folder at once
- note that a rollback can repeat or skip a cover request email
- write no class kind in the attendance tag report's fixture
- let programs decide what counts toward promotion
- carry a signed-in person's language with the session's principal read
- wait for the page before the phone menu scroll and the board refresh
- describe the country-only dashboard card and the language panel's anchor
- describe how a household's notice language is chosen where it differs
- wait for what a timer settings request leads to
- say what a change of demo default and a sandbox reseed allow
- hold a translated control's spoken name to its visible words
- name the judo and karate flavours in the demo guide
- accept further flavours in the refused-flavour list
- hold every maintained language pack to the whole of English
- say a multi-gym rewrite opens no v1 value where secrets are configured
- follow the complete Portuguese catalogs and the staff link's markup
- say class cancellation and restore notices follow their reader
- note that billing notices to all staff use the gym's language
- read a gym's locale for billing notices with the shared reader

### Fixed

- tidy the public pages, signed links, website and demo start page
- shorten text on announcements, campaigns, gym displays and timers
- tidy the schedule, bookings, ranks and private lesson screens
- give the member portal one width and less text at first glance
- make the kiosk's text and actions easier to read at a glance
- count capitals and wide letters toward a podium name being long
- keep a saved Stripe key's restart on the event's recovery row
- accept a late payment event for a bank debit recorded under another customer
- cut keys and tokens from encoded, dotted and any-scheme paths in Caddy's logs
- queue the skipped failure notice when staff release a held erased-household debit
- say when a lost dispute refuses a staff refund, and offer only what it left
- print an old three-letter timezone as its zone in the update window check
- warn once per pack and language about an unlisted language
- clear an erased member's languages and public requests in a catch-up step of its own
- load a content pack that names a language that isn't listed
- finish lesson refund jobs, reserve refunds and word the email after a partly lost dispute
- send no failure notice for a held debit of an erased household, and hold late imports and intents
- let a key save's requeue leave a skipped event as it was, and make a redelivery wait for the catch-up
- run the browser checks on bundled headless Chromium
- let two removals of one gym's local uploads run at once
- cut keys from absolute-form and encoded paths and the Referer query in Caddy's logs
- record returns of a debit under another Stripe customer and every expired page
- let the language test wait for the app's own reload
- keep a display document's file when app processes' clocks differ
- keep the restore check's three tries and always record a result
- let the owner record a flagged bank debit whose charge attempt failed
- remove people without deadlocking with a link, and hold erased debits
- recover every Stripe event a saved key can, and say so in System health
- keep Stripe disconnects and expired payment pages in tables
- settle the rare cases of two payment pages opened at once
- refund or ask for what a lost dispute left of a lesson's payment
- keep a refund staff record while Stripe reports a failed one
- send a deferred announcement text after the gym gets a longer name
- don't lose one of two quick changes to gym displays
- free a demo slot when storing a visitor's ticket fails
- don't end the check after a restore without running it
- never hand out a Checkout that another tab has just closed
- keep erasures and join cleanup from deadlocking with links
- ask staff to repay only what a Stripe disconnect left owed
- offer recording a flagged bank debit only when it can be recorded
- lose no join or payment event after a Stripe disconnect
- keep a lesson refunded by hand from showing too much owed
- offer recording a settled bank debit only for a customer mismatch
- give a disconnect's unfinished catch-up the shared reason
- give the right answer while an upgrade's catch-up is unfinished
- save the browser's language and keep work through a language reload
- list members for promotion by name and run the phone-width checks
- refuse what can't work on a multi-gym install
- refuse future birth dates and read old timezone names everywhere
- give a demo visitor a copy when one is ready
- leave no stalled join or failed event after a Stripe disconnect
- show the right amount owed after a large Stripe refund fails
- recover health tiles and two screens after a failed read
- take locks in order in billing catch-up, erasure and imports
- always hand staff a cancelled lesson's refund after a disconnect
- tell a retry from a refund recorded by hand
- keep idle proxy connections open longer than the proxy does
- leave a cancelled lesson's card refund to staff after a Stripe disconnect
- keep import loops from leaving a catch-up step doing nothing
- keep closing an erased household's payment page through a long outage
- keep a repeated gym create from handing ownership back
- keep staff languages right on login, health tiles and signed links
- read old three-letter timezone names as the zones they stand for
- keep a people import to its preview and free of household deadlocks
- rebuild refunds, bank debits and Stripe state correctly in the catch-up
- catch a gym up before refunds, card returns and Stripe changes
- run the upgrade catch-up after a quick second upgrade
- refuse mistyped birth years and keep what a refused form held
- run the public page checks and keep captures and the image cache steady
- read catch-up step actions when used, not when their modules load
- keep a multi-gym migrate without a mode from adopting v1 secrets
- keep the demo pool right through a flavour change or failed hand-out
- catch a gym up before more staff, operator and job actions
- keep the demo leaderboard up with the week
- keep language changes from dropping what someone typed
- finish what an erasure left behind for cards, languages and the daily check
- keep voids, reminders and join cleanups from deadlocking with a payment
- keep Checkout starts from closing or misreporting another tab's page
- correct display and timer messages and codes after changes
- say what happened on staff screens after a failed read or save
- except three reviewed advisories in the PostgreSQL and Caddy images
- fit the podium on a 1080p screen when first names are long
- fit the podium on a 1080p screen when many members tie
- audit every accepted cover email and send none after class
- stop tests failing by chance or missing a fault
- make the demo's check-ins, invoices and pictures believable
- keep signed-link and setup pages' language and messages
- keep the portal's lessons, visits and languages right
- make staff screens say what the server answered
- keep new timer keys from an old display link
- keep System health's charge run and lists readable
- keep two Checkout starts for one invoice from deadlocking
- store every image build stage from the scan only on main
- clear removal reasons of a member erased while rolled back
- never apply a retried class credit adjustment twice
- run the two unused-upload sweeps daily instead of hourly
- don't offer a rank below the one a member holds on the system
- follow the requested language on signed-link and setup pages
- keep System health from hanging on a silent read or warning too early
- say when portal lists can't be read again and hide their actions
- name the cause of refusals on staff screens and fix two layouts
- clear small development and test snags
- say which signer fields a refused signature needs and show the message
- keep end-to-end specs independent of the weekday and compare whole lists
- offer retries in gym display settings and tidy the leaderboard
- keep timer settings errors, wait when rate limited and translate packs
- don't promote sample members twice when an older demo gym is seeded again
- keep an erased customer ID while a card detach still needs it
- deleting a mistaken member removes the Checkout session rows of its links
- account for the unsaved payment methods household key in the member deletion test
- review the rollback of the billing state check constraints
- let a household's one adult decide the shared address's language when no payer login is linked
- frame the ready member in full in the product page's ranks pictures
- say when ranks, portal access and member pages couldn't be read again after a save
- keep a ?lang= page's language for its life and mark the currency refusal
- keep the demo's default showcase host served when the default flavour changes
- show a member ready for promotion in the demo's ranks pictures
- keep cancelled-class tags and profile fields in shape and recapture the demo screenshots
- recapture the demo page's screenshots with US English date fields
- name an imported visit without a class in the portal progress list
- abandon no customer redaction while another job for its customer waits
- make a suspended gym's notice readable in dark mode
- find a promotion's notice job by its payload in the runtime test
- wire the booking delivery into the services that promote a member
- word a check-in without a class for any kind of gym
- send waitlist promotion notices at once when a member can book again
- close a scheduled failure issue only on a pass that proves a fix
- count a health tile's unsettled reads across languages
- compare a release with the updater's own version when it updates itself
- keep portal screens and health failure lists after a failed background read
- write an import run in the language its starter saw
- leave a newer portal Checkout start's link alone
- give billing staff notices each staff member's language
- answer core's setup refusals in the wizard's language
- keep a settings link on its panel when a later panel fails to load
- an announcement text fits the limit in every shipped language
- word price change refusals in the reader's language
- answer sign-in routes in the request's language
- cut a leaderboard photo's reference from Caddy's logs
- show the date of birth as a date on the view-only member page
- write the invoice lines the app adds in the gym's language
- the setup wizard forgets a country choice setup has used
- write sign-in email change mails in the reader's language
- give demo gyms a country and fit the country card to an established gym
- choose one language for a household's notices
- let a saved language win after sign-in and keep unlisted ones
- say which sign-up field is wrong on the public forms
- match the hour format across a time range and keep churn plain in the CSV
- erasure clears a member's language, and the member page shows it
- cover request emails read addresses once and count what they sent
- tell a gym without ranks from a member with none yet
- flavour captures show a ready member and the sample student's week across days
- demo sample text fits the schedule and beginners' classes sit in beginners' programs
- keep the demo refill going across flavours, and a sandbox its flavour
- answer a signed link in its reader's language
- follow the sandbox's flavour in the demo's start page and screen links
- show a message's numeric count formatted for its reader
- open no v1 value in a multi-gym install's migrate step
- translate the first charge run messages into Brazilian Portuguese
- give a new gym's first charge run a day before warning
- clear code scanning alerts on the operator token and two tests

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

- Migrations: yes; take a pre-upgrade snapshot.
- Rollback floor: 1.2.0.
- Manual steps: review and copy the changed host files before updating: deploy/Caddyfile, deploy/compose.yaml, deploy/install.sh, deploy/lib.sh, deploy/rotate-key.sh, deploy/update.sh. Reload systemd if a unit changed. See deploy/README.md.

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
