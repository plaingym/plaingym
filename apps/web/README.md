<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Web app

React + Vite + Tailwind CSS for the staff admin, the member portal, the setup
wizard and the kiosk. The shell (providers, routing, the admin layout) is
described in [`src/app/README.md`](src/app/README.md).

Vite embeds the Git version and commit. The root route checks `/healthz` before
navigation in admin, portal and kiosk; a different server identity reloads the page.
A second mismatch stops admin and portal navigation rather than repeatedly reloading stale assets.
A link's preload doesn't run the check, and `pnpm dev` turns it off.
Navigation and kiosk requests share successful checks for a minute; after a failed or timed-out check,
the next attempt waits ten seconds. After scheduling a reload, the guard skips
navigation checks and holds kiosk credentials for ten seconds. If the same page is
still open, the next navigation or kiosk request can check again immediately.
If reloading leaves the tablet on an older bundle, check-in remains available
with a notice asking staff to reload the tablet. A fragment-only destination also reloads the bundle;
removing a fragment replaces the URL before reloading, without leaving a trailing `#`.
The portal worker keeps no offline page or API cache. In a loaded app, the member portal's
reads made through React Query wait while the browser says it is offline and run once it is
online; every other page, the portal's claim page among them, sends its reads and shows its
own error if the server can't be reached. Writes never wait: one made while offline is sent at once and isn't sent later,
and fails with its screen's error if the server can't be reached (`src/app.tsx`). Settings → Updates displays
the same identity. See [versioning](../../docs/versioning.md).

**Route files.** A file under `src/routes/` other than `__root.tsx` exports only its
`Route`. The router plugin moves a route's component into a chunk of its own only when the
file doesn't export it, so a test renders `Route.options.component`. Test files there
(`*.test.ts`, `*.test.tsx`) are left out of the route tree by `routeFileIgnorePattern` in
`vite.config.ts` and `scripts/generate.mjs`. `src/routes/route-files.test.ts` fails when a
file there other than `__root.tsx` and the test files exports anything but its `Route`, or
exports no `Route`, so a component exported again or a helper file put there (a
`*.test-helper.tsx` is read as a route) is caught.

## UI conventions

The design rules (page anatomy, actions, text density, copy, states, forms, tables, dialogs, screen sizes,
theme and color, and each surface) are in [UI and UX guidelines](../../docs/ui-guidelines.md); rule IDs such as
T1 below point there. This section covers the shared components and how the code meets those rules.

