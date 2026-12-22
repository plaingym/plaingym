<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Gym displays

The gym's display pages for its tablet or TV, behind its one display link (`docs/gym-displays.md`; the
protections are in `docs/security-model.md`, "Display link").

## The link

`link.ts` holds the gym's one link in `display_settings` (one row per gym, made on its first change; revision 0
until then). `createDisplayLinkService` reads it, creates or replaces it (Regenerate) with 32 random bytes as
base64url, and removes it, under the row's revision; each change writes a `display.link.*` audit whose before and
after hold only whether the link was on and when it was made. `matches(gymId, token)` checks a well-formed token
against the gym's own in constant time.

Creating with `changeTimerAddresses` also gives every timer a new public key, in the same transaction
(`replaceEveryTimerKey`, `areas/timers/service.ts`): the settings row is locked first, then the timers in ID order,
and a stale revision or any failure changes nothing. Removing takes no such choice.

`link.routes.ts` serves `GET`, `POST` and `DELETE /api/displays/link` under `displays.manage`, each `no-store`.

## Display pages

Every page under `/display/{token}` mounts the one shared middleware, `displayAccess()` (`link.ts`), after tenancy
has resolved the gym from the host. It sets `Cache-Control: no-store`, `X-Robots-Tag: noindex, nofollow` and
`Referrer-Policy: no-referrer`, lets the request through only for the gym's current token, and answers anything
else with a 404. Wrong tokens count per gym and client address, in a local bucket and in the shared rate-limit
store (`display.link.failures`); from the 11th in a minute every display request from that address is a 429 (in
another app process, from its first refused wrong token on; the limit in `docs/security-model.md`, "Display link"). The
token is never logged, audited or put in an error.

`hub.routes.ts` serves the hub, `GET /display/{token}`: the gym's name and the tiles of every provider in
`routes.ts`'s `tileProviders`, in their `order`, or "Nothing to show yet". Once every tile is read it checks the token
again and answers 404 if the link has changed, so a request on the old link that overlaps a Regenerate never gets the
timers' new keys. `hub.page.ts` holds the page and
`displayLayout`, the shared shell of every display page (strict CSP from `displayPageDirectives`, the public
stylesheet, the source code link).

Each display page has its own route file, which exports its `routes` and a hub tile provider (`tiles.ts`):
`leaderboard.routes.ts`, `documents.routes.ts` and `timers.routes.ts`.

A display is a shared screen, so each page's route renders it under `withLocale(personLocale(null, context.gym), ...)`:
the gym's language and formats, never the browser's or a `?lang=` choice. The hub's tiles are read inside it.

`leaderboard.routes.ts` serves the weekly leaderboard, `GET /display/{token}/leaderboard` (not found while the
leaderboard is off; in a demo sandbox, `isDemoGym` from the demo request guard's snapshot of the request's gym, it adds
the style switcher and draws the style `?style=` names, saving nothing), each shown member photo, `GET /display/{token}/leaderboard/photos/{photo}` (not found while
the leaderboard or its photos are off), its hub tile (only while on), and its settings, `GET` and
`PUT /api/displays/leaderboard` under `displays.manage`. `leaderboard.ts` holds the settings service (the switches,
the board `style`, one of `leaderboardStyles`, and `showPhotos`, audited as `display.leaderboard.updated`; only the two
settings routes add `undatedMembers`, the members only a missing birth date leaves out) and the week's query: one `forGym` transaction on `attendances_gym_occurred_at_idx` that returns only first names, last
initials (the kiosk's `lastInitial`), initials, each entry's count and check-ins per gym-local day (Monday to
Sunday), its `photo` path (null for initials), and the gym's totals: check-ins per day this week and last week and
last week up to the same weekday and gym-local time (`sameTimeOn`), counting every kiosk and coach check-in at the
gym, naming no one. The query makes a `photo` path only through its `photo` option, which the page passes while
`showPhotos` is on and the gym's uploads are configured, and only for a member with a photo and
`leaderboard_photo` on; `entriesOnly` skips the per-day counts and totals.

`leaderboard.photos.ts` makes and answers the photo paths. A reference (`leaderboardPhotoReference`) is an
HMAC-SHA256 keyed by the display link token over the gym, member, photo key and hour
(`leaderboardPhotoWindowMs`), so it names none of them. `readLeaderboardPhoto` reads the board's entries again with
the page's rules and accepts the reference only when it is an entry's photo for this hour or the last, then reads
the object from the gym's uploads: under the member's own photo prefix (`<gymId>/members/<memberId>/`), not deleted, and stored as JPEG, PNG or WebP. A
storage error, midway through the object too (it is read whole before the answer starts), is answered as not found,
with a `displays.leaderboard.photo_unreadable` log line (the gym and the error; never the link or the key), at most one
per gym every 5 minutes (`leaderboardPhotoWarnEveryMs`, remembered by each server process). The route
serves it with its stored type, `nosniff` and a sandboxed policy, under the display middleware's headers. The
runtime passes the gym's uploads with `configureLeaderboardPhotos({ uploadsFor })`; until then (and in tests that
pass no `uploadsFor`) the board shows initials only.

