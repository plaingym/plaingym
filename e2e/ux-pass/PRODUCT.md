<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Product page screenshots

From the repository root, with pinned Node and pnpm, Docker running, and root and
`e2e` dependencies installed:

```sh
node e2e/ux-pass/product.mjs
```

Commit source changes first: the existing runner builds from `git archive HEAD`.
Install Chromium with `pnpm --dir e2e exec playwright install chromium` if needed.
Keep `E2E_LOOPBACK` when running beside other stacks. The command reuses the UX
pass's Compose install, sandbox fixture, seed, sign-ins, screen inventory and
settling helper. It runs only the product project and refuses CI execution.
`E2E_IMAGE` can reuse an image built from the source being captured.

The capture builds its image as the plain release version in `package.json` (the full commit stays the image's
revision), so the pictured footers read as a release's, such as `v1.2.0`, and name no commit: a new commit alone
doesn't change them. An image supplied by `E2E_IMAGE` shows whatever version it was built with, so build one for the
committed sets the same way. Other images keep the version their own build gives them.

One run pictures every screen once for each language pack `locales/languages.json` marks
`maintained`: English, then each other one. `--language <tag>` pictures one of those
alone (`node e2e/ux-pass/product.mjs --language pt-BR`). `--flavour <id>` captures another
demo flavour's screens (**Another flavour's screenshots**, below). Without it, the run
refreshes the product page's committed sets.

