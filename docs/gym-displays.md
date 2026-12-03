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
* **Turn off** (after a confirmation) removes the link. Every display page is then not found.

Each change is audited (`display.link.created`, `display.link.regenerated`, `display.link.removed`) without the
token. A change made from two places at once is refused for the later one, which reloads the link.

The link opens the hub: the gym's name and a tile for each page the gym shows, or "Nothing to show yet". The
pages ask for nothing else: anyone who has the link can open them, so keep it to the gym's screens, and
regenerate it when it has gone further. What protects it is in
[security-model.md](security-model.md#display-link).

## The leaderboard

The display settings hold two leaderboard switches: whether the gym shows its leaderboard, and whether it
includes members under 18. Both are off for every gym. No leaderboard page is shown.

## Hiding a member from the leaderboard

Every member has a hidden-from-the-leaderboard flag, off for everyone. Staff who manage members can set it with
the member update (`leaderboardHidden`).

## Documents

A gym can hold up to 50 display documents, each a text (up to 10,000 characters), a PDF (up to 10 MiB and 20
pages) or a PNG or JPEG image (up to 10 MiB), in the order staff give them. Staff can't add one yet, and no
document page is shown.

## Timers in the admin

**Settings → Timers** is for owners, admins and coaches (`timers.manage`). A round timer has a name, 1 to 50
rounds, a round length of 10 seconds to 60 minutes, a rest of up to 10 minutes between rounds, an optional
get-ready of up to 60 seconds, and an optional warning up to 60 seconds before a round ends (shorter than the
round). A gym has at most 50 timers.

The section lists the timers, with **Add timer**, **Edit** and **Delete** (after a confirm). Each timer shows its
total length (get-ready, every round and the rests between rounds), its public link `/timer/<key>` with a QR code,
and a large control panel: the phase (ready, get ready, round *n* of *m*, rest, finished), the seconds left, and
**Start**, **Pause**, **Resume** and **Reset** buttons sized for a phone held in one hand. The section reads the
timers again every second while it is open, so a Pause on one admin shows on every other within about a second.
The link's key is 128 random bits, made when the timer is created and never changed by an edit. Saving a timer's
settings resets its run to idle on every screen. Creating, editing and deleting are audited (`timer.created`,
`timer.updated`, `timer.deleted`, without the key). On the shared demo every change is refused as read-only; the
control panel then runs the countdown in that browser only and says so.

The staff API is `GET` and `POST /api/timers`, `GET`, `PUT` and `DELETE /api/timers/{id}` (an edit or delete
sends the timer's `revision`) and `POST /api/timers/{id}/run` (an `action` and the `runRevision` it saw), all
under `timers.manage`.

## The timer screen

No public timer screen is shown yet. A timer's run is kept on the server, for every screen to follow once there
are screens: idle, running or paused, with the time
counted so far. **Start** starts an idle or finished run from the top, **Pause** keeps the time counted,
**Resume** continues from it, and **Reset** returns to idle. Each action names the run it saw; when the run has
changed since (another screen acted first, or the timer's settings were saved, which resets its run), the action
is refused and the screen shows the run as it is. A screen works out the phase (get ready, a round, the rest after
it, finished) and the seconds left from the run and the server's time. Run actions aren't audited.
