<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Round timers

A gym's round timers (`round_timers`; `docs/gym-displays.md`). `routes.ts` holds the staff routes under
`timers.manage` (`/api/timers`, `/api/timers/{id}`, `/api/timers/{id}/public-key` and `/api/timers/{id}/run`) and
spreads in `screen.routes.ts`, the public timer screen. The list answer carries the server's time (`serverTime`),
which the admin's control panels correct their clock by. Each open **Settings → Timers** screen reads the list every
second, so that read doesn't count toward the app's flood limit: it is limited to `timerListLimit` (720) reads a
minute per client address, counted before the sign-in and permission checks, and before gym resolution on a
single-gym install (`core/app.ts`). Every other staff timer route counts toward the flood limit. A change refused
as a conflict there says whether the list was reloaded; where the read didn't work, the message changes once a later
read does.

`service.ts` lists, reads, creates (at most 50 a gym, under an advisory lock; a random 128-bit public key), edits
(resets the run, keeps the key), gives a new public key (`newPublicKey`: under the row lock and the timer's
`revision`; the old key is not found from then on, the run and run revision are kept) and deletes timers, each
change audited without a key; run actions go through `run.ts`. `replaceEveryTimerKey` does the same key change and
audit for all of a gym's timers inside a caller's transaction, holding the creation lock and locking the rows in ID
order (the display link's Regenerate uses it). `presets.ts` serves `GET /api/timer-presets`
(`timers.manage`): the `timerPresets` of every content pack in the catalog, grouped by pack, the gym's applied packs
first, each pack named and sorted in the request's language (preset names stay as the pack file has them). They are
read from the pack files, never stored.

## Runs

`run.ts` keeps each timer's run in its row: `run_status` (`idle`, `running` or `paused`), `run_started_at` while
running, `run_elapsed_ms` counted before it, and `run_revision`. `nextRun` gives the run after an action, or null
when the action doesn't apply: Start needs an idle or finished run and starts from the top, Pause a running one
(keeping the time counted, never more than the run's length or less than before), Resume a paused one; Reset
always applies. `createTimerRuns().apply` locks the row, refuses a stale run revision (409) and an action that
doesn't apply (`conflict`), and moves the run revision on; another gym's timer or a malformed public key is not
found. Saving a timer's settings resets its run with `resetRunColumns()`. Run actions aren't audited.

The phase a screen shows (get ready, each round with its warning, each rest, finished) and its seconds left come
from `timerPhaseAt` in `@plaingym/shared/timer-phase`, from the timer, the run and the server's time.

## The timer screen

`screen.ts` (`createTimerScreens`) reads a timer's state by its public key within the request's gym, applies a
run action by key through `createTimerRuns`, and lists the gym's timers for the display hub; a malformed, unknown
or other gym's key is not found. `screen.routes.ts` serves, with no sign-in and each answer `no-store`,
`noindex` and `no-referrer`:

* `GET /timer/{key}`: the public page (`screen.page.ts`), with no controls, under its own strict policy
  (`timerScreenDirectives`: scripts, styles and reads from the app only).
* `GET /timer/{key}/state`: the timer's settings, run and the server's time (`timerStateOf`), limited to
  `timerStateLimit` (720, room for ten screens reading each second) reads a minute per client address. These reads
  don't count toward the app's flood limit, and a single-gym install refuses a read over their own limit before it
  looks up the gym (`core/app.ts`).
* `GET /public/timers/screen.js`: the page's script (`screen.browser.ts`).

The display link's timer page and its run action live in `areas/displays/timers.routes.ts` and render the same
page with `runPath`, which adds Start, Pause, Resume and Reset. Both pages are in the gym's language and formats,
whatever the screen's browser asks for.

`screen.browser.ts` is the script's source, and takes the phase from the same `timerPhaseAt`. `screen.build.mjs`
bundles the two, with no other code (the build test fails on any other input, so other imports there must be types),
into `timer-screen.js`. `pnpm build` and `pnpm dev` make it with the signed-link assets (`buildLinkAssets`,
`public/links/README.md`), and the app reads `./public/timer-screen.js` from the server's working directory once per
process: a missing file is logged and answers 503. `screen.browser.test.ts` runs the cases against the built bundle.
After changing the script or the phase rule, rebuild (`node apps/server/src/areas/timers/screen.build.mjs
apps/server/public` for a development server) and restart.

The script reads the state each second while the page is
visible, keeps the server-minus-device clock offset of the quickest of its last ten reads, redraws five times a
second, plays Web Audio beeps only after the first tap, holds a wake lock, offers full screen, and posts run
actions without cookies. On the demo showcase's read-only refusal (`demo_showcase_read_only`) it runs the
countdown in the browser only and shows the showcase note. On a screen with controls it also reads its own page
(the run path without `/run`) every `timerLinkCheckIntervalMs` (a minute) while visible, since the state it reads
isn't gated by the display link: a 404 there or on a run action, with the timer still there, says the page is no
longer available and stops every read, so a screen on a replaced link sends at most one more wrong token; a 429
waits for `Retry-After`.
