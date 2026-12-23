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
| `/p/<address>` | One of the published design's own pages ([HTML](#html), below): its title, the gym's HTML with its placeholders and blocks filled, then the calls to action. The navigation lists each after the built-in pages, and the sitemap includes them. An address the published design doesn't have answers 404. |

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
as immutable, any other revalidates), `/website/source-link.css` (the app's own
[guard of the Source code link](#the-source-code-link), cached the same way by the hash of its rules),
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
does, so a gym without a logo has no `pg-logo`. The
page `extra` is any of the design's own pages (`/p/<address>`); the list hooks
appear there when its HTML places the block that shows them.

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
| `pg-page-extra` | extra | The `body` of one of the design's own pages |
| `pg-skip-link` | all | The Skip to content link, off screen until it has keyboard focus |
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
| `pg-intro` | programs, schedule, plans, extra | A lead line over a list |
| `pg-section` | home, schedule, extra | A titled section of a page |
| `pg-section-title` | home, schedule, extra | A section's `h2` |
| `pg-card` | programs, schedule, plans, coaches, contact, extra | Any card: program, day, date, membership, coach, contact block or an empty list |
| `pg-card-title` | programs, schedule, plans, coaches, contact, extra | A card's heading |
| `pg-empty` | programs, schedule, plans, coaches, contact, extra | Text that says something is missing |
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
| `pg-hero` | home | The opening block: hero text and first photo, or the design's hero |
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
| `pg-program-list` | programs, extra | The grid of program cards |
| `pg-program-card` | programs, extra | One program: its name and class rows |
| `pg-class-list` | programs, schedule, extra | The class rows of one card |
| `pg-class` | programs, schedule, extra | One class row: time, name, badges, coach and programs |
| `pg-class-time` | programs, schedule, extra | The row's time, with the weekday on the programs page |
| `pg-class-name` | programs, schedule, extra | The row's class name, followed by its badges |
| `pg-class-tag` | programs, schedule, extra | A class tag badge |
| `pg-class-coach` | programs, schedule, extra | The coach line, for a public coach profile |
| `pg-class-programs` | programs, schedule, extra | The line naming the class's programs |
| `pg-class-badge` | schedule, extra | The badge that says how a session of this week changed |
| `pg-class-cancelled` | schedule, extra | A class row for a cancelled session |
| `pg-class-one-off` | schedule, extra | A class row for a one-off session |
| `pg-class-moved` | schedule, extra | A class row for a moved session |
| `pg-day-list` | schedule, extra | The grid of weekday cards |
| `pg-day-card` | schedule, extra | One weekday of the timetable: its name and class rows |
| `pg-week` | schedule, extra | The section listing this week's changes |
| `pg-date-list` | schedule, extra | The grid of date cards in this week's changes |
| `pg-date-card` | schedule, extra | One date's changed sessions: the date and class rows |
| `pg-plan-list` | plans, extra | The grid of membership cards |
| `pg-plan-card` | plans, extra | One membership: name, price and terms |
| `pg-plan-price` | plans, extra | The price per month or year |
| `pg-plan-term` | plans, extra | One term line: trial days, sign-up fee or minimum term |
| `pg-coach-list` | coaches, extra | The grid of coach cards |
| `pg-coach-card` | coaches, extra | One coach: photo, name, rank and bio |
| `pg-coach-photo` | coaches, extra | The coach's photo, an image |
| `pg-coach-rank` | coaches, extra | The coach's rank |
| `pg-coach-bio` | coaches, extra | The coach's bio |
| `pg-contact-list` | contact | The two contact blocks |
| `pg-contact-block` | contact | One contact block, a card |
| `pg-location` | contact | The block with the address and map link |
| `pg-contact-details` | contact | The block with the phone and email links |
| `pg-partial` | all | The design's own HTML in place of a part: the header's brand, the footer's contact block, the hero or an extra page's content |
| `pg-partial-header` | all | The design's header HTML, in place of the brand |
| `pg-partial-footer` | all | The design's footer HTML, in place of the footer's contact block |
| `pg-partial-hero` | home | The design's hero HTML, on the `pg-hero` block in place of its text and photo |
| `pg-partial-page` | extra | An extra page's own HTML, after its title |
| `pg-block` | all | A built-in block in the design's HTML: the calls to action or one of the lists |
| `pg-block-actions` | all | The calls to action block, `{{actions}}` |
| `pg-block-schedule` | extra | The timetable block, `{{schedule}}`: the time zone line, the weekday cards and this week's changes |
| `pg-block-plans` | extra | The memberships block, `{{plans}}` |
| `pg-block-coaches` | extra | The coaches block, `{{coaches}}` |
| `pg-block-programs` | extra | The programs block, `{{programs}}` |
| `pg-footer` | all | The `footer` landmark |
| `pg-footer-inner` | all | The footer's centred grid |
| `pg-footer-contact` | all | The footer's gym name, address, phone and email |
| `pg-footer-name` | all | The gym's name in the footer |
| `pg-footer-address` | all | One line of the address in the footer |
| `pg-footer-links` | all | The footer's `nav`: the public page and portal links, the version, and on a page without a design's stylesheet the Source code link |
| `pg-version` | all | The footer item with the app's version |
| `pg-language` | all | The language switcher, while the gym has it on |
| `pg-source` | all | The strip after the footer with the Source code link, on a page with a design's stylesheet; the app styles it and a stylesheet can't |

## Security

* **CSP.** Each page sends its own policy: `default-src 'none'`, styles, images and
  fonts from the app's origin, no script except the structured-data block, which carries
  the response's nonce (`script-src 'nonce-…'`), no framing, and reports to
  `/csp-report`. Pages have no inline handlers or styles; the phone menu is a
  `<details>` disclosure, so nothing needs a script. The JSON-LD is serialized with
  `<`, `>` and `&` escaped, so gym text can't close the block.
* **Escaping.** Every gym-supplied string goes through the JSX renderer. The one
  exception is a design's HTML, which `partials.ts` rebuilds from an allow-list
  ([HTML](#html), below) before it is stored and again before it is shown.
* **Isolation.** Every read runs in the request gym's `forGym` scope, so another
  gym's programs, plans, coaches and photos are invisible. Photos are found by ID
  in the gym's own settings and must sit under its `<gymId>/website/photos/` key
  prefix; coach photos under `<gymId>/staff/`.
* **Customization API** (`settings.manage`: owners and admins): `GET` and `PUT
  /api/website` (text, colors, photo order and descriptions; a photo left out is
  removed), `POST /api/website/photos`, `GET /api/website/photos/{photoId}`
  (private preview, `no-store`), `GET /api/website/theme.css` and
  `GET /api/website/source-link.css` (the brand colors and the Source code link's guard for the
  draft preview, `no-store`), `POST` and `DELETE /api/website/logo`. A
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
`parts` (its HTML, [below](#html)) and a revision. The files live in the gym's uploads under
`<gymId>/website/design/`; the table never holds their bytes.

`design.css.ts` parses an upload with css-tree (MIT) and refuses, naming the reason and line:
`@import`, `url()`, `src()` or an image list naming anything but one of the draft's own uploads by
name (`@namespace`'s `url()` only names a namespace and is kept), an image function (`image-set()`,
`image()`, `cross-fade()`) holding, at any depth, a string other than a `type()`'s, unparsed text, or
`var()`, `env()`, `attr()`, `if()`, `inherit()` or a custom function (`--name()`) (refused even when it would load nothing), `expression()`, `behavior`,
`-moz-binding`, `element()`, escapes in names, the app's own cascade layer `pg-source-guard` in any `@layer`
(nested or dotted), text that doesn't parse, `</style` anywhere, and anything
over the size limit. Text nested too deep to read is refused like text that
doesn't parse, with no line: there is no fixed depth, since it depends on how much
stack is left. The parse ends at its first error, which is the line named:
css-tree's recovery from each further one grows with the file, and one thread
serves every request, so no check may read one part of a stylesheet again for
every other. A refused upload stores nothing. The served CSS is generated from the parsed tree
with each `url()` rewritten to `assets/<sha-256 prefix>.<ext>`, a relative address, and checked once
more before it leaves: no `@import` or `</style` in its text, and, parsed again, the same checks pass
and every `url()` outside `@namespace` names an asset's file (text in a string isn't an address). These
refusals carry a detail but no line. After every design the app appends
`designGuardCss`, one rule for both modes. The skip link (`pg-skip-link`) stays off screen
until it has keyboard focus, by a selector of one ID's weight, so a design's own link rules
(`.pg-page a{position:static}`) can't show it on every page.

A design that replaces the theme gets a small base reset (`designBaseCss`)
before it, which keeps screen-reader-only text hidden, keeps the skip link off screen until it has focus and
gives the focused link its block layout.
The version a page links hashes the mode, the stylesheet, the assets and
`designFrameVersion`, which changes whenever this CSS around a design does.

### The Source code link

A page that links a design's stylesheet ends with a strip of its own, `body`'s last element (`pg-source`),
holding the Source code link (`/source`) in place of the footer's. Pages without one keep the link in the footer.
Its guard, `sourceGuardCss`, is served at `/website/source-link.css` (`/api/website/source-link.css` for the
preview, `reference/source-link.css` in the design kit) and linked **before** the default theme and the design.
It is one cascade layer, `pg-source-guard`, so that layer is the page's first: `!important` there outranks
`!important` in every later layer and outside layers, whatever the selector's weight. The check refuses the
layer's name in a design. The layer:

* resets every property on the strip, its link and their pseudo-elements, gives them their look, and draws the
  strip above everything else;
* keeps the strip and its link sticky, so a design that would put them above or beside the screen (negative
  margins, a reversed or sideways `body`) leaves them at that edge, where the link may show as the page opens
  rather than at its end;
* keeps `html` and `body` from cutting the strip off or disabling it (vertical overflow, containment,
  `content-visibility`, offsets, `position`, clipping, masks, `interactivity`, `zoom`, `z-index`,
  `transform-style`, `writing-mode`, `columns` on `html`, both at least a screen tall and `body` at least 200 px
  wide);
* draws `::before` and `::after` of `html` and `body` behind the page (those of `html` with `position: fixed`, so
  that it applies to them), and hides `head` and the scroll buttons and scroll markers of `html` and `body`, so a
  design can't lay one over the link;
* ends every animation of a page transition (`@view-transition`, drawn over the page) half a second in;
* keeps the open phone menu (`pg-menu-panel`) no taller than the screen below the header and above the strip, or
  half the screen if that is more, and scrolls it inside itself, so the strip doesn't cover its last entries on a
  short page. This one rule isn't `!important`, so in the first layer it gives way to any rule of a design. A menu
  in the page's flow (a design that replaces the theme) or placed over the whole screen has no limit.

The design keeps their `display`, `opacity`, margins, padding, transforms and horizontal overflow, so CSS that
makes the whole page invisible or untouchable (`touch-action`), leaves it no room (a `::-webkit-scrollbar` as wide
as the screen), or moves `body` or the room inside it off screen (even if it moves the content back), still hides
the strip. Keeping the link visible stays the gym's responsibility.

`source-link.browser-check.mjs` tries to hide the link with design stylesheets in Chromium, Firefox and WebKit,
and fails unless it stays on screen with readable text. Each attempt must also hide the link from a control: a
strip that looks the same, without `!important` and without what keeps it in view and on top. The check also opens
a long phone menu on a short page, in both orientations, also placed over the whole screen by a design. The
End-to-end workflow runs it.

`design.service.ts` changes the draft under a row lock and its revision (a stale one answers 409):
saving the CSS or mode, adding or removing an asset (one a saved CSS names can't be removed),
discarding it, publishing it (the published design becomes `previous`, the one before it is
dropped; a draft with neither a stylesheet nor a partial or page answers 409 with `design: ["empty"]`,
and the admin's **Publish** stays off with a hint), rolling back (`previous` and `published` swap) and resetting to the default theme (the
published design becomes `previous`). Each writes a `website.design.*` audit event. Files no
remaining row names are marked deleted after the change commits, and the uploads sweep removes them.
A storage error while marking one is logged (`website.design.release_failed`) and leaves that file in
uploads, unnamed by any row.

`design.warnings.ts` reads an accepted stylesheet for what is worth checking, and never refuses: a class or
ID selector the pages don't promise (not a hook in `structure-contract.json`; `#main` is the one ID) and the
draft's own HTML doesn't use (the class and ID names in its partials and pages that pass the HTML check;
`pg-source` counts as not promised, since the app styles that strip over any rule), and a
rule stating both a text color and a background under WCAG AA (hex, `rgb()`, `hsl()`, common color names and
the stylesheet's own `:root` variables of up to 200 characters; a translucent color or an image says
nothing). The design state
carries them for the draft as `warnings`.

`design.kit.ts` builds the **design kit** (`GET /api/website/design/kit`, a zip): instructions with a prompt
in the admin's language, `site.css` (the draft's, else the published one's, as uploaded) with that design's
files beside it, `structure-contract.json`, the default theme and the app's own rules around a design under
`reference/` (`guard.css` is what the website adds after every design, `source-link.css` what it links before the
theme and the design), and each website page as
the draft preview shows it, linking those files: each built-in page as `pages/<page>.html` and each of the
design's [extra pages](#html) as `pages/p-<slug>.html`, with the draft's header, footer and banner HTML (the
published design's without a draft). Links between the pages, the menu's included, lead to the other copies;
the design's images load from the copies beside `site.css`, and the gym's photos and other pages keep their full
address. It holds only what the public website shows and the design's own files.
The guide for owners is [`docs/website-design.md`](../../../../../docs/website-design.md).

A design's WOFF2 files can also be the brand's heading or body font: `configureWebsite` registers them with
core (`areas/settings/brand-fonts.ts`), which keeps its own copy under `<gymId>/brand/fonts/`.

Public routes, behind the module's switch: `/website/style.css` (the published CSS; the pages link it
as `?v=<design version>`, cached as immutable when `v` matches) and `/website/assets/{file}`
(immutable). Settings routes (`websiteContracts`): `GET`, `PUT` and `DELETE /api/website/design`,
`POST` and `DELETE /api/website/design/assets`, `POST /api/website/design/{publish,rollback,reset}`,
and the draft preview: `GET /api/website/design/preview?page=` renders a page with the draft's
stylesheet and HTML, or the published design's without a draft (`/api/website/design/preview/{version}/style.css`
and its `assets/{file}`, `no-store`, `noindex`), even while the website is off. `renderSitePage` takes the
addresses a page links (`SiteLinks` in `site.page.ts`): the preview passes staff-only ones, so its theme colours
(`/api/website/theme.css`), photos (`/api/website/photos/{photoId}`), coach photos
(`/api/staff/profiles/{staffProfileId}/photo`), navigation and language links stay in the preview
(`?page=<page>`, `?p=<slug>`) and load while the website is off; its canonical address and other metadata
still name the public pages. Only the website's pages link a design; the core public
pages, portal, kiosk, displays and admin never do.

In demo mode a visitor with a private copy can't upload a stylesheet or a file: storage refuses those like
any other visitor upload. HTML partials and extra pages are stored in the design's row, not in uploads, so
they can save them, through the same checks as any gym's. They can also change the mode, remove the
stylesheet, files and HTML the draft has, and publish, roll back, reset or discard. The shared showcase is read-only. The
demo seeds a sample draft with a stylesheet, a photo and one extra page (`/p/first-class`).

What a page view needs of a design (its checked HTML parts, its served stylesheets, and the draft's warnings
and refusals) is kept in memory, in caches all of an install's gyms share (`design.cache.ts`). Each gym has
a share of each cache, enough for its draft and its published design: past it, the gym's own least recently used
entry goes, so one gym's edits never push out every other's.

### HTML

The same draft can hold the gym's own HTML (Settings → Website design), stored in the row's `parts`
(`{ partials: { header?, footer?, hero? }, pages: [{ slug, title, html }] }`), never in uploads. Each
partial and page is read on its own: one this release can't read (a longer title or a field written by a
newer release) is left out of the pages and the website, and every save writes it back unchanged with any
other key, partial or page it doesn't change. A page left out for that reason still counts toward the
limit of 10, so the read lists its slug in `unreadablePages` and the Design panel shows it as saved by a
newer version with **Remove** only; removing takes the slug of any stored page, readable or not. Saving a
page under the slug of an unreadable one still replaces it (with the new HTML, dropping its newer fields).

* **Partials**, 16 KiB each: `header` replaces the header's brand (`pg-brand`; the navigation, the
  sign-in link and the phone menu stay the app's), `footer` replaces the footer's contact block
  (`pg-footer-contact`; the footer's links, the version and the Source code link stay), and `hero`
  replaces the home page's opening block's text and photo, on its `pg-hero` section.
* **Pages**, at most 10 of 32 KiB each, at `/p/<slug>` (lower-case letters, digits and single hyphens,
  up to 40 characters) with a title of up to 40 characters, which the navigation shows. A page
  renders its title as the `h1`, its HTML, then the app's calls to action. Under the default theme the
  HTML's headings, lists, links and tables get a plain look, and elements stacked in a wrapper are spaced,
  everywhere but inside the app's blocks; a rule of the design's outside a cascade layer wins over it.

The HTML holds placeholders, filled from the app's data when the page renders:

* text: `{{gym.name}}`, `{{gym.tagline}}`, `{{gym.phone}}`, `{{gym.email}}`, `{{gym.address}}`, in
  text and in `title`, `alt` and `aria-label`;
* addresses, as a whole `href`: `{{links.home}}`, `{{links.programs}}`, `{{links.schedule}}`,
  `{{links.plans}}`, `{{links.coaches}}`, `{{links.contact}}`, `{{links.join}}`, `{{links.trial}}`,
  `{{links.dropIn}}`, `{{links.privates}}`, `{{links.portal}}`, `{{links.phone}}` (`tel:`) and
  `{{links.email}}` (`mailto:`), and `{{gym.logo}}` as an image's `src`;
* blocks, the app's own markup with its `pg-block-*` hooks: `{{actions}}` (the calls to action)
  anywhere, and `{{schedule}}`, `{{plans}}`, `{{coaches}}` and `{{programs}}` in pages only; a block
  sits at the top level or in a `div`, `section`, `article`, `aside`, `nav`, `li`, `dd`, `figure`,
  `blockquote`, `td`, `th` or `details`.

So prices, classes and the join, trial and portal addresses always come from the app. A text
placeholder whose value the gym doesn't have renders nothing, and an address it doesn't have (no
phone, private lessons off, no logo) leaves its link without an `href` and its image without a `src`.

`partials.ts` parses the HTML with htmlparser2 (MIT) and rebuilds it from the tree: element and
attribute names from an allow-list (text, headings, lists, tables, links, images, `details`), every
text and attribute value escaped again, comments dropped. An `ol`'s `type` is repeated as `data-list`, which
the default theme reads (CSS matches `type` without regard to case). It refuses, naming the reason, the line and
the element or attribute: a whole document (`html`, `head`, `body`, `meta`, `link`, `base`, `header`,
`footer`, `main`), `script` and `noscript`, `style` elements and attributes, event handlers (`on…`),
forms and their controls, embedded content (`iframe`, `object`, `embed`, `video`, `audio` and the like), any other
element or attribute, a declaration or CDATA, nesting over 100 deep, an unknown or misplaced
placeholder, and anything over the size limit. A link is `https:` with a host, a path on the app
(`/…`) or a fragment (`#…`); `target` is `_blank` only and gets `rel="noopener noreferrer"`. An image
is one of the draft's assets by name (served at `/website/assets/`, and in the draft preview at its own
`assets/`), the logo placeholder, or a path under `/website/` or `/public/pages/logo/`, so the pages'
`img-src 'self'` stays. A refused upload stores nothing, and an asset the HTML names can't be removed.
Stored HTML is checked again (leniently: an unknown placeholder renders nothing) before a page shows
it, cached by the gym, the kind of part and its SHA-256; a part that no longer passes is left out, so the app's
own markup shows instead, and an extra page that no longer passes answers 404 and leaves the
navigation and the sitemap.

Settings routes: `PUT /api/website/design/partials` (`{ revision, name, html }`; empty HTML removes the
partial), `PUT /api/website/design/pages` (`{ revision, slug, title, html? }`; a new page needs its
HTML, a known slug renames or replaces), `DELETE /api/website/design/pages` (`{ revision, slug }`, any stored
page's slug) and
`POST /api/website/design/pages/move` (`{ revision, slug, direction: 'up' | 'down' }`; swaps the page with its
readable neighbour in the draft, answers a conflict at either end, and leaves a stored page this release can't
read where it is), each a `website.design.partial_saved`, `page_saved`, `page_removed` or `page_moved` audit event. Publishing,
rolling back and resetting carry the HTML with the rest of the design, and
`GET /api/website/design/preview?p=<slug>` previews a draft's page.

A stored stylesheet is checked again when it is served, and the answer, accepted or refused, is kept for that
version in a bounded cache that a restart empties. So one saved before a check was tightened
(`var()`, `env()` or `attr()` inside an image function, say) can be refused today: `/website/style.css` and the
preview's stylesheet then answer 400 and the browser applies nothing. The design read says so: a draft or
published design whose stylesheet fails today's check carries `cssRefusal` (`{ reason, line? }`, a reason of
the stylesheet refusals above), kept by version like the served stylesheets, and the Design panel warns and
asks for a fixed upload. A request for a refused stylesheet answers the kept refusal, without reading or
checking the file again. A stylesheet that can't be read from storage says nothing, and nothing is kept.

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
