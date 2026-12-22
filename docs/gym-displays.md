<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Gym displays

A gym display is a tablet or TV in the gym showing the gym's own pages, with no sign-in. One private link per gym
opens them: the display link. Owners and admins manage it in **Settings → Gym displays** (`displays.manage`);
coaches don't see that section, and front desk staff see neither it nor **Settings → Timers**.

## The display link and hub

The display link is `https://<gym host>/display/<token>`, where the token is 256 random bits (43 base64url
characters). A gym has at most one. In **Settings → Gym displays**:

* **Create display link** makes the link. The section then shows its address, a QR code of it to scan with the
  screen's camera, **Copy link**, **Open display** and when the link was made.
* **Regenerate** (after a confirmation) makes a new token. Every address and QR code of the old one is not found
  from that moment, on every screen; open the new link on each screen again.
* The display link shows each [timer's](#the-timer-screen) public address, so whoever had the old link may still
  have those. When the gym has timers, the confirmation has a box, **Also change timer addresses**, unticked each
  time it opens (it is also offered if the timers can't be read just then). Ticked, every timer gets a new public
  address along with the new link, all of them or none: each timer's old public page is not found, and screens
  showing it must be opened again. Settings and runs stay, so a running timer keeps counting. The API is
  `changeTimerAddresses: true` on `POST /api/displays/link`; left out, no timer changes.
* **Turn off** (after a confirmation) removes the link. Every display page is then not found.

The shared demo's settings show the display, leaderboard, document and timer addresses without QR codes, as they stop
working when the shared demo is replaced; a PDF's page on its screens names no code either. On any install, these
settings show no QR code until the app has learned whether it is the shared demo.

### Screens on an old link

Wrong display link tokens count per gym and public address, and from the 11th in a minute every display page
from that address is refused for the rest of the minute, the right link included
([security-model.md](security-model.md#display-link)). A gym's screens usually share one address, so a screen left
on an old link that kept reading would take the others offline. The display pages that read by themselves (the
leaderboard and the display link's timer page; the hub and documents don't) therefore stop at the first not
found: after **Regenerate** or **Turn off**, an open page makes at most one more read on the old link, says "This
page is no longer available. Scan the display link again." and reads no more. Open the new link on that screen.
When the app asks a screen to slow down (a 429), it waits as long as the answer's `Retry-After` says; a failed
read keeps what the screen shows and tries again at the next interval.

Each change is audited (`display.link.created`, `display.link.regenerated`, `display.link.removed`) without the
token. A change made from two places at once is refused for the later one, which reloads the link.

The link opens the hub: the gym's name and a tile for each page the gym shows, or "Nothing to show yet". The
pages ask for nothing else: anyone who has the link can open them, so keep it to the gym's screens, and
regenerate it when it has gone further. What protects it is in
[security-model.md](security-model.md#display-link).

The hub and every page it opens (the leaderboard, documents and timers), and each timer's public screen, show the
gym's language, with dates and numbers in its formats, whatever language the screen's browser asks for. The gym's
own text (document titles and text, timer names) shows as it was typed.

## The leaderboard

The weekly leaderboard shows the members with the most check-ins this week. It is off until an owner or admin
turns it on in **Settings → Gym displays → Weekly leaderboard** (**Show the leaderboard**, then **Save**). While
it is off, its page under the display link is not found and the hub has no tile for it. While it is on, the hub
shows a **Weekly leaderboard** tile, and the settings show the page's address and QR code once the display link
exists. The page is `/display/<token>/leaderboard`.

* **The week** runs from Monday 00:00 in the gym's timezone to now; the page shows its dates, Monday to Sunday.
* **What counts:** each check-in at the kiosk or by a coach, for classes and open training alike, counts once.
  Imported attendance history doesn't count.
* **Who shows:** members who are active, on trial or frozen. Cancelled, prospect and visitor members never show,
  nor erased members or members hidden from the leaderboard (below).
* **Members under 18**, on the gym's local date, show only when **Include members under 18** is on (off by
  default). A birth date decides. A member without one counts as an adult only when a payer login of their
  household is linked to them; otherwise they count as under 18, also when they are their household's only member.
  A payer login is linked to nobody until an owner or admin says whose it is, so paying for themselves isn't
  enough. The settings say how many members are left out only for this reason, counting those the board could
  otherwise show. To show an adult left out this way, add their birth date, or choose them as the user of their
  household's payer login (**Choose whose login** under **Portal access**; see
  [member-portal.md](member-portal.md#2-give-members-a-login)).
* **The board** names the top 10 members with at least one check-in, most first, drawn in the gym's
  [board style](#board-styles) (**Gym pulse** names no one). Members with the same count share a place (1, 2, 2, 4)
  and are listed by name.
  Each place shows only the first name, the first letter of the last name, their photo or initials
  ([Member photos](#member-photos)) and the week's check-ins; nothing else about a member reaches the screen.
  With no check-ins yet, the page says so (**Gym pulse** shows zeros).
* **Updates.** While the page is visible it reads the board again every minute and shows the new one in place,
  without reloading the page, so a check-in reaches the screen within a minute and a member hidden from the
  leaderboard, or whose photo stops showing, leaves it at the next read. **Pause updates** stops the reads (for someone reading the board);
  **Resume updates** reads at once and carries on. A hidden page reads nothing until it is shown again. A failed
  read (the network or the server down) keeps the board as it was and tries again a minute later; a screen asked
  to slow down waits as long as the app says. Without JavaScript the page shows the board as it was when it opened.
* **On an old link.** Once the display link is regenerated or turned off, or the leaderboard turned off, the page's
  next read is not found: the page then says "This page is no longer available. Scan the display link again." and
  reads no more ([Screens on an old link](#screens-on-an-old-link)).

Saving the leaderboard settings is audited (`display.leaderboard.updated`, with the switches, the style and the
photo switch before and after). They share the display link's revision, so a change made from two places at once
is refused for the later one, which reloads them. Through the API (`PUT /api/displays/leaderboard`) a save that
leaves out `style` or `showPhotos` keeps what is stored; `showPhotos` is on unless a save turns it off. Its answers,
like the read's, also give the count of members left out without a birth date (`undatedMembers`), which a save
doesn't take.

### Member photos

A place's avatar shows the member's photo (the one on their member profile) when all of these hold, and their
initials otherwise:

* the gym's **Show member photos** switch in the leaderboard settings is on (on by default; `showPhotos`);
* the member has a photo;
* the member has opted in to showing it on the leaderboard (`members.leaderboard_photo`, off for everyone). A member
  under 18 shows, with their photo, only while the gym includes under-18s, like any other under-18 member.

Members set the opt-in in the portal: while the gym's leaderboard is on, the household page shows **Show my photo
on the leaderboard** beside **Hide from the leaderboard** (`PUT /api/portal/members/{memberId}/leaderboard-photo`,
member permission `leaderboard.self`). Each adult decides their own, and the payer decides for the household's
children, by the rule that decides who manages a member's photo (`apps/server/src/areas/portal/household.md`).
Staff who manage members (`members.manage`) can turn an opt-in off on the member page, through the member update
(`leaderboardPhoto: false`), but never on. Each change writes a `member.leaderboard_photo_changed` audit row
naming where it was made (`staff` or `portal`); saving the same choice again writes no such row.

The page never links the photo file itself. Each photo is served under the display link as
`/display/<token>/leaderboard/photos/<reference>`, where the reference is opaque: it names no member, file or
storage key, and is made afresh for every hour. The app answers a reference from the gym's own uploads only while
it is the photo of a member on the board right now, by the board's own rules, and only for the hour it was made in
and the next one. Once the member turns their photo off, is hidden from the leaderboard, removes or replaces their
photo or drops off the board, or once the photo switch is turned off, the page shows initials at its next read
and the old reference is not found.

A photo that can't be shown leaves the member's initials in its place: one whose stored file is gone, or that the
app can't read because the file storage can't be reached, is answered as not found (a storage failure is logged
without the link or the file's key), and the page's script hides the image that didn't load. The next read of the
board asks again. Once the leaderboard is turned off or the display link is regenerated or
removed, the page itself is no longer available (above) and every old reference is not found too. Another gym's
references are never found under this gym's link.

### Board styles

Each gym draws its leaderboard in one style, picked under **Board style** in the leaderboard settings. Every
style counts the same check-ins (above). Gyms start on **Podium**, existing ones included; any other style can be
picked, **List** among them. Every style is readable across a room on a TV and fits a 360 px phone without
scrolling sideways.

Nobody can scroll a TV, so on a wide screen the gym's name and the page's title share a line and the rows are set
close: at 1920 × 1080 every style shows ten places without scrolling, with ordinary names and up to 20 check-ins a
member, in a demo gym too, whose page also has style buttons (below). On a smaller wide screen (at least 1024 px wide,
in landscape, such as a 1280 × 800 tablet) a shorter screen draws the board tighter, and places that still don't fit are
shown a page at a time: the board turns to the next page every 10 seconds, says which page shows (**1 / 2**), and
**Pause updates** holds it on the page shown. A phone or an upright tablet scrolls instead. Very long names, long ties
and heavier weeks may run past the bottom of the screen where no places are left to page. Without JavaScript the page
scrolls.

* **List**: a row for each place, with the place, an avatar showing the member's photo or initials, the first name and
  last initial, and the week's check-ins (under the name on a phone).
* **Podium**: the top three places on gold, silver and bronze steps with large avatars, and places 4 to 10 below as
  bars measured against the leader's check-ins. Members sharing a place share its step, and a place nobody holds
  (second after a tie for first) has no step. A phone or an upright tablet stacks the steps, first place on top; a
  wide screen sets second, first and third side by side, with the bars below in two columns. There, a step of seven or
  more members that shares the board with another step or the bars is drawn smaller, every member still shown. When a
  first name on the board is long (more room than eleven plain lowercase letters: capitals and wide letters such as M and W count for more, and a name of eight characters or fewer never counts), a 1080p TV draws the podium and bars wider than the
  rest of the page, and a step of three or more with such a name shows its names a little smaller. Screen readers get
  each place, name and check-ins as text.
* **Pips**: a row for each place with a dot for every check-in this week, Monday's first, today's ringed. A wide
  screen sets the rows in two columns, filled down the first. Screen readers get each place, name and check-ins as
  text, with how many of them are today's.
* **Week grid**: a row for each place, with the place, avatar, first name, last initial and the week's check-ins,
  and a cell for each day from Monday to Sunday, shaded by that day's check-ins (none, one, two, three or more;
  a legend shows the shades). Days still to come are outlined and today's weekday is marked. The cells go under
  the name on a phone or tablet and beside it on a wider screen. With no check-ins yet, the board says so.
* **Race**: a lane for each place, with the place, the avatar, the name and the week's check-ins over a bar as long
  as the member's share of the leader's, under the week's days with today marked. When the page opens, and every 5
  minutes after, it replays the week: the bars grow day by day from Monday to today, the day being drawn marked.
  When a read changes places, the rows slide to their new ones. **Pause updates** also holds off the next replays. On
  a screen set to reduce motion (`prefers-reduced-motion`) nothing moves: the board shows the week as it stands, as
  it does without JavaScript. A row is followed from one read to the next by the name it shows, so the page carries
  no member ID for it.
* **Gym pulse** names no one and shows no avatars. It draws the gym's own totals: every check-in at the kiosk or
  by a coach, whoever made it, members who are hidden, under 18, cancelled or erased included. Above the chart
  are the week so far, last week's check-ins up to the same weekday and time, and the difference. The chart has a
  column for each day from Monday to Sunday with a marker at last week's count for that day; today's column is
  marked as partial and days still to come have no column. After a week with no check-ins it says there is
  nothing to compare with, and draws no markers; a week with none so far shows zeros.

Where a board is drawn as a chart (Week grid's cells, Race's bars, Gym pulse's columns), screen readers get its
numbers day by day as text instead.

Only in the [demo](demo.md), the leaderboard page has a row of buttons above the board, one per style (List, Podium,
Pips, Week grid, Race, Gym pulse), with the one shown marked. A button shows the board in its style on that screen
only: the style rides on the page's address (`?style=race`), the page's minute-by-minute read keeps it, and nothing
is saved, so it works on the read-only showcase too. Each button is at least 44 px tall and the row wraps on a
phone; on a wide screen the buttons sit beside their line of help. Everywhere else the page has no buttons and a `style` in its address changes nothing: only the gym's setting
decides.

## Hiding a member from the leaderboard

Every member has a hidden-from-the-leaderboard flag, off for everyone. A hidden member is left off the leaderboard
entirely (the members after them move up); their check-ins are still recorded as usual, and still count in the
unnamed totals the **Gym pulse** style draws.

* **Staff** who manage members (`members.manage`) use **Hide from the leaderboard** on the member page, which
  saves at once through the member update (`leaderboardHidden`). The member read shows the flag.
* **In the portal**, while the gym's leaderboard is on, each member row on the household page has the same switch
  in its **Details and settings** (`PUT /api/portal/members/{memberId}/leaderboard`, member permission `leaderboard.self`), under the same rule as
  the photo opt-in: each adult decides their own, both ways, and the payer decides for the household's children. The
  payer sees another adult's choices without the switches, and changing them answers forbidden, so an adult's own
  hide sticks; a child's own login sees its choices without the switches too. An adult with no portal login of their
  own is hidden by staff. Another household's ID, or a member
  an adult's login doesn't see, answers not found. The switches aren't shown while the leaderboard is off. The portal reads the gym's switch from the bootstrap
  (`leaderboardEnabled`), which tells it only to a signed-in login.

Each change writes a `member.leaderboard_hidden_changed` audit row naming where it was made (`staff` or `portal`);
saving the same choice again writes no such row (in the portal, nothing at all; a staff member update still
counts as an update). The flag is part of the gym's data export (`members.leaderboard_hidden`), beside each
member's leaderboard photo opt-in (`members.leaderboard_photo`, off for everyone); the board style and photo switch
are exported with the display settings (`display_settings.leaderboard_style` and `leaderboard_photos`).

## Colors, fonts and background

The display pages and timer screens use the gym's brand color, and whatever else is set under **Settings → Gym
details → Brand**: an accent color, background and card colors, fonts, corners, a **Display screens** choice of light
or dark (otherwise the background color decides, else the screen's device) and a **display background image**, shown
faintly behind the text. PNG, JPEG or WebP.

## Documents

Documents put the gym's own words on its screens: your rules, a code of conduct, a class guide or a poster. A gym
can hold up to 50, each one of:

* **Text**, up to 10,000 characters, shown large with its paragraphs (an empty line starts a new one). It is
  always shown as text: markup in it shows as written.
* **PDF**, up to 10 MiB and 20 pages, checked as a waiver template document is (no scripts, forms or
  attachments). It opens in the screen's own PDF viewer. Some TV browsers can't show PDFs: scan its QR code on a
  phone, or add the words as text or an image instead. The **Documents** heading's help button, shown with the QR
  codes, carries this note.
* **Image**, a PNG or JPEG of up to 10 MiB, shown filling the screen. The admin redraws a chosen PNG, JPEG or
  WebP image in the browser as a JPEG of at most 3840 pixels on its long side, so no camera details are uploaded.

The **Documents** panel in **Settings → Gym displays** lists them in the order the hub shows them. Staff add one
(choosing its kind and title, then its text or file), edit its title and text or replace its file (a document's
kind stays as it was added), move it up or down, and delete it after a confirmation. While the display link is on,
each document shows its address, **Open** and a QR code. A change made from two places at once is refused for the
later one, which reloads the list. Each change is audited (`display.document.created`, `updated`, `deleted` and
`reordered`) with the document's title, kind and size, not its text.

On the display, the hub has a tile per document in that order. A text or image tile opens the document's page,
`/display/<token>/documents/<id>`; a PDF's tile opens the file itself, `/display/<token>/documents/<id>/file`,
which every document with a file has. Under a regenerated or removed link, for a deleted document, or for another
gym's document, both are not found.

Files are stored under `<gym id>/displays/documents/` in the gym's uploads: a file is uploaded first
(`POST /api/displays/document-files`, checked then), and a document names it by its key and digest when it is
added or its file replaced, when the file is checked again. Replacing or deleting a document marks its old file
deleted once the change is saved if the file was uploaded 24 hours before or earlier. A newer one stays in the
gym's storage, shown on no page, until the daily job below marks it. A gym uploads at most 10 files a minute (the
11th answers 429). A daily job marks deleted a file that no document names once it is a day old, and a document can
name only a file uploaded less than 23 hours before (otherwise the upload is refused as not found: upload it again).
Two documents never name one file: a second request naming a file already taken is refused.

## Timers in the admin

**Settings → Timers** is for owners, admins and coaches (`timers.manage`). A round timer has a name, 1 to 50
rounds, a round length of 10 seconds to 60 minutes, a rest of up to 10 minutes between rounds, an optional
get-ready of up to 60 seconds, and an optional warning up to 60 seconds before a round ends (shorter than the
round). A gym has at most 50 timers.

The section lists the timers, with **Add timer**, **Edit**, **New public address** and **Delete** (the last two
after a confirm). Each timer shows its total length (get-ready, every round and the rests between rounds), its
public link `/timer/<key>` with a QR code, and a large control panel: the phase (ready, get ready, round *n* of *m*, rest, finished), the seconds left, and
**Start**, **Pause**, **Resume** and **Reset** buttons sized for a phone held in one hand. The section reads the
timers again every second while it is open, so a Pause on one admin shows on every other within about a second.
Each read carries the server's time, and the panel counts from it as a timer screen does, so the admin and the
timer's screens agree even when the browser's clock is off.
These reads have their own limit of 720 a minute for each public address, room for ten open **Settings → Timers**
screens on the same network, and don't count toward the app's general request limit. Past that limit, a screen keeps
what it shows and waits as long as the answer's `Retry-After` says before it reads again. A change refused because the
timer changed somewhere else reloads the timers; when they can't be read just then (during that wait, say), the message
says that what you see may be out of date, until a later read works and it says they were reloaded.
The link's key is 128 random bits, made when the timer is created and never changed by an edit. Saving a timer's
settings resets its run to idle on every screen.

**New public address** gives the timer a new random key, for when its link went further than it should have (or
was shown on a display link that has since been regenerated). The old link is not found from then on: a screen
still showing it, the display link's timer page included, says the timer is no longer available until it is
opened again from the new link or a reloaded display hub (a hub page loaded before the change still links to the
old key). The timer's settings and its run stay as they are, so a running
timer keeps counting on the new link. Regenerating the display link changes no timer's key unless **Also change
timer addresses** is ticked, which does the same to every timer at once ([above](#the-display-link-and-hub)).

Creating, editing, a new public address and deleting are audited (`timer.created`, `timer.updated`,
`timer.public_key_changed`, `timer.deleted`, never with a key). On the shared demo every change is refused as
read-only; the control panel then runs the countdown in that browser only and says so.

**Add timer** opens the new-timer form with **Add from a preset** above its fields: the ready-made timers of every
[content pack](../packs/README.md) that has some, grouped under the pack's name in your language, with the packs the
gym has applied first. Picking one fills the form (name, rounds, round length, rest, get-ready and warning); change anything and
**Save** to create the timer. Nothing is saved before that, and applying a content pack creates no timers.

The staff API is `GET /api/timer-presets` (the presets by pack, each pack marked `applied` when the gym has applied
it), `GET` and `POST /api/timers` (the list carries the server's time as `serverTime`), `GET`, `PUT` and
`DELETE /api/timers/{id}` (an edit or delete sends the timer's `revision`), `POST /api/timers/{id}/public-key`
(a new public address; sends the timer's `revision`) and `POST /api/timers/{id}/run` (an `action` and the
`runRevision` it saw), all under `timers.manage`.

## The timer screen

A timer's run is kept on the server, and every screen showing the timer follows it: idle, running or paused,
with the time counted so far. **Start** starts an idle or finished run from the top, **Pause** keeps the time
counted, **Resume** continues from it, and **Reset** returns to idle. Each action names the run it saw; when the
run has changed since (another screen acted first, or the timer's settings were saved, which resets its run), the
action is refused and the screen reads the run again and shows it as it is. Run actions aren't audited.

Each timer has two screens:

* **The public page**, `https://<gym host>/timer/<key>`, where the key is the timer's own 128 random bits (22
  base64url characters). It needs no sign-in and has no controls: it only shows the timer. No website or portal page
  links to it and search engines are told not to index it; share it with whoever should see the timer. An
  unknown key, a replaced one, or another gym's, is not found.
* **The display link's timer page**, opened from a timer's tile on the display hub
  (`/display/<token>/timers/<key>`). It shows the same screen with **Start**, **Pause**, **Resume** and
  **Reset**, so the gym's tablet can run the timer without a staff sign-in. The display link is its only key: it
  can run that gym's timers and nothing else, and when the link is regenerated or turned off its controls stop
  working too. The page reads the timer from its public state, which the display link doesn't gate, so once a
  minute while visible it also reads its own page: when that is not found (or a control is), the page says "This
  page is no longer available. Scan the display link again." and stops reading
  ([Screens on an old link](#screens-on-an-old-link)). Unless **Also change timer addresses** is ticked on
  **Regenerate**, the timers' keys don't change with the link: whoever had the old link can still open the timers'
  public pages until a timer is given a new public address (Timers in the admin, above).

A screen shows the phase large (get ready, round 2 of 5, rest, finished), the seconds left, and the next step
(the next round while resting, otherwise the timer's rounds and rest). In a round's last warning seconds the
countdown changes color, and a paused run says **Paused**. While the screen is visible it reads the timer once a
second, so a start, pause or reset made anywhere reaches every screen within about a second. Each read carries the
server's time, and the screen counts from it, so screens agree with each other even when a device's own clock is
minutes off. A hidden screen stops reading until it is shown again.
The screens behind one public address (a gym's network, usually) share a limit of 720 reads a minute, room for ten
visible screens of either kind; these reads don't count toward the app's general request limit. A screen over the
limit waits as long as the app asks and then catches up.

* **Sound.** Browsers play sound only after a tap, so a screen shows **Tap to enable sound** until it is tapped
  anywhere. From then it beeps three short times at a round's warning, and plays a long tone at each round's start
  and end (the end of the get-ready countdown is round 1's start). A hidden screen plays nothing, and one that just
  opened or came back into view stays quiet until the next change.
* **Staying on.** Where the browser supports it, the screen keeps the device from sleeping while it is visible.
* **Full screen.** Where the browser offers it for a page, **Full screen** hides the browser's bars.

The demo showcase is shared and read-only, so there the display link's controls run the countdown on that screen
only, and the screen says so; nothing is saved and other screens don't follow it. A private copy of the demo uses
the shared run like any gym. Every demo gym comes with its displays set up; see [demo.md](demo.md#what-a-sandbox-is).