**Language and display locale.** `src/main.tsx` loads the page's language (`src/lib/page-language.ts`, from the
shell bootstrap) before it imports the app, and `t` (`src/lib/i18n.ts`) then shows that language with English for
anything its catalog lacks; a language change reloads the page (`reloadPage` in `src/lib/reload.ts`). `displayLocale()`
is the page's formatting locale: `en` for an English gym with no country, as before. On `/setup`, the language chosen on
the wizard's start or country screen wins while it is kept in the browser (`src/lib/setup-choice.ts`), since no gym holds it yet;
a listed language in `?lang=` wins over it, and before a gym exists applies with no choice kept too. Once setup is past
the gym details or complete, even through another
browser, the page forgets the choice and shows the gym's language, or a listed `?lang=` of its address while the
gym's switcher is on. An open wizard that has to reload for this waits while a save runs, while it shows a saved step's
confirmation, an unconfirmed backup key, the sign-in form's "check your inbox" note or the finished screen, and, once it
has shown an error (such as that setup changed in another window), until a later save works, even if the error has gone
as the owner corrects a field. The Stripe step sends its own requests, so it reports through `SetupHoldContext`'s `keep`
when one is out, a key is typed or a failure shows; the reload waits for that too, and the wizard never gets the key.
An account menu's language select (`OwnLanguageMenu`) shows the choice the browser keeps for someone with no language
saved (the bootstrap answers in another language than the gym's) as its own current option, marked "this browser", so
the same language can be saved from the plain option and the gym's default chosen over it.
The sign-in page's switcher (`VisitorLanguageChoice signIn`, `src/features/account/language.tsx`) marks its choice in a
`lang_choice` cookie, so the server saves only that choice for a member with no language saved. A password sign-in
stays in the page, so when the signed-in bootstrap answers in another language (the login's saved one),
`openInAnsweredLanguage` loads the destination as a new page. A select of languages takes its options from
`LanguageOptions`, which names a stored tag no pack has instead of showing another.

**Display counts.** Format numeric counts with `src/lib/count.ts` before passing
them to `t()` or rendering them. It uses the page's display locale, like dates (`src/lib/instant.ts`). Keep form
values, keypad digits, identifiers (including invoice numbers and card digits),
and legal-record timestamps unchanged. Choose singular/plural messages using
the numeric value before formatting, or pass the number as `count` to a message with plural forms: `t` picks the
form from it and shows `{count}` formatted in the display locale.

Vitest pins the default number and date locale to `en` in `test/locale.ts`, so tests can't
see a locale-less call. In `apps/web/src` (test files aside), `locale/display-locale`
(`scripts/display-locale-lint.mjs`, configured in `eslint.config.mjs`) refuses
`toLocaleString()` / `toLocaleDateString()` / `toLocaleTimeString()` and the eight `Intl`
constructors (`NumberFormat`, `DateTimeFormat`, `RelativeTimeFormat`, `PluralRules`,
`ListFormat`, `DisplayNames`, `Collator`, `Segmenter`) with no arguments or a first argument
of `undefined`, `null`, `void 0`, `[]` or `...[]` (an array of only holes, such as `[,]`,
counts as `[]`), also wrapped in `as`, `satisfies`, `<T>` or `!`. The constructors are also
matched as `globalThis.Intl.X`, `window.Intl.X` and `self.Intl.X`, with `Intl` or its object
also wrapped in `as`, `satisfies`, `<T>` or `!`. Those wrappers also apply to the callee, and
optional chains (`globalThis?.Intl`) are matched. A locale-less constructor whose
`resolvedOptions()` result is read only for `.timeZone`, or not used at all (the call is a
whole statement), is allowed; any other read of that result, `.locale` included, is refused.
It doesn't follow aliases (`const I = Intl`), nested global paths
(`window.globalThis.Intl.X`), destructuring, computed access (`Intl['Collator']`) or
`.call` / `.apply`. It allows every other spread, since lint can't see whether it carries a
locale. CI also runs the suite with a German system locale.

**Mobile-first.** Tailwind base classes are the 360 px phone layout, and `sm:` / `md:` / `lg:` add
the larger layouts; what each size must show is in the guide's [Screen sizes](../../docs/ui-guidelines.md#screen-sizes).
Check each screen you build or change at 360 px and on desktop.

**Help and longer explanations.** `HelpTip` and `Disclosure` keep a screen's text short (the guide's Text density,
T1 to T4). Put a `HelpTip` right after the label, heading or summary it explains (beside it, never inside a
`label`, `summary` or `p`) and pass that text as `label`;
the button is named "More about <label>". Its button and popover sit in their own `inline-flex` span, so opening it
adds no sibling to a `space-*` row. The popover renders in place, not in a portal, so it works inside a
`Dialog`: the Escape that closes it doesn't reach the dialog, and focus stays in the dialog. `Disclosure` is a
native `details`, closed by default. A server-rendered page writes its own `details` and `summary` markup, with
the class names written out in its page source: the public stylesheet compiles only the classes it finds in
the server's page files, so it can't use `disclosureClasses` from here. Neither is used on the kiosk, the
displays or the timers. In this example the translation keys are placeholders:

```tsx
<div className="flex items-center gap-1">
  <Label htmlFor="billing-day">{t('billing/plans:billingDay')}</Label>
  <HelpTip label={t('billing/plans:billingDay')}>{t('billing/plans:billingDayHelp')}</HelpTip>
</div>
<Disclosure summary={t('billing/refunds:howTitle')}>{t('billing/refunds:how')}</Disclosure>
```

**Text.** Put application text in `locales/en/<area>/<part>.json` and render it
through `t()`. ESLint rejects literal JSX text, text attributes (including
component text props such as `closeLabel` or `message`), and literal
branches, concatenations or template text rendered in JSX, plus text and text
attributes passed to server `h()` / `jsx()` / `createElement()` templates. Translation keys belong in calls to
`t()`, rather than text props. User-entered names, punctuation, numeric keypad
digits, and decorative symbols are allowed. Emails and PDF builders also use
the catalog and require review when changed.

Settings-section registrations may supply a `listed` React hook returning a boolean.
The settings page calls it in a separate component for each permitted, enabled section,
so hooks can fetch feature-specific availability without coupling the page to a section ID.
Omitting it lists the section by default. The empty state appears only when no section renders.
The section menu uses the same availability hooks, wraps on phones, and links to
each section. Gym details comes first; go-live comes after the configuration sections.
The page scrolls to and focuses a section named in the URL hash once that section
renders, including links from the dashboard and sections whose availability loads later.

Member-tab registrations may supply a `listed` hook the same way. The profile calls it in a
component of its own for each permitted tab and shows the tab only once the hook returns true,
so a tab whose availability is still loading never appears and then vanishes. The credentials
tab uses it to stay out until the gym has a credential type.

Portal navigation entries may supply a plain `listed(facts)` function (not a React hook). The portal shell
passes it named yes-or-no facts from the household's context (`portalNavigationFacts` in
`features/portal/shell/shell.tsx`) and lists the entry only while it answers true; an entry without it is listed
as before. It only hides the link: the page still opens when reached directly. The Credentials entry uses
`memberCredentials`, so it shows only in a gym that keeps credentials for members.
The Language and region panel inside Gym details is a target of its own
(`/admin/settings#language-and-region`), followed once the gym's settings are read.
It follows layout changes while the other sections load, then yields on the first
pointer, keyboard, wheel, or touch interaction so it does not interrupt editing.
A section can finish loading, or fail to, after that: when the read a section makes
as it appears fails, as in Gym displays and Kiosk devices, its error is announced
without `focusOnReveal`, so it never pulls the page away from a linked section. In
those two, an error from the person's own save, Refresh or other action takes focus.
Gym displays and its panels offer Try again beside a read that failed as they appeared.
The documents panel offers it too when the list can't be read again after a change, and
the leaderboard panel when it can't read the settings after the display link changes;
its Save stays off until it has. The display link and the leaderboard panel also offer it
when they can't read again after a save refused as a conflict.
Gym details owns the one brand-color control. The Website section links there
and clears legacy website accents on save; the website uses a tint of the brand color.
The Website section provides the logo upload and stays available while the site
is off, so it can be prepared before publishing. Gym details preserves the logo
on save and has no raw logo reference input.