`leaderboard.page.ts` renders the page frame and draws the board through the gym's style's renderer
(`BoardRenderer`; `leaderboardBoards` in `leaderboard.routes.ts` maps each style to one). It also holds what every
style draws with: `listBoard` (the List board), `avatar` (the initials, with the photo over them, marked
`data-avatar-photo`; hidden from screen readers),
`checkinColour` (the one theme colour for check-ins), `chartText` and `placesText` (a chart's numbers as text for
screen readers), `emptyBoard`, `dayLabel`, `weekdayName` and `todayIndex`. Each other style has its own file,
`leaderboard.podium.ts` (the top three on gold, silver and bronze steps, places below as SVG bars against the
leader's count, since the display pages' policy allows no inline style), `leaderboard.pips.ts` (a dot per
check-in, today's ringed), `leaderboard.week-grid.ts` (each entry's seven day cells), `leaderboard.race.ts` (a bar
per place as an SVG width, with each row's check-ins through the week and its `data-move-key`, the name it shows)
and `leaderboard.pulse.ts` (only `totals`, never an entry, its columns as SVG); the public stylesheet scans these
files too (`public/links/styles.build.mjs`). The page has no timed reload: its board sits in
`[data-refresh-region]` and `refresh.browser.ts` (plain browser JavaScript in a string, no build step, served by
`leaderboard.routes.ts` at `GET /public/displays/refresh.js` with the display headers) reads the page again every
60 seconds while visible and not paused, and swaps in the new board without reloading the document. It offers
**Pause updates** / **Resume updates** (Resume reads at once); on a 404 it removes the board, says the page is no
longer available and reads no more, so a screen on an old link sends at most one more wrong token; on a 429 it
waits for `Retry-After`; a failed read keeps the board until the next interval. It hides a photo that fails to
load, so the initials under it show (the policy allows no inline handlers). The same script moves the Race
board: it replays the week on load and every 5 minutes (not while paused or hidden), slides rows that change
places after a read, and moves nothing under `prefers-reduced-motion`.

It also fits a board to a wall screen (at least 1024 px wide, in landscape). On one shorter than 1000 px it marks the
page `data-short-screen`, under which the styles draw tighter (`lg:in-data-short-screen:` classes). A list of rows
marked `data-page-rows` whose page still doesn't fit is shown a page at a time, turned every 10 seconds: the rows of
other pages carry `data-paged-out`, which `pageRow` styles as screen-reader-only, so no place leaves the document. A
two-column list adds `pagedColumns`, so a page's rows fill row by row. When every row fits one page only that way, the
script first tries `data-stacked`: two columns that each stack on their own row heights, reading down, kept if the page
fits, else `data-paged` again. A new board style with a list of places marks
both.

From `lg` the display pages' header is one line (`displayLayout`) and each board's rows are tighter, with Pips in
two columns, so ten places fit a 1920 × 1080 screen with ordinary names and up to 20 check-ins a member;
`e2e/specs/display-leaderboard.spec.ts` draws every style at that size, at 1280 × 800 and at 360 px. On the podium, a step holding
seven or more members while another step or the bars share the board is drawn smaller from `lg` (every member still
shows), so a long tie fits that screen too; one step holding the whole board is not drawn smaller for its size. A first
name taking more room than eleven plain lowercase letters anywhere on the podium (`isLongName`: capitals and `m`, `w`,
`M`, `W` count for more, a first letter counts at its own weight except a plain capital, which counts 1, and an East Asian wide character counts 2, so every name of twelve characters or more is long, and a name of
eight characters or fewer never is unless it has a wide character) widens the chart by 13rem on each side from `2xl` (a 1080p
TV has the room), and a step of three or more holding such a name draws its names smaller from `lg`, even when it holds
the whole board; no name is cut off. The stylesheet build splits class names at commas, so an arbitrary value with one
(`min(a,b)`) emits no CSS. The same spec checks long names there, tied and not.

The display link's timer page reads the timer's public state, which `displayAccess()` doesn't gate, so its script
(`areas/timers/screen.browser.ts`) also reads its own page once a minute while visible and stops the same way on a
404. The hub and document pages don't read by themselves.

`timers.routes.ts` gives a tile per timer, oldest first, with its rounds and rest, and serves, behind
`displayAccess()`:

* `GET /display/{token}/timers/{key}`: the timer screen (`areas/timers/screen.page.ts`) with Start, Pause,
  Resume and Reset and a link back to the hub. It reads the state from the timer's public state path.
* `POST /display/{token}/timers/{key}/run`: one run action (`timerRunRequestSchema`: the action and the run
  revision, nothing else) on that gym's timer with that key, answering the state after it. A stale revision or an
  action that doesn't apply is a 409; another gym's or an unknown key is a 404. Run actions aren't audited. The
  demo showcase's guard refuses it as read-only before it runs.

## Documents

`documents.ts` is the documents service: list, upload a file, create, update, delete and reorder, each change
audited (`display.document.*`) without the text or the file's key. An upload is checked when it arrives (a PDF by
the waiver template checks in `infra/pdf/document.ts`, an image as a PNG or JPEG by its bytes) and stored under
`<gymId>/displays/documents/<id>.<pdf|png|jpg>`; a create or update names it by key and digest, and the service
reads it back and checks it again. A gym keeps at most 50. Create, update, delete and reorder first lock the gym's
`display_settings` row (`lockDocuments`; it never changes an existing row, and a gym without one gets an empty row,
so its display link state then reads revision 1 rather than 0; **Settings → Gym displays** reads that state again
after each saved document change, with the link's actions and the leaderboard's **Save** off until it has answered (as
each is while the other is sending a change, since they share the revision), so
the next change sends the current revision, and if that read fails, the
next link change or leaderboard save makes it first: a link change is still refused when somebody else changed the
link, and a leaderboard save when somebody else changed the leaderboard's settings). Create and update then check,
under that lock, that no other document names the file, and a create counts the documents and computes the position, so
concurrent requests can't share a file or a position. A document names only an upload younger than
`documentFileNamingAge` (23 hours), checked under the lock too; an update sending back its own file is not a new naming
and skips these checks. Replacing or deleting a document marks its old file deleted only if no document names it and it
was already `documentFileSweepAge` (24 hours) old, both judged under the lock: no create or update can name a file that
old, so none names a marked one. Each process judges ages by its own clock; the hour between the two ages covers
processes whose clocks differ by less than that. The mark is made after the change commits (`releaseFiles`), with the
upload's time read from storage then, since storage can't be called inside a transaction; a storage failure is logged
(`display.document.release_failed`) and leaves the change saved. A younger file, or one storage refused, is left to the daily sweep, and a document naming it in
the meantime keeps it. The service needs the gym's file storage, passed once by the runtime with
`configureDisplayDocuments({ uploadsFor, clock })`; without it text documents work and files answer 503.

`documents.sweep.ts` is the daily gym job `displays.documents.sweep` (registered in `jobs.ts`, using the storage and
clock given to `configureDisplayDocuments`): it lists `<gymId>/displays/documents/`, and marks deleted each file
older than `documentFileSweepAge` (24 hours) that no document names, so such a file goes within two days. The hour
between the two ages is why it can read the names without the lock: a transaction naming a file, together with the
difference between two app processes' clocks, stays far inside it.
Marking twice changes nothing. A file storage won't mark is logged (`displays.document.mark_failed`) and the others are
still marked; the run then fails with the first error.

`documents.routes.ts` serves the staff API (`displayContracts`, under `displays.manage`; the upload is multipart,
up to `documentUploadBytes`, 10 MiB plus framing, the same constant as its `core/body-limit.ts` entry, which answers
an oversized body with the route's own too-large reason, each gym
gets 10 a minute, and one over 1 MiB counts in the app's limit on large uploads running at once, whose `busy` answers
the 10 don't count and which ends an upload that arrives too slowly, `core/app.md`)
and, behind `displayAccess()`, `GET /display/{token}/documents/{id}` (the page from
`documents.page.ts`: text escaped in paragraphs, an image filling the screen, or a link to a PDF, whose words also
point to its QR code in Settings except on the demo showcase, where Settings shows none) and
`GET /display/{token}/documents/{id}/file` (the stored file inline, with the waiver template document's sandboxed
policy and per-address read budget, `documentReadLimit()`). Its hub tiles follow the gym's order; a PDF's tile opens the file.
