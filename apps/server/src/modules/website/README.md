<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Website module

The optional public website: one theme, server-rendered with Hono JSX from the
gym's own data. A gym turns it on and off with `gyms.website_enabled` (Settings →
Gym details). The module registry checks that switch on every request, so while
it's off the public website routes answer 404. The authenticated settings API
stays available so owners and admins can prepare the site before publishing.
The module registers these staff-only routes through its `settingsRoutes` field;
the registry mounts them independently of the gym's switch. Core and settings
areas do not import this module.

## Pages

| Path | Shows |
| :--- | :--- |
| `/` | Home: the gym's name, tagline, calls to action (`/trial`, `/join`, `/portal`), the first photo, the about text, active programs, the other photos as a gallery and the address. |
| `/programs` | Each active program with the weekly classes linked to it. |
| `/schedule` | The weekly class templates by weekday, Monday first, as local wall times in the gym's timezone, then **Changes this week**: the week's (Monday to Sunday, in the gym's zone) sessions that differ from the timetable as it stands, by date: cancelled ones, one-off ones (no template, including those left by a deleted template) and moved ones (not at their template's weekday and time, including this week's occurrence moved into another week). A session that runs as the timetable says isn't listed. Each class shows its class tags' names as badges (on `/programs` too). A coach is named only when their staff profile is public. |
| `/plans` | Active plans in the gym's currency, by name (the join page's order), with "+ tax" when an attached rate adds tax on top (the join page's rule), the sign-up fee, trial days and minimum term. |
| `/coaches` | Public staff profiles: name, rank, bio and photo. |
| `/contact` | Address with an OpenStreetMap search link, public phone (`tel:`) and email (`mailto:`). Missing details use visitor-facing fallback text; owner guidance stays in the admin. |

Every page links to the core public pages (`/trial`, `/drop-in`, `/join`, and `/privates`
while the gym has private lessons on, in the footer and beside the drop-in button), the
member portal and `/source`. With the website off, core's `GET /` handler
(`public/pages/pages.routes.ts`, `createRootRedirect`) sends `/` to `/portal`; it
is mounted first and hands the request on while the website is on.
The home page's program labels wrap long names, including text without spaces,
so a program added in the admin cannot widen the phone layout.

Supporting routes: `/website/theme.css` (the brand color, validated
as `#rrggbb` before it reaches CSS, and its light tint, with black or white text chosen for contrast;
the pages link it as `?v=<color content hash>`, and a request whose `v` matches is cached
as immutable, any other revalidates),
`/website/photos/{photoId}` and `/website/coaches/{staffProfileId}/photo` (streamed
from the gym's uploads; a coach photo only while the profile is public), and for
search engines `/sitemap.xml`, `/robots.txt`, canonical links, a description and
Open Graph tags on each page, and `LocalBusiness` JSON-LD on the home and contact
pages. The core public pages stay `noindex` and out of the sitemap.

The logo is core's `/public/pages/logo/{version}`. The pages address it by a short
hash of the logo's key, so the address changes with the file and survives settings
saves (the one search engines keep and an open page holds). Only the current key's
hash is accepted; a matching image is cached for one year as immutable. A page view
reads the `gyms` row once, for the gym and the module's settings together.
Public images (the logo, photos and coach photos)
share one helper, `serveGymImage`: the gym's own key, a PNG, JPEG or WebP, at most
2 MB, else 404.

## Structure contract

Every landmark and repeated item of the pages carries a `pg-` class beside its
Tailwind classes. These are the names a gym's own stylesheet can target; they
have no style of their own. [`structure-contract.json`](structure-contract.json)
lists each one with its pages and what it contains, and the table below is the
same list: contract version 1. A hook appears on a page when the thing it names
does, so a gym without a logo has no `pg-logo`. The skip link has no hook.

The hooks are a promise to stylesheets written against them. Removing or
renaming one, taking it off a page or changing what it means is a breaking
change: raise `version` and say so in the release notes. Adding a hook keeps the
version. `site.structure.test.ts` renders every page, filled and empty, and fails
when a page's hook names, the JSON file and this table disagree. It doesn't check
which element carries a hook, so check that by hand when you move markup.

| Hook | Pages | What it contains |
| :--- | :--- | :--- |
| `pg-page` | all | The `body`: the whole page |
| `pg-page-home` | home | The `body` of the home page |
| `pg-page-programs` | programs | The `body` of the programs page |
| `pg-page-schedule` | schedule | The `body` of the schedule page |
| `pg-page-plans` | plans | The `body` of the memberships page |
| `pg-page-coaches` | coaches | The `body` of the coaches page |
| `pg-page-contact` | contact | The `body` of the contact page |
| `pg-header` | all | The `header` landmark |
| `pg-header-inner` | all | The header's centred row: brand, header actions and phone menu |
| `pg-brand` | all | The home link: logo and gym name |
| `pg-logo` | all | The logo image, when the gym has one |
| `pg-brand-name` | all | The gym's name in the header |
| `pg-header-actions` | all | Wide screens: the page links and the sign-in button |
| `pg-nav` | all | The `nav` of page links, once in the header actions and once in the phone menu |
| `pg-nav-link` | all | One page link; the current page's has `aria-current="page"` |
| `pg-menu` | all | Narrow screens: the phone menu, a `details` element |
| `pg-menu-button` | all | The `summary` that opens the phone menu |
| `pg-menu-panel` | all | The open menu: the page links and the sign-in button |
| `pg-main` | all | The `main` landmark |
| `pg-content` | all | The stack of the page's own blocks inside `main` |
| `pg-title` | all | The page's `h1` |
| `pg-intro` | programs, schedule, plans | A lead line over a list |
| `pg-section` | home, schedule | A titled section of a page |
| `pg-section-title` | home, schedule | A section's `h2` |
| `pg-card` | programs, schedule, plans, coaches, contact | Any card: program, day, date, membership, coach, contact block or an empty list |
| `pg-card-title` | programs, schedule, plans, coaches, contact | A card's heading |
| `pg-empty` | programs, schedule, plans, coaches, contact | Text that says something is missing |
| `pg-actions` | all | The calls to action: try a class, join and, on some pages, drop-in and private lessons |
| `pg-button` | all | A link drawn as a button: a call to action or a sign-in button |
| `pg-button-primary` | all | The page's main call to action |
| `pg-button-secondary` | all | An outline button |
| `pg-link` | all | An underlined text link in the content or footer, apart from the language and version links |
| `pg-core-link` | all | A link to `/trial`, `/join`, `/drop-in` or `/privates`, button or text |
| `pg-sign-in` | all | A link to the member portal |
| `pg-phone` | all | The gym's phone link, in the footer and on the contact page |
| `pg-email` | all | The gym's email link, in the footer and on the contact page |
| `pg-address` | home, contact | The gym's `address` block in the page's content |
| `pg-hero` | home | The opening block: hero text and first photo |
| `pg-hero-text` | home | The gym's name, tagline, calls to action and sign-in link |
| `pg-tagline` | home | The tagline |
| `pg-hero-photo` | home | The first photo, an image |
| `pg-about` | home | The section with the about text |
| `pg-programs` | home | The section naming the programs, with the schedule link |
| `pg-program-chips` | home | The list of program names |
| `pg-program-chip` | home | One program's name |
| `pg-gallery` | home | The photos section |
| `pg-gallery-list` | home | The grid of photos after the first |
| `pg-gallery-item` | home | One gallery item, holding its image |
| `pg-visit` | home | The section with the address and directions link |
| `pg-program-list` | programs | The grid of program cards |
| `pg-program-card` | programs | One program: its name and class rows |
| `pg-class-list` | programs, schedule | The class rows of one card |
| `pg-class` | programs, schedule | One class row: time, name, badges, coach and programs |
| `pg-class-time` | programs, schedule | The row's time, with the weekday on the programs page |
| `pg-class-name` | programs, schedule | The row's class name, followed by its badges |
| `pg-class-tag` | programs, schedule | A class tag badge |
| `pg-class-coach` | programs, schedule | The coach line, for a public coach profile |
| `pg-class-programs` | programs, schedule | The line naming the class's programs |
| `pg-class-badge` | schedule | The badge that says how a session of this week changed |
| `pg-class-cancelled` | schedule | A class row for a cancelled session |
| `pg-class-one-off` | schedule | A class row for a one-off session |
| `pg-class-moved` | schedule | A class row for a moved session |
| `pg-day-list` | schedule | The grid of weekday cards |
| `pg-day-card` | schedule | One weekday of the timetable: its name and class rows |
| `pg-week` | schedule | The section listing this week's changes |
| `pg-date-list` | schedule | The grid of date cards in this week's changes |
| `pg-date-card` | schedule | One date's changed sessions: the date and class rows |
| `pg-plan-list` | plans | The grid of membership cards |
| `pg-plan-card` | plans | One membership: name, price and terms |
| `pg-plan-price` | plans | The price per month or year |
| `pg-plan-term` | plans | One term line: trial days, sign-up fee or minimum term |
| `pg-coach-list` | coaches | The grid of coach cards |
| `pg-coach-card` | coaches | One coach: photo, name, rank and bio |
| `pg-coach-photo` | coaches | The coach's photo, an image |
| `pg-coach-rank` | coaches | The coach's rank |
| `pg-coach-bio` | coaches | The coach's bio |
| `pg-contact-list` | contact | The two contact blocks |
| `pg-contact-block` | contact | One contact block, a card |
| `pg-location` | contact | The block with the address and map link |
| `pg-contact-details` | contact | The block with the phone and email links |
| `pg-footer` | all | The `footer` landmark |
| `pg-footer-inner` | all | The footer's centred grid |
| `pg-footer-contact` | all | The footer's gym name, address, phone and email |
| `pg-footer-name` | all | The gym's name in the footer |
| `pg-footer-address` | all | One line of the address in the footer |
| `pg-footer-links` | all | The footer's `nav`: the public page, portal and source links and the version |
| `pg-version` | all | The footer item with the app's version |
| `pg-language` | all | The language switcher, while the gym has it on |

## Security

* **CSP.** Each page sends its own policy: `default-src 'none'`, styles, images and
  fonts from the app's origin, no script except the structured-data block, which carries
  the response's nonce (`script-src 'nonce-…'`), no framing, and reports to
  `/csp-report`. Pages have no inline handlers or styles; the phone menu is a
  `<details>` disclosure, so nothing needs a script. The JSON-LD is serialized with
  `<`, `>` and `&` escaped, so gym text can't close the block.
* **Escaping.** Every gym-supplied string goes through the JSX renderer.
* **Isolation.** Every read runs in the request gym's `forGym` scope, so another
  gym's programs, plans, coaches and photos are invisible. Photos are found by ID
  in the gym's own settings and must sit under its `<gymId>/website/photos/` key
  prefix; coach photos under `<gymId>/staff/`.
* **Customization API** (`settings.manage`: owners and admins): `GET` and `PUT
  /api/website` (text, colors, photo order and descriptions; a photo left out is
  removed), `POST /api/website/photos`, `GET /api/website/photos/{photoId}`
  (private preview, `no-store`), `POST` and `DELETE /api/website/logo`. A
  staff session bound to another gym answers 404. These routes are registered
  through the module's `settingsRoutes`, outside the module toggle. Previews use
  the same gym-scoped `serveGymImage` path as public photos. Saving never enables the
  website; the owner turns it on separately in Gym details. Images are PNG, JPEG or WebP,
  checked by their bytes, at most 512 KiB (`areas/members/photos.ts`), and at most
  eight photos. Each upload is stored under a new key before the save, and marked
  deleted if the save fails; removed and replaced files are marked deleted after the
  save commits (only logos this module uploaded), for the uploads sweep. A storage
  error at that point is logged (`website.release_failed`) and the save still
  succeeds: the file simply waits for the sweep. The request and response schemas
  are `websiteContracts` in `@plaingym/shared/contracts`, shared with the admin.
  Settings responses include a nullable `logoVersion` (the short hash of its key);
  the admin preview and core public pages use that version too.

## Storage

The admin edits the brand color in Settings → Gym details. The other brand tokens
there (accent, background, fonts and so on) don't restyle the website, which uses
the brand color alone. Website links there
and refreshes after another section saves, keeping unsaved text. The theme ignores
legacy accent colors and uses a light tint of the brand color instead. A Website
text save clears any stored accent; legacy update inputs may omit it or send any
value, which is ignored. The read still includes a nullable `accentColor`.
Logo uploads remain in the Website section; General has no raw logo key input
and preserves the uploaded logo when saved. While the site is off the Website
section hides the public link and shows authenticated photo previews; photos remain editable by
description and order. The core public pages still show the logo and public
contact details. All settings reads cancel earlier
ones; a successful save supplies its own revision without another website read.

The pages are written in the request's language, with dates and prices in that
language with the gym's country; what the gym typed (tagline, about text, class,
program and plan names, bios, photo descriptions) is shown as typed. While the
gym's language switcher is on, the footer lists the shipped languages as plain
`?lang=` links (`public/language.page.ts`), each page names every language's
address with `hreflang` alternates (`x-default` is the address without `?lang=`),
and a page asked for with `?lang=` has that address as its canonical one. With the
switcher off there are neither, and `?lang=` changes nothing.

Public contact pages omit missing channels. On `/contact`, a phone and email card
with neither, and a location card with no address, each say so in a short line. Address, phone and
email setup guidance stays in the admin Website section; owners may publish only
the channels they choose.

The text and photo list live in the gym's settings under
`modules.website`, through `areas/settings/module-settings.ts`. Each save takes the
gym revision (a stale one answers 409) and writes a `settings.module.updated` audit
event. The logo key and primary color stay in `gyms.branding`, so the core public
pages use them too; the module saves them in the same revision. Stored text and
photos that don't parse read as empty. In the website settings, a stored logo key
or primary color that doesn't parse reads as unset on its own, and the other
branding keys stay. The website's design has its own table (below); the module has no job.

## Design

A gym can give its website its own look (Settings → Website design, `settings.manage`): one CSS file
of at most 200 KB and up to 40 images (PNG, JPEG, WebP) and WOFF2 fonts, 2 MB each and 5 MB in all,
checked by their bytes. The `website_designs` table (`packages/db/src/schema/website.ts`, gym-owned
under forced RLS) holds at most one row per status: `draft`, `published` and `previous`. A row names
its mode (`extend` loads after the default theme, `replace` drops the shared stylesheet and theme for
a small base reset), its CSS's storage key, SHA-256 and size, its assets (name, key, type, size),
`parts` (empty for now) and a revision. The files live in the gym's uploads under
`<gymId>/website/design/`; the table never holds their bytes.

`design.css.ts` parses an upload with css-tree (MIT) and refuses, naming the reason and line:
`@import`, `url()`, `src()` or an image list naming anything but one of the draft's own uploads by
name, `expression()`, `behavior`, `-moz-binding`, `element()`, escapes in names, text that doesn't
parse, `</style` anywhere, and anything over the size limit. A refused upload stores nothing. The
served CSS is generated from the parsed tree with each `url()` rewritten to `assets/<sha-256 prefix>.<ext>`,
a relative address, and checked once more before it leaves. After every design the app appends
`designGuardCss`, which keeps the footer, the elements around the Source code link (`/source`) and the
link itself displayed, visible and opaque: its selectors weigh two IDs, so a design's rules, `!important`
ones too, can't change those three properties there unless written to outweigh that on purpose. It
covers only those properties: a design can still hide the link in other ways (its size, position,
colour, or another element over it). A design that replaces the theme gets a small base reset (`designBaseCss`)
before it. The version a page links hashes the mode, the stylesheet, the assets and
`designFrameVersion`, which changes whenever this CSS around a design does.

`design.service.ts` changes the draft under a row lock and its revision (a stale one answers 409):
saving the CSS or mode, adding or removing an asset (one a saved CSS names can't be removed),
discarding it, publishing it (the published design becomes `previous`, the one before it is
dropped), rolling back (`previous` and `published` swap) and resetting to the default theme (the
published design becomes `previous`). Each writes a `website.design.*` audit event. Files no
remaining row names are marked deleted after the change commits, and the uploads sweep removes them.
A storage error while marking one is logged (`website.design.release_failed`) and leaves that file in
uploads, unnamed by any row.

`design.warnings.ts` reads an accepted stylesheet for what is worth checking, and never refuses: a class or
ID selector the pages don't promise (not a hook in `structure-contract.json`; `#main` is the one ID), and a
rule stating both a text color and a background under WCAG AA (hex, `rgb()`, `hsl()`, common color names and
the stylesheet's own `:root` variables; a translucent color or an image says nothing). The design state
carries them for the draft as `warnings`.

`design.kit.ts` builds the **design kit** (`GET /api/website/design/kit`, a zip): instructions with a prompt
in the admin's language, `site.css` (the draft's, else the published one's, as uploaded) with that design's
files beside it, `structure-contract.json`, the default theme under `reference/`, and each website page as
`pages/<page>.html` linking those files. It holds only what the public website shows and the design's own files.
The guide for owners is [`docs/website-design.md`](../../../../../docs/website-design.md).

A design's WOFF2 files can also be the brand's heading or body font: `configureWebsite` registers them with
core (`areas/settings/brand-fonts.ts`), which keeps its own copy under `<gymId>/brand/fonts/`.

Public routes, behind the module's switch: `/website/style.css` (the published CSS; the pages link it
as `?v=<design version>`, cached as immutable when `v` matches) and `/website/assets/{file}`
(immutable). Settings routes (`websiteContracts`): `GET`, `PUT` and `DELETE /api/website/design`,
`POST` and `DELETE /api/website/design/assets`, `POST /api/website/design/{publish,rollback,reset}`,
and the draft preview: `GET /api/website/design/preview?page=` renders a page with the draft's
stylesheet (`/api/website/design/preview/{version}/style.css` and its `assets/{file}`, `no-store`,
`noindex`), even while the website is off; the page's own links (its navigation, photos and theme
colours) are the public website's addresses, so while the website is off those don't load. Only the website's pages link a design; the core public
pages, portal, kiosk, displays and admin never do. In demo mode the uploads refuse a visitor's design
like any other visitor upload; the demo seeds a sample draft.

## Composition

`configureWebsite({ uploadsFor, origin, clock })` gives the routes the gym's
uploads and its canonical origin (for canonical links, the sitemap and structured
data; without it they use the request's origin). Until it runs, the routes answer
503. The runtime adds `websiteModule` to its contributions' `modules`.

The pages share the core public stylesheet (`/public/pages/styles.css`), which
`public/links/styles.build.mjs` compiles from every `page.ts` and `*.page.ts`
under `public/` and `modules/`: write Tailwind classes in full in `site.page.ts`.
The admin's customization section is `apps/web/src/features/website/`, available
whether the module is on or off. Strings are in `locales/<language>/website/` (`site.json` for the
pages, `website.json` for the admin).

`website.test.ts` runs the real area and module registrations against PostgreSQL:
the toggle (public routes 404 when off, settings remain available, `/` redirects, the core pages and the portal
unaffected), each page and its policy, the API's permissions, and cross-gym
requests. `e2e/specs/website.spec.ts` checks the pages in a browser at 360 and
1280 px under the enforced CSP.