An empty gym's dashboard offers links to classes, plans, member entry or import,
and the go-live checklist for staff allowed to manage go-live. It uses the existing
readiness read, and these first steps disappear when the roster has members, including
inactive ones. A gym without a country also offers **Choose your country** to those who
can change settings, until one is saved; when that is the only item, the card is titled
for it and links to the Language and region panel. While a gym has no active members, the
dashboard also leaves out every tile whose figure is zero, and the billing section when that
leaves it empty; with no tile left and no first steps to give, it says that there are no
active members yet, with **Add member** for those who can.

Failure `Alert`s use `variant="error"`. Set `focusOnReveal` on submit errors to
scroll into view and receive focus when the rendered message changes; without it, an
error leaves focus alone, including background read failures inside forms. Neutral status messages leave focus alone.
An `Alert` with `focusOnReveal`, or a `FormMessage` error, revealed under an open phone menu (inside an inert element that is still shown, such as the demo rows or a page's `main`, and not inside an open dialog) is neither scrolled to nor focused. An `Alert` error with `focusOnReveal` inside a dialog that is closed for now (the portal closes its dialogs while a household is read again) is revealed when the dialog opens again, if `focusOnReveal` is still set then. One inside a page that is hidden for now (the portal hides it while a household is read again) is revealed when the page is shown again.
`Alert` derives its announcement role from the variant (`status` for info and warning,
`alert` for error); callers can override it for a note. A conditional variant can keep
`focusOnReveal` enabled: it focuses only errors.

`ErrorState`'s `retryBusy` turns the retry off without dropping focus. The System health
lists use it: they keep the notice while a retry or a poll reads again, so the failure is
announced once, and move focus to the list when a working read removes a notice that held
it (`features/health/notice-focus.ts`). The confirmation dialogs that repeat the notice
move it to their Cancel button instead.

`lib/use-draft.ts` keeps field edits across refetches, lets untouched fields follow
the server, and reports conflicts on edited fields. Its optional normalization
mapper compares stored and typed values without changing what the user types.
Admin member forms, rank definitions, and portal household and member forms use it.

**Layout.** The admin shell supplies the header, the navigation (a menu on
phones, a sidebar from `md`), and the page gutters. Opening the phone menu
focuses the current page's link, or the first link on a page it doesn't list.
The navigation scrolls to the current page's link on a page change and when it
goes from no height to some (the menu opening, a narrow window widened), not on
any other resize. A page renders its content inside one `Page` and starts with
one `PageHeader`:

```tsx
<Page>
  <PageHeader title={t('members/list:title')} actions={<Button>{t('members/list:add')}</Button>} />
  <PageSection title={t('members/list:recent')}>…</PageSection>
</Page>
```

`PageHeader` renders the page's only `h1`; actions sit below the title on phones
and tablets and beside it from `lg`. `PageSection` renders an `h2` with optional actions. `Page`, `PageHeader` and `PageSection` set `wrap-anywhere` (`overflow-wrap: anywhere`),
which its descendants inherit (tables keep their natural widths), so a long name with no break opportunity (a class, plan or member name) wraps
instead of widening a flex or grid item; `break-words` does not shrink those, and a leftover one overrides the inherited rule, so don't repeat it per element.
App labels stay whole: `Button` and `Badge` reset the rule with `wrap-normal` (and `Badge` is `shrink-0`), so a status badge or button beside a long name keeps
its word. A button whose text carries a user-supplied name (such as "Edit {name}") uses `<Button wrap>`
(or `nameWrapClass` and `nameWrapMarker` on a raw `<button>`);
this applies `wrap-anywhere` and a `data-name-wrap` marker for layout probes, including when `asChild` renders a link.
On name text outside `Page`, the portal shell and `Dialog` (the kiosk, the QR screen, the setup wizard, the admin header) or inside a table, `Button` or `Badge`, set `wrap-anywhere` yourself; never `break-words`, which a test refuses under `apps/web/src`.
`Autocomplete` options set it themselves. A screen
rendered outside a `Page` (the billing catalog) applies the exported `userNames` rule on its own root. Put a table in `TableContainer` so it scrolls instead of widening the page.

**States.** The guide's three states (S1 to S4) are `LoadingState` (announced to screen readers), `EmptyState`
(the next step goes in its `action`) and `ErrorState` (pass `onRetry`).

**Tables.** For the guide's phone layout (L1), use `StackedList` and `StackedItem` on phones and a table from `md`,
or put the table in `TableContainer`, a labelled, keyboard-focusable region that scrolls on its own.

**Dialogs.** When to use a `Dialog` and what goes in it are the guide's D1 to D6. A `Dialog` has one scroll container, its body: the dialog element clips (`overflow-hidden`) and its header stays put, so don't add a second max height around the whole content; give only a bounded list inside it a `max-h-*` with `overflow-y-auto`.
Tab and Shift+Tab wrap between its visible, enabled controls; closing restores the opener's focus.

**Forms.** `Input`, `Select` and `Textarea` already have the guide's size (F2). Give every control a `Label` (F1),
and wrap a checkbox in `CheckboxField` so its whole row is the target (F3).

**Components** live in `src/components/ui` and never take app data or call the
API:

| Component | Use |
| :--- | :--- |
| `Button` | Variants `default`, `secondary`, `outline`, `ghost`, `destructive`, `link`; sizes `default`, `sm`, `icon` (all 44 px tall; give `icon` buttons an `aria-label`) |
| `Page`, `PageHeader`, `PageSection` | Page container, title and actions, titled sections |
| `LoadingState`, `EmptyState`, `ErrorState` | Loading, empty and failed states |
| `Card`, `Alert`, `Badge` | Grouped content, inline messages (`Alert` `variant`: `info`, the default, `warning` for a caution, with the warning colours, or `error` for a failure, with the destructive colours and an icon; `size="lg"` for a screen with large text, as the kiosk's; `FormMessage` shows a form's result and scrolls to and focuses an error, as `useRevealed` does for any element), status labels (`tone`: `default`, outlined, `success`, outlined on a tint, `warning` and `destructive`, filled, and `muted`) |
| `Tab`, `tabListClass`, `scrollCurrentTab` | A page's section switcher: underlined tabs on one line under the header, apart from the page's filled buttons. The strip scrolls sideways when the tabs don't fit; a page calls `scrollCurrentTab` on the strip when the current tab changes, so that tab stays in view. The page gives each tab its ARIA (`role="tab"` with `aria-selected` for a tab list, `aria-pressed` for a row of section buttons) |
| `Input`, `Select`, `Textarea`, `CheckboxField`, `Label` | Form controls |
| `Legend` | A `fieldset`'s heading, set larger than the labels of the fields it groups |
| `PhoneInput` | A country code choice and a phone number; sends `+<code> <number>` unless the number starts with + (typing the + forgets an earlier country choice, and shows "Choose a country") or with one of the chosen country's international prefixes (replaced with +, or kept as typed when its prefix carries a carrier code), and calls `onChange` only on user input. Autofills as `tel`; `error` shows a field error; a new `resetKey` drops the person's choice on a form reset |
| `Autocomplete` | One searchable selection input; keyboard arrows, Enter and Escape, selected label, loading/empty feedback; suggestions flow within scrollable dialogs |
| `CountrySearch` (`src/components/country-search.tsx`) | An `Autocomplete` over every country in the shared table, matching its name in the page's language, its English name, its own name (Brasil) and its code; `countryDefaults` in `src/lib/countries.ts` gives the language and currency a choice fills |
| `Heatmap` (`src/components/heatmap.tsx`) | A grid of small cells filled by four levels, for any two dimensions (weeks by day, hours by weekday): the caller words every cell, the legend and the table, and it takes no app data. The mark grows with the level, so color isn't the only signal. It fits 360 px without scrolling (`splitAt` stacks two halves in a narrow box), is one Tab stop with the arrow keys, Home and End moving between cells, shows the chosen cell's words under the grid, and holds the same values as a table |
| `AttendanceActivity` (`src/components/attendance-activity.tsx`) | One person's last twelve months of attendance from the attendance activity contract: this week, the streak, the year's total and a `Heatmap` of the days. The portal's progress page and the member page use it |
| `TableContainer`, `StackedList`, `StackedItem` | Wide tables and their phone layout |
| `Dialog` | A modal open while mounted, full screen on phones and a centered panel from `sm` (`size="wide"` for more room). Only the body scrolls. The body and dialog contain overscroll, and the page keeps its scroll position until the last open dialog (or the phone menu, which shares the same counted lock) closes or suspends, and keeps its scrollbar space only when the page had a scrollbar; the panel is placed by the side the root scrollbar is on, so it also fits a right-to-left page. If the browser closes the dialog on its own (a second Escape, Android back), the lock is released and `onClose` runs. Escape, the backdrop and the close button request dismissal, with inline confirmation for changed inputs. Focus returns to the opener. Use `dismissible={false}` or `useDialogOperation` during operations. |
| `DialogCancel` | A Cancel or Close button inside a `Dialog`; its click uses the dialog's guarded dismissal, so it asks before discarding changed inputs like Escape and the close button. |
| `DialogActions` | Sticky actions within a dialog's scrolling body. Keep them inside their form so native submission and validation still work. The bar takes over its own body's bottom padding when it ends the body, so its background reaches the bottom edge; a bar followed by other content sticks past that padding instead, and its background reaches 4 px past its sides to cover focus rings and field shadows. It checks for visible content after it (ignoring hidden elements and nested dialogs) and bottom spacing on its wrappers, does nothing while the bar or a wrapper is hidden, and updates as the body changes or the window resizes. |
| `Pager` | Previous/Next for a list, hidden on one page; supply offset, total, limit and onChange, plus disabled during an operation; a press that disables the focused button moves focus to the other one, and the children (the range text) sit in a polite live region |
| `HelpTip` | A 44 px "More about <label>" button that opens longer help in a popover (on click, tap, Enter or Space; never hover). Escape or a tap outside closes it, and focus returns to the button unless the tap moved it to another control. Works inside a `Dialog` |
| `Disclosure` | A native `details`, closed by default, with a 44 px `summary`; `disclosureClasses` holds its parts' classes |
| `RowMenu` | A row's 44 px "More actions" button for the actions beyond its two visible buttons (the guide's L3): a menu of 44 px items that opens on click, tap, Enter, Space or the arrows; arrows, Home and End move, Escape or Tab closes with focus back on the button, and choosing an item returns focus to the button before the item runs, so a dialog it opens hands focus back there. Name it after the row ("More actions for Ada Alpha"); give an item `ariaLabel` when its visible verb leaves out the row, and `destructive` for one that removes or ends something |
| `MenuIcon`, `MoreIcon`, `CloseIcon`, `HelpIcon`, `UserIcon`, … | Small inline icons, decorative unless labelled |