Before each language's pictures, the capture saves it as the capture gym's own language
(**Settings → Gym details**, language and region; the gym's country and currency stay), so
every screen reads in it, the kiosk and the gym displays included, which ignore a
visitor's choice. The seeded data stays as it is. Each language is pictured in a Chromium
started in it (`--lang`), so the browser's own month and date fields read in it too. The
capture checks each page's `lang` and finds controls by that language's messages.
The English pictures' fields read in the US form whatever the workstation's regional
settings. `--lang=en-US` alone doesn't do that on Windows, where Chromium words the fields
of any English tag by the workstation's regional format, so that browser also runs the
Blink feature `LangAttributeAwareFormControlUI`, and before each picture the capture gives
every date and time field `lang="en_US"` and builds it again. It checks that each date,
month, time and date-and-time field shows its own value the US way (month first, a
12-hour clock), on a sample page before the first English picture and then on every
pictured page, and fails if a Chromium update stops this working. No machine setting
needs changing.
An unmaintained or unknown tag is refused with the list, before anything is built.

`product.mjs` sets `CAPTURE_CLOCK_INSTANT` to the most recent Monday 12:00 UTC
at or before the run starts, so the sample week looks the same on every refresh.
The instant controls three things: the disposable demo container's JavaScript clock
(frozen by the capture overlay), each Playwright page's clock, and the waiver link's
expiry (one day later). It doesn't change PostgreSQL's `now()` or the browser's
cookie jar, which keep real time. The normal UX pass uses live time. The clock
shim is mounted, never included in the app image. No production clock or setting
changes. The capture overlay refuses a missing or unparsable `CAPTURE_CLOCK_INSTANT`
before any image build.

The pictures' browsers run with `--disable-partial-raster`. Without it Chromium repaints
only what changed as a page loads, so the smoothing along borders, corners and letters
depends on the order things arrived in, and a recapture changes pictures of pages that
didn't change.

`node --test e2e/ux-pass/product.test.mjs` checks the instant, the clock shim, the
`--flavour` and `--language` options, the date fields' US wording and the overlay without
Docker; Repo compliance runs it on every push.

The fifteen screens go to `apps/server/src/demo/screenshots/` as WebP at 1x and 2x,
in light and dark. Portal, private lesson, languages and waiver screens are 390×844, kiosk 768×900, the gym
displays' weekly leaderboard 1280×720, and admin/public join screens 1280×900. The Health
overview is 1280×490, excluding variable disk and version details below the first
row. The gym displays screen is the leaderboard in the Podium style with the seeded
avatars: the capture waits for them and leaves out the demo's style switcher, so it shows
the board as a gym's screen does. The start page shows the same images as its
leaderboard picture. The credentials screen is the owner's **Credentials** report (`/admin/reports?report=credentials`)
with the seeded types and records. The packs screen is the ranks page of a judo club, a private copy of
the `judo` flavour, which the capture's demo runs beside `bjj`. The private lesson screen
is the portal's booking form with tomorrow's open times. The portal screen is the student's
progress page, scrolled to their year of attendance. The reports screen is the owner's
attendance report, scrolled to when the gym is busy. The languages screen is the
portal's class schedule: in the English set it reads in the next maintained language, and
in another language's set in that language. So after a run of that language alone, run
`--language en` too, or the English page keeps its old picture. The admin, portal, kiosk, gym display, public join page and signed waiver form
follow the device theme in a fresh browser context. The capture checks the applied color scheme before taking each screenshot.
`apps/server/src/demo/screenshots.json` records the English set's dimensions and
content-hashed names. `screenshots.localized.json` beside it records the other sets, by
language tag; their file names carry the tag after the screen's name
(`members-pt-br-light-1x-<hash>.webp`). The product page shows its own language's set,
and the English one in a language that has none; `landing.test.ts` requires a set of the
same screens for every maintained pack, so marking a pack maintained needs a capture. The
start page's leaderboard picture follows its page's language the same way. If a dark WebP matches the light WebP
byte for byte at the same density, both entries point to the light file. The product page
uses one source set when both densities are shared. A complete run removes obsolete
captures; a run of one language keeps the other maintained sets.
The root `README.md` uses the English 2x images. Update its file names after a refresh and
include a dark source only where the 2x variants differ. `readme.docs.test.ts` checks
those references against the manifest. Review the images before committing:
only seeded people and data belong here, never tokens, QR credentials or device
registration screens. The waiver uses a new seeded signer; no bearer URL is pictured.
Each file must be under 200,000 bytes. Sizes also go in `e2e/coverage/product-capture.json`.
Billing uses the plan catalog: invoice sequence numbers can vary with concurrent
seed work. The ranks screen is scrolled to promotion readiness and progress. The app lists
promotion rows by name, so every run pictures the same order. The list is opened on the
program and target rank that show a member ready for promotion soonest; the run fails if
no ready member is in the picture.

The runner removes its stack with `down --volumes --remove-orphans` and removes its
unique capture image unless `E2E_IMAGE` supplied it. Cleanup has a two-minute timeout.
An interrupted process may need its `plaingym-e2e-<id>` resources removed manually;
never remove another run's resources.

## Another flavour's screenshots

```sh
node e2e/ux-pass/product.mjs --flavour judo
```

This captures the same screens from a sample gym of that demo flavour (the flavours are
described in `apps/server/src/demo/README.md`). The capture's demo runs only that flavour
(`DEMO_FLAVOURS`), and the pictures come from a private copy of it, seeded as its
showcase is. The `packs` screen is left out, so a set has fourteen screens, or thirteen for a
flavour without ranks, which has no `ranks` screen either. In the others, the `ranks` screen is opened and checked as in the product page's own set.

Everything goes to the git-ignored `e2e/coverage/product/<id>/`: the images,
`screenshots.json`, `screenshots.localized.json` and `product-capture.json` (sizes). The
committed `apps/server/src/demo/screenshots/`, both manifests and the root `README.md`
stay as they are. A complete run removes that folder's obsolete captures. The languages
(`--language` works here too), the clock, the checks on each picture, the size limit and
the cleanup above are the same. An unknown or missing id is refused with the list of
flavours, and any other argument with the usage line, before anything is built.

## Manual page review without Docker

Install Chromium, Firefox and WebKit under `e2e`, then run from the repository root:

```sh
pnpm --filter @plaingym/server exec tsx ../web/src/features/demo/product.browser-check.mjs
node apps/web/src/features/demo/landing.browser-check.mjs
```

The first checks the real renderer and committed assets in three browsers, both
themes and 360/1280-pixel viewports. The page's content security policy allows
only the current content-hashed phone menu script. The check disables JavaScript
in Chromium to exercise the native controls. Firefox's automation evaluation can
stall with that context setting. The check exercises every popover's image, close control, Esc, and
returned focus, plus outside click on desktop. It checks CSP and page overflow
and enforces the 300,000-byte initial HTML, CSS and JavaScript budget.
The second reviews the sandbox start page and menu with fixture discovery.
Images and JSON results go in `coverage/demo/product/` and `coverage/demo/browser/`.
Product review images come from Chromium and Firefox. WebKit runs every layout,
image and interaction check without exporting screenshots: Playwright's WebKit
screenshotter injects an inline `body {}` stylesheet even with caret hiding off,
which would create a tooling-only CSP violation. The page's policy is never relaxed.
