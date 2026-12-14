<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# UI and UX guidelines

How PlainGym's screens look, read and behave. Build every screen to these rules, and review a screen by
checking its screenshots against them at the three sizes (360, 768 and 1280 px wide; [Screen sizes](#screen-sizes)).
Each rule has an ID (P1, T2, …) so a review can cite it. Each section ends with a short **Do** and **Don't**.

The shared components and how to use them in code are in [`apps/web/README.md`](../apps/web/README.md) (UI conventions);
the rules are here, once. When a screen and a rule disagree, change the screen, or change the rule here first.

The aim: every screen looks and works the same way at every size, and shows little text at first glance.
A person sees the title, the fields or rows, and the action. Explanations wait behind a help button or a
closed disclosure until someone asks for them, except what they must see before they act (T4).

## Page anatomy

* **P1.** One title per page (`PageHeader`, the page's only `h1`), at the top. It names what the page holds
  ("Members", "Invoice #31"), in sentence case.
* **P2.** Under the title: at most one lead sentence (T3), then the content in sections. A section has a heading
  (`PageSection`, an `h2`); a heading inside a section is an `h3`. No skipped levels.
* **P3.** The page's actions sit in its header: below the title on phones and tablets, beside it from 1024 px.
  A section's actions sit in that section's header, not at the top of the page.
* **P4.** What people use most comes first. A destructive or rare section (erase, delete, close account) comes
  last on its page, below everything else.
* **P5.** Type: page title 24 px semibold, section title 18 px semibold, body 16 px, secondary text 14 px in the
  muted color. Nothing smaller than 12 px, which only badges use.
* **P6.** Spacing: 24 px between a page's sections, 12 px between items in a group, cards padded 16 px on a phone
  and 24 px from 640 px. Pages add no outer margin of their own: the shell gives the gutters.
* **P7.** A long name someone typed (a member, class or plan) wraps inside its box. It never widens the page,
  pushes a control off screen, or cuts to "…" where the full name matters. App words (buttons, badges, titles)
  never break in the middle of a word.
* **P8.** Nothing scrolls sideways, at any size. A wide part (a table, a long code) scrolls inside its own box.

**Do:** "Members" as the title, **Add member** in the header, a search field and the list.
**Don't:** a title followed by a paragraph about what members are, an **Add** button at the bottom of the list,
and the delete section above the member's details.

## Actions

* **A1.** One primary action per screen and one per dialog: the filled button. It is what most people came to do
  (Save, Add member, Pay). Every other action uses the secondary, outline, ghost or link style.
* **A2.** In a form or dialog, the actions sit together at its end: the primary first, then Cancel or Close. On a
  phone they stack at full width; from 640 px they sit in one row. In a dialog they stay pinned to the bottom, so
  they are reachable without scrolling.
* **A3.** A destructive action (delete, erase, refund, cancel a membership, revoke) uses the destructive style,
  sits apart from the primary (its own section, last on the page), and asks for confirmation that names what is
  lost. It is the primary only on a screen or dialog that exists to do it.
* **A4.** A button is a verb that names its result: "Save changes", "Send invitation", "Refund $20.00". Never "OK",
  "Submit", "Yes" or "Click here".
* **A5.** A link goes somewhere; a button does something. Navigation looks like a link or a secondary button,
  never like the primary.
* **A6.** A button that starts work shows it is busy ("Saving…") and can't be pressed twice.
* **A7.** An action a person can never use on this screen is hidden. One they can't use yet stays visible but
  disabled, with the reason beside it or in a `HelpTip`.
* **A8.** Every control is at least 44 by 44 px (the kiosk's are larger: [Kiosk](#kiosk)), and two targets
  never overlap.

**Do:** a dialog ending in **Save plan** (filled) and **Cancel** (outline), pinned to its bottom edge.
**Don't:** **Pay securely** and **Check completion** both filled on one page, or a filled **Clear signature**
beside the real primary.

## Text density

A screen shows little text at first glance. Longer explanations exist, but behind a help button or a closed
disclosure.

* **T1.** A field shows at most one visible hint: one sentence of about 80 characters or fewer (two lines on a
  360 px phone). Anything longer goes in a `HelpTip` beside the field's label.
* **T2.** A `HelpTip` is a 44 px question-mark button right after the label, heading or summary it explains, named
  "More about <label>". It opens its text in a popover on tap, click, Enter or Space, never on hover alone (phones
  and the kiosk have no hover); Escape or a tap outside closes it. Its text is at most about 300 characters; longer
  help links from it to a page in `docs/`. A label that explains itself gets no `HelpTip`.
* **T3.** A screen, section, setup step or dialog leads with at most one sentence. More goes in a `Disclosure`
  below it: a closed-by-default summary line ("How refunds work") that opens the rest. No paragraph before a
  form's first field.
* **T4.** Always visible, never in a `HelpTip` or a closed `Disclosure`:
  * errors;
  * a consequence a person must see before acting: money charged or refunded, data deleted, data sent to or shown
    to members, and anything that can't be undone;
  * legal and consent text (waivers, SMS consent, the agreement on the join page) and the source code link.
* **T5.** Say it once. A lead doesn't repeat the title; two sections don't explain the same thing; a dialog doesn't
  repeat the page behind it.
* **T6.** On a 360 px phone, the first screenful (740 px) of a form shows its first field. A settings section or
  setup step whose first field is below that fold has too much text above it.

**Do:** the label "Billing day", a `HelpTip` beside it that explains proration, and the hint "Day of the month
members are charged."
**Don't:** three paragraphs about SMTP, sign-in methods and a setting's name before the first field of a setup
step.

## Copy

* **C1.** Sentence case for titles, headings, buttons, labels, menu items, tabs and badges: "Ready for promotion",
  not "Ready for Promotion". Names keep their capitals.
* **C2.** Titles, labels, buttons and badges have no final period; sentences (leads, hints, messages) end with one.
  Empty-state titles are titles: "No members yet".
* **C3.** Labels are nouns ("Start date", "Email"), without a colon. Buttons are verbs (A4).
* **C4.** One term per thing, the same on every screen, in emails and in the docs. When siblings disagree, use the
  word the most-used screen uses, and change the others: "Sign-up fee" everywhere, not also "Signup fee"; the
  same name in the menu and on the page's title.
* **C5.** No internal terms on owner, staff or member screens: no IDs (UUIDs), environment variables, storage
  keys, file paths, JSON, raw server messages or status codes. Show names, and point to a setting by where it is
  ("Settings → Email"). Something a person must copy (a display link, an invoice number) is fine.
* **C6.** Dates, times, amounts and counts are formatted for the page's language: "Nov 13, 2026", "$20.00",
  "1,204 members". Never "2026-11-13", "11/13/2026, 7:50:58 PM", "2000" cents or a byte count. No seconds unless
  they matter (a timer).
* **C7.** A count of zero reads as words: "No one booked yet", not "0 booked".
* **C8.** An error says what happened and what to do next, in plain words: "We couldn't save the plan. Check your
  connection and try again."
* **C9.** Plain words over technical ones: "Time zone", not "IANA timezone"; "Card ending 4242", not
  "visa •••• 4242".

**Do:** "No invoices yet" with an **Add invoice** button.
**Don't:** "Nothing here yet." in one list and "No Invoices" in another; a field labelled "Linked member ID".

## Loading, empty and error states

* **S1.** Every read has three states, drawn with the shared components on every screen: loading
  (`LoadingState`), empty (`EmptyState`) and failed (`ErrorState`).
* **S2.** Loading shows in the place the content will appear, with its label; never a blank area.
* **S3.** Empty says what is missing in a title (C2), at most one sentence more, and offers the next step as its
  action ("Add member") when the person may take it. A new gym's page of zeros is an empty state, not data.
* **S4.** A failed read says what failed in plain words and offers **Try again**. It never shows server details.
* **S5.** A failed save shows its error at the form, in the error style, and takes focus; in a dialog, inside the
  dialog, not only on the page behind it.
* **S6.** A pager appears only when the list has more than one page: no "0–0 of 0" and no disabled Previous and
  Next under a short list. The shared `Pager` moves focus to the other button when a press disables the one that
  had it, and announces the range text it is given politely.
* **S7.** A saved change confirms with a short status near its action ("Saved"), not a dialog.
* **S8.** A status is a badge with a word and a tone (success, warning, destructive, muted). Don't repeat the badge's
  word in the text beside it.

**Do:** an empty schedule with "No classes yet" and **Add class**.
**Don't:** a table header row with no rows under it, and Previous and Next greyed out below.

## Forms

* **F1.** Every control has a visible label above it. A placeholder shows a format ("name@example.com"), never the
  label or an instruction.
* **F2.** Inputs, selects and text areas are 44 px tall with 16 px text, so a phone doesn't zoom into them.
* **F3.** A checkbox or radio's whole row, label included, is its target.
* **F4.** A field's error sits under that field, in words and the error color with its icon, not color alone.
* **F5.** Related fields sit under a heading or in a fieldset with a legend. Short related fields (city and
  postcode, start and end) may share a row from 640 px.
* **F6.** On a phone, fields fill the width. From 1024 px a form column is at most 672 px wide; a short value
  (a price, a day) gets a short field.
* **F7.** When a form mixes required and optional fields, mark the fewer of the two, the same way across the form.
* **F8.** One form, one save, at the form's end (A2). Leaving a dialog with unsaved changes asks first.
* **F9.** A field that can't be changed here is shown as text, not as a disabled input, unless it becomes editable
  on this screen; then its reason is beside it (A7).

**Do:** "Email" above its field, one hint under it, the error "Enter an email address." under the field when it
is wrong.
**Don't:** a placeholder "Enter the member's email so they get invoices" as the only label.

## Tables and lists

* **L1.** At 360 px, a list with more than three columns becomes stacked rows (one card per row) or scrolls inside
  its own box. The page never scrolls sideways (P8).
* **L2.** A row leads with its name, which opens its detail. Status is a badge (S8); amounts align right in a
  table; dates are formatted (C6).
* **L3.** At most two buttons on a row; more go in the row's "More actions" menu (`RowMenu`), its detail screen
  or a dialog.
* **L4.** A list longer than a page has a pager (S6). Search and filters sit above the list.
* **L5.** Column headings are sentence case and name the value ("Due date", "Amount"); no ID columns.
* **L6.** Never raw JSON or a code in a cell: show the value a person would recognise.

**Do:** members as stacked cards on a phone (name, plan, status badge) and as a table from 768 px.
**Don't:** a seven-column table that makes the whole page scroll sideways on a phone.

## Dialogs

* **D1.** An editor or a confirmation opens in a `Dialog`, not inline below the page. On a phone it fills the
  screen; from 640 px it is a centred panel, 672 px wide (896 px for a wide one).
* **D2.** The title names the thing and the action: "Edit plan", "Refund invoice #31". One primary (A1); the
  actions stay pinned to the bottom (A2).
* **D3.** Never a dialog on top of a dialog. A second step or a confirmation replaces the dialog's content.
* **D4.** Escape, the backdrop and the close button dismiss it; with unsaved changes it asks first; while a save or
  payment runs it can't be dismissed.
* **D5.** A confirmation names what happens and what is lost, and its button says it: **Delete plan**, not **OK**.
* **D6.** A dialog leads with at most one sentence (T3); its save errors show inside it (S5).

**Do:** **Refund invoice #31**, the amount and card visible above **Refund $20.00** (destructive) and **Cancel**.
**Don't:** an invoice dialog that opens a second payment dialog over itself.

## Screen sizes

Screens are built for a 360 px phone first and scaled up. Reviews look at three captures: phone 360 × 740 (touch),
tablet 768 × 1024 and desktop 1280 × 800. The layout breakpoints are 640 px (`sm`), 768 px (`md`) and
1024 px (`lg`).

* **Z1. Phone, 360 px:** one column. Navigation in the menu. Page actions below the title, wrapping onto lines
  of their own. Lists as stacked rows (L1), dialogs full screen (D1), dialog actions stacked (A2). Targets 44 px
  (A8). Body text 16 px; nothing below 12 px (P5).
* **Z2. Tablet, 768 px:** the navigation becomes a sidebar. Dialogs are centred panels; lists may become tables;
  short related fields may share a row (F5). Not a stretched phone: no full-width single field or button spanning
  the whole 768 px content.
* **Z3. Desktop, 1280 px:** page actions beside the title (P3). Use the width for lists and side-by-side sections,
  not for longer lines: a form column is at most 672 px (F6), and running text at most about 80 characters a line.
* **Z4.** At every size: no sideways scrolling (P8), no clipped text or controls, no control cut by a sticky bar.
  A title or name that must wrap wraps between words (P7).

**Do:** a settings page with its section menu wrapping above the sections on a phone, and the sections in one
readable column on desktop.
**Don't:** a phone layout scaled up to 1280 px with one 1,200 px wide input.

## Theme and color

* **K1.** Colors come only from the design tokens (primary, muted, destructive, success, warning, and their
  foregrounds); never a raw hex, named color or palette color. Lint enforces this (`apps/web/README.md`).
* **K2.** Every screen works in light and dark. The admin and the member portal follow the person's choice under
  **Account** (System, Light or Dark); the kiosk, the demo landing page and the server-rendered join, trial, drop-in,
  signed-link, staff invitation and sign-in email confirmation pages follow the device; the public website, uploaded waiver documents and
  printed pages are light. A gym's own background or card color (**Brand**, in Gym details) makes the member
  portal, kiosk, public pages and displays light or dark for everyone; the admin keeps the app's own look.
* **K3.** Contrast: text at least 4.5:1 on its surface; borders, input outlines and focus rings at least 3:1 on the
  page background. A test keeps the tokens there.
* **K4.** Color never carries meaning alone: an error has words and an icon, a status badge has a word.
* **K5.** Each color means one thing. Primary: the main action, links and the current place. Destructive: errors and
  destructive actions only. Warning: a caution. Success: done or paid. Never color for decoration.
* **K6.** Native checkboxes, radios and progress bars take the primary color, not the browser's blue or green.
* **K7.** A fixed white background only where the content needs it in both themes: QR codes, signature pads and
  logo previews (the list is in `apps/web/README.md`).
* **K8.** In dark, check every surface the light capture showed: no white panel, unreadable muted text or
  invisible border.

**Do:** a "Paid" badge in the success tone and a "Past due" badge in the destructive tone, each with its word.
**Don't:** a red amount with no word to say it is overdue; a custom blue link color.

## Surfaces

### Admin

* **U1.** Staff run the gym here, so screens can hold more data, but the text rules (T1 to T6) apply in full.
* **U2.** Settings: each section has a heading, at most one lead sentence, and its fields; the section menu lists
  every section; detail goes in `HelpTip`s and `Disclosure`s.
* **U3.** Staff see names, never IDs (C5): a person is chosen by name from a search, not typed as an ID.

### Member portal

* **U4.** Phone first: members open it on their phone. Each card or section leads to one action (book, pay,
  sign).
* **U5.** Member words, not staff words: "Your plan", "Pay now"; no back-office terms.
* **U6.** The home screen shows what the member needs next (their next class, an unpaid invoice, a waiver to sign),
  not only a greeting.

### Kiosk

* **U7.** Tablet first, full screen, touch only, but it works on a phone. One question per screen.
* **U8.** Targets at least 48 px tall on a phone and 64 px from 640 px; the main choices larger still. Text at
  least 18 px, 20 px from 640 px.
* **U9.** No `HelpTip`, `Disclosure` or hover. Everything a member needs is on the screen, in one short line each.
* **U10.** When a member can't check in, the screen says why in member words, or "Please see the front desk".

### Displays and timers

* **U11.** Read from across the room: at 1280 px wide, body text at least 24 px and headings larger; a timer's
  digits as large as the screen allows.
* **U12.** No `HelpTip`, `Disclosure`, hover or small print. Nothing to read up close and nothing to scroll: what
  doesn't fit at 1280 × 800 pages or cycles on its own.

### Public pages and signed links

* **U13.** The public website, `/join`, `/trial`, `/drop-in`, `/privates` and the signed-link pages are
  server-rendered and work without scripts. Use a native `details` styled like `Disclosure` for longer text;
  `HelpTip` needs scripts, so these pages don't use it.
* **U14.** A visitor always sees whose page it is: the gym's name (and logo, when set) at the top, and its contact
  details wherever a page says "contact the gym".
* **U15.** One primary action per page (Join, Pay, Book). Legal and consent text stays visible (T4).

**Do:** a pay link that shows the gym's name, the invoice, its amount and one **Pay $40.00** button.
**Don't:** a kiosk screen with a help button, or a display whose schedule needs scrolling.