A dialog never opens another dialog (the guide's D3). Reviewed flows: invoice receipt,
cash/check, saved-card charge, refund, pay link, card removal/default and review
hold; one-off invoice creation; member/household creation; schedule session edit
and panels, class edit/delete; rank and staff edit; waiver templates/signing;
campaign creation; go-live confirmation; demo menu and outbox preview. Only
invoice actions opened another dialog; they now use integrated views. The demo
menu and outbox preview are separate top-level views, and other dialogs already
contain their forms or steps. Busy saves/payments block dismissal; changed form
inputs require explicit discard confirmation before dismissal.
Fields from a finished or discarded subview stop counting as drafts when the
subview unmounts. A form that stays mounted calls `useDialogSaved()(formElement)`
after a successful save, clearing only that form's draft markers and preserving
edits in other forms in the same dialog.

**Tokens.** The guide's colors, type and spacing (K1, P5, P6) are these classes. Colors are design tokens in
`src/app/styles.css` (`bg-primary`, `text-muted-foreground`, `border-border`, `bg-destructive`, `text-success`, …).
Page titles `text-2xl font-semibold` (via `PageHeader`), section titles `text-lg font-semibold`, body `text-base`,
secondary text `text-sm text-muted-foreground`, badges `text-xs`. `space-y-6` between page sections, `gap-3`
within groups, cards `p-4 sm:p-6`.

**Theme.** `<html>` carries exactly one of `theme-system`, `light` or `dark`.
`theme-system` follows `prefers-color-scheme` in CSS alone, so System follows a
device change without a reload or script; the other two are explicit per-browser
choices. Open **Account** in the admin or member portal to choose **System**,
**Light**, or **Dark**. Which surfaces follow the device and which stay light is the guide's K2.
`src/lib/theme.ts` reads the stored choice, applies
the class and keeps both `theme-color` metas in step. On mount, the admin and
portal shells read storage without writing to it. A failed local pick survives
shell changes until a shell reads a valid choice different from the value left
by the failed save's clear attempt, or another tab changes the theme key or
clears local storage. Those events discard the failed pick even between shell
mounts. A mounted shell also updates the page and menu selection when it
receives the event, even while the menu is closed. A full reload starts from
the stored choice or System. The key is
`plaingym.theme` and its values are `system`, `light` and `dark`. If saving fails
and an earlier choice is readable, the page applies the new choice and tries to
remove the stored value. After successful removal, the next load starts from
System. A failed save with no readable stored value falls back to System on the
current page.
`/kiosk` always follows the device. The blocking `src/lib/theme-init.js` applies the
stored choice before the first paint; the build emits it content-hashed under
`/assets/` because the SPA's CSP allows no inline script. Tokens keep their light
values in `@theme` and matching dark values under `.dark` and, while the device
asks for dark, `.theme-system`; the contrast test beside `styles.css` keeps every
surface text token at 4.5:1 on `background`, `card`, `muted` and `secondary`, and
`primary-foreground` and `destructive-foreground` at 4.5:1 on their own fills
(`primary`, `destructive`), the only surfaces they are used on. Border, input and
ring tokens reach 3:1 on `background`.

**Gym brand.** The member portal and the kiosk call `useBrandTheme()`
(`src/app/brand.ts`), which loads the server's brand stylesheet while they are
mounted when the gym set any brand token beyond its primary color. The hook
returns whether the screen may show: a branded screen renders nothing until the
stylesheet loads or fails, for one second at most, so its first frame is in the
gym's colors (the first render reads the brand from the answer the entry point
fetched), and a gym with no brand shows at once. When the
gym's background or card color sets light or dark, the shell holds `<html>` to
it and the stylesheet hides the **Account** theme choice (`data-theme-choice`).
The admin never loads it. `@plaingym/shared/brand` repeats the two palettes for
the server; a test compares them with `styles.css`.

`pnpm lint` checks class names and inline styles throughout `src/` with
`theme/raw-color`. Use semantic tokens in place of Tailwind palette utilities,
literal CSS color values and named colors. Color input
defaults and canvas ink are data and drawing instructions. Class tables imported
from another file, or reached through destructuring, are checked only where they
are defined, and only when the definition appears in a context the rule scans.

The rule allows white on the following elements in both themes.

- `features/kiosk-devices/settings.tsx` and `features/portal/checkin/page.tsx`
  keep the pairing and check-in QR images on a scannable light background.
- `features/waivers/screens.tsx` and `features/portal/waivers/page.tsx`
  keep staff and member signature canvases white for dark ink.
- `features/website/settings.tsx` keeps the logo preview on a white tile so
  dark artwork remains readable.

**Strings and accessibility.** All visible text goes through `t()`. Interactive
elements are real buttons and links with accessible names. The production-image
e2e suite (`e2e/specs/mobile.spec.ts`) checks the admin shell at 360 px and
desktop width: every admin page reachable through the menu, no sideways
scrolling, 44 px shell targets, and axe WCAG 2.1 A/AA; `e2e/specs/mobile-admin-{phone,desktop}.spec.ts` check the admin screens themselves at both widths (whole-page axe, 44 px content targets) and their main flows.

## API answer compatibility

Client reads of API answers (staff, portal, kiosk, waiver upload and demo) parse JSON
through `parseResponse` in `lib/response.ts`. It strips fields the
shared schema identifies as unknown, including nested records, so an open tab
or a kiosk tablet can read an answer with newly added fields; a stripped field
never reaches the page. Required fields, field types and
refinements still apply. Request validation and the OpenAPI schemas remain strict.
A test in `lib/response.test.ts` refuses the direct forms under `src/`:
`.parse(await response.json())`, `.parse(await request(…))` and
`.then(value => schema.parse(value))`.

Emailed pay links, staff invitations and portal invitations keep pending send generations in tab-local session storage across reloads, keyed by the form and request identity. Confirmed sends clear the generation. An uncertain replay displays a warning and a Send again action; that deliberate action chooses a new generation. If the browser blocks session storage, retries retain their generation only while the form stays mounted.

Display timestamps through `src/lib/instant.ts`: `useGymTime()` reads the gym's
bootstrap timezone, while presentational components can pass the zone explicitly.
Formatters are cached by style, zone and locale. Calendar dates use
`calendarDateLabel` and month ranges use `monthLabel`, so the browser's timezone
cannot move them to another day. A range that shows its date once, with the
start, takes both labels from `instantRangeLabels`, so the two times use the
same hour format. Admin schedule labels use the same locale clock
as the portal (`6:30 AM` in English), including weekly-class summaries through
`wallTimeLabel`; time inputs still use `HH:MM`.
Kiosk class pickers also use the bootstrap gym zone and English locale, including
when the tablet is set to a different day. Failed camera enumeration offers
Try again and Name and PIN; demo device-token save failures offer Try again
without reopening the link.
