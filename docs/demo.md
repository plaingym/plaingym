<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Running a demo

A demo lets people try PlainGym without an account of their own. Its entry host's
root is a server-rendered product page. **Try the demo** opens a shared, read-only
showcase with sample data and one-click owner, coach and student logins. The
button is disabled while the showcase starts, and a note asks visitors to
reload. The next link opens the repository configured for the install. Old
entry-host `/demo` links redirect to the product page. On the showcase, choose
**Make my own copy** on the start page or in the **Demo menu** to edit a private sandbox. If you reach
the per-network hourly limit, that button shows how many minutes to wait.
The copy dialog on `/join`, `/trial` and `/drop-in` shows the same wait.
Copies expire after two idle hours and at most 24 hours after allocation.
Each private copy keeps its start page at `/demo`, ending with the current deletion
time and a reminder that using the copy moves that time later, up to 24 hours
after it was created. The read-only showcase has no deletion notice. The product
page explains the private copy's lifetime without showing a specific deletion time.
**What's new** links to its sections on [credentials](credentials.md), [private lessons](private-lessons.md)
and packs for each kind of gym.
Its fifteen feature sections, [gym displays](gym-displays.md) among them, include
seeded screenshots in both color schemes and densities, with native popovers and
full-size links. The screenshots are in the page's language, or in English in a
language that has no set of its own. After them, the page shows
what a gym pays (Stripe's card fees and Twilio's text prices, paid to them directly)
and a summary of how PlainGym protects members' data. All assets come from the entry
host. A small script closes the phone menu after a visitor follows one of its links.
To refresh images, see the
[manual capture guide](../e2e/ux-pass/PRODUCT.md). Gym website roots and ordinary installs
keep their existing behavior.
Use a demo to evaluate the software, to train staff before launch, or to
show it to your board. Don't use it for your real gym: sandboxes are throwaway, and
demo mode is a separate kind of install.

If you only want to *try* the software, you don't need your own demo: use the public
one at [tryplaingym.app](https://tryplaingym.app). If you want to
rehearse your own gym's setup instead, install normally ([install.md](install.md)) and
use a test Stripe key ([going-live.md](going-live.md#1-try-it-in-test-mode-optional)).

## What a sandbox is

* **A private gym when you edit**, at its own random hostname, seeded with sample
  households, a class schedule, promotion history and a student's portal.
  The public website is on, with a sample tagline, about text, address, academy photo and logo,
  so `/` shows the gym's site: its programs, weekly schedule, plans and coaches. An owner can
  turn it off in Gym details. Every page of a demo gym, the website included, asks search engines
  not to index it (`X-Robots-Tag: noindex, nofollow`).
  Private lessons are on, with a 30-minute and a 1-hour lesson type taught by two coaches at their own
  prices on weekdays (**Settings → Private lesson types**) and two lesson packs. The student has bought
  a 1-hour pack (paid at the gym) and has one lesson behind them, one coming up and one the gym
  cancelled, so three credits are left. Other members have lessons paid at the gym: past ones marked
  attended or no-show, upcoming ones with their invoices still open.
  Coaches have asked for cover: three past classes were covered (two taken by another coach, one
  swapped by the owner), so the coaching report counts covers. Upcoming, one of Sam's classes and one of
  the coach login's own still need cover, and another coach already took one of the owner's classes.
  Tom Becker has opted out of announcement emails: his profile says so, and the owner login can clear it.
* **Credentials are kept** ([credentials.md](credentials.md)). Every coach has a **Background check**
  (restricted: only the owner and admins see it), a **Safeguarding course** and **First aid**; one coach's
  first aid has lapsed and a few records expire within 30 days. The safeguarding course is needed to coach
  classes tagged **Kids** (every kids or teen class, and no adult class), and every coach holds it. In the martial arts flavours members
  hold a **National governing body** membership (the judo club also a **Regional governing body**), needed to
  check in after two weeks' grace: a few expire soon, and Owen Murphy's lapsed weeks ago, so the kiosk
  refuses him. Warnings, reminders 30 and 7 days ahead, the weekly staff digest and the dashboard tile are on,
  and the **Credentials** report lists it all. The coach login's first aid record holds a sample certificate,
  and the student has sent in first aid with one, waiting under **Settings → Credentials → Review credentials sent in**; the student
  sees their own credentials in the portal. A sandbox takes no CSV uploads, so the credentials import
  (**Imports**) is described in [credentials.md](credentials.md) only.
* **Gym displays are set up.** The display link is on, with three sample documents (a student creed,
  gym rules as a PDF and a poster image), two round timers (**BJJ rounds**: five 5-minute rounds with a
  minute's rest; **Tabata**: eight of 20 seconds with 10 seconds' rest) and the weekly leaderboard,
  filled with this week's check-ins up to the time you get the copy or the gym becomes the showcase. A
  copy still in use when a new week starts shows only the new week's check-ins, like any gym. One sample
  adult is hidden from the leaderboard, and members under 18 are left out. The board starts in the
  Podium style, and most adults on it show an illustrated sample avatar they opted in to showing; a few
  show initials. A member gets at most two of the sample check-ins without a class on one day, so a
  board filled early in the week shows lower counts. The student login is on the podium with theirs on
  a board filled late in the week; one filled earlier may list them lower, and one filled on a Monday
  has no check-ins of theirs yet. Where they are on it, in a private copy turning the avatar off
  under **Household** shows their initials at the board's next update. In the demo, the leaderboard page
  has a button for each board style that changes the board on your screen only and saves nothing. The
  start page gives the leaderboard its own card, with a picture of the podium, its link and a link to
  each style; its **Gym screens** step links the display's first page, **Creed or rules** (the creed)
  and **Round timer** (**BJJ rounds**),
  and the Demo menu has **Weekly leaderboard**. In a private copy the leaderboard and each of those screens
  also have a QR code to scan from a tablet. The showcase has none, since it is replaced by another gym
  from time to time and a screen left on the old one's page stops working. Every private copy has a
  display link of its own.
* **One-click logins** as owner, coach and student, and as the latest members who
  joined in the sandbox, on its start page (`/demo`) and in the **Demo menu**. A small
  button on every page opens the menu: in the header of the admin and the member portal,
  and in the bottom corner elsewhere (on wide screens the sandbox's expiry shows beside
  it). The menu
  also goes to the start page, the admin, the member portal, the kiosk, the gym
  display, a round timer, the join
  page, the private lesson booking page (`/privates`, while private lessons are on),
  the gym's website (when it's on) and the outbox. If you're signed out,
  **Gym admin** and **Demo outbox** sign you in as the owner, and **Member portal**
  signs you in as the student. If you're signed in as the owner or an admin, the
  links use your current session; as anyone else, **Gym admin** and **Demo outbox**
  sign you in as the owner, and **Member portal** signs you in as the student if your
  session has no member access. The sample kiosk members check in by full name and PIN `2468`. The
  kiosk's name search shows one. An **Open training** check-in (one without a class) of **Marcus Rivera** or
  **Elena Petrova** adds to their count on this week's leaderboard: the sample check-ins without a class
  skip both on the day they are added.
* **No outside effects.** Emails and texts are captured in an in-app **outbox** the owner
  and admins can read. On a private copy's `/login` page, **Open my sign-in link**
  opens the link sent to the address you entered after choosing **Email me a
  sign-in link**, without the owner. General uploads are off. A demo refuses to
  start with a live Stripe key.
  The sample gym has member texts enabled, with fictional consenting recipients
  and example texts in the outbox. SMS provider credentials are never consulted.
* **Test payments, optionally.** With a Stripe *test* key configured for the install
  (see below), `/join` takes payments with Stripe's test cards; without it, billing
  shows as not configured.
* **Idle expiry.** Copies expire after `DEMO_IDLE_HOURS` (default 2) without a
  request, at most 24 hours after allocation. Activity is persisted at most once
  every five minutes. Background discovery polls do not count as activity.
  Cleanup checks every five minutes.
* **Ready copies.** `DEMO_POOL_SIZE` (default 5) keeps gyms seeded ahead, one at
  a time. It must be at most `DEMO_MAX_SANDBOXES - 3`, leaving slots for the
  showcase, its replacement and a private copy (with several flavours, below, every
  flavour's pool and two slots per flavour). Empty-pool visitors see their
  place in line, including unfinished pool seeds ahead of them. The oldest live
  ticket receives the next ready pool gym. A ticket nobody polls for five minutes
  (the open page polls every two seconds) lapses, and every ticket ends an hour
  after it was issued; either way its reservation is released, or, when its gym
  is already seeded, given to the pool for the next visitor. A ticket served
  just before its end still opens its copy within the ten-minute handoff
  window. `DEMO_MAX_SANDBOXES` (default 50) includes the
  showcase, pool and queued reservations.

The showcase uses `showcase.<DEMO_DOMAIN>` (another flavour's, `showcase-<id>.<DEMO_DOMAIN>`), one level below the demo domain, and
is replaced when the date changes (demo gyms run on UTC), so its sample birthday stays
on today, remaining available until the replacement is ready if capacity delays
the swap. Each gym records the release whose seed filled
it, so after an update the showcase is replaced as soon as a gym the running release
seeded is ready, and visitors get such gyms first; older pool gyms are removed once
current ones fill the pool, or sooner when the cap leaves no room. It refuses changes including kiosk check-ins, bookings, public
submissions, magic-link requests and signed links, and runs no gym jobs. Its
`/login` page offers one-click owner, coach and student sign-ins. Copies open
signed in as the selected seeded role on the same static page where possible.
Resource-detail URLs open the role's home because each seed has different resource IDs.

The sample content comes in **flavours**, one per kind of gym: its content pack, programs, class
schedule, ranks and promotion history, coaches' ranks and bios, website text, timers and display
documents. Households, members, attendance patterns, billing and waivers are the same in every
flavour. The default flavour is `bjj`, the jiu-jitsu academy described above. `judo` (a judo club)
and `karate` (a karate dojo) use their packs' kyu and dan ranks, and `taekwondo` (a taekwondo school)
its pack's geup and dan ranks, with geup and poom ranks for the children. `muay-thai` (a Muay Thai gym) and
`functional-fitness` (a strength and conditioning gym with a teen class in place of kids classes)
are gyms without ranks. In all but `functional-fitness`, the adult classes are in the pack's adult program and the kids
classes in its kids program (on its youth belts, where the pack has ranks), each tagged **Fundamentals** or
**All Levels**; in `functional-fitness` the adult beginners' class is in the pack's beginners' program.

`DEMO_FLAVOURS` (comma-separated flavour ids, the default first; unset, `bjj` alone) picks the
flavours a demo runs. Each keeps its own ready pool (`DEMO_POOL_SIZE` for the default,
`DEMO_FLAVOUR_POOL_SIZE` for each other) and its own showcase, replaced on the same schedule: the
default's at `showcase.<DEMO_DOMAIN>`, each other's at `showcase-<id>.<DEMO_DOMAIN>`. A visitor's
copy is of the flavour they were looking at, and waits only behind copies of the same flavour. With
several flavours:

* The product page's **Try the demo** opens the default flavour's showcase, and a row of links under it
  opens each other flavour's (a flavour whose showcase is still starting shows a disabled button). Its
  packs section has the same links.
  `/?flavour=<id>` on the product page makes **Try the demo** open that flavour's showcase, so a link
  can take visitors straight to it; an unknown flavour, or one the demo doesn't run, opens the default.
* The start page and the **Demo menu** offer **Switch gym type**, a link to each other flavour's
  showcase. On a showcase, `/demo?flavour=<id>` opens that flavour's showcase if it is ready;
  while it is still starting, the visitor stays on the showcase they opened.
* **Make my own copy** copies the flavour of the showcase you're on.

A gym type without ranks shows a **Class packs and attendance** step on the start page where a gym
with ranks shows **Ranks and promotions**, and its coach and student descriptions speak of attendance
instead of promotions. A flavour removed from `DEMO_FLAVOURS` has its pool and showcase removed at the
next refill. When the default (the first id) changes, the old default's showcase serves
`showcase.<DEMO_DOMAIN>` until the new default's takes that address, which comes before visitors
waiting for a copy of the new default. A copy asked for there meanwhile is of the showcase on screen,
or of the new default if the old one was removed. The same
sample content can fill a test gym on any install: `pnpm seed <gym-uuid>` (or
`gym-app seed <gym-uuid>` in the container) with `--flavour <id>` to pick a flavour; an unknown id is
refused with the list. A demo sandbox takes only its own flavour. Flavours live in
`apps/server/src/demo/seed/flavours/`, one file each ([its README](../apps/server/src/demo/README.md#flavours)).

A demo needs a multi-gym install: `TENANCY=multi`, `DEMO_MODE=true`, a
`DEMO_DOMAIN` with wildcard DNS and TLS, and working S3-compatible storage (even
though visitors can't upload). The variables are in [configuration.md](configuration.md).

## Option 1: on your own computer

For looking around, or for developing. You need Node.js, pnpm and Docker; the
exact versions are in [development](development.md#local-development).

1. Follow "Local development" in [development](development.md) to create your `.env`, run `pnpm install`
   and `pnpm dev:up`.
2. Add the demo settings from ["Sandbox demo over local HTTPS"](development.md#sandbox-demo-over-local-https) on the same page
   (`TENANCY=multi`, `DEMO_MODE=true`, `DEMO_DOMAIN=demo.localhost`,
   `PUBLIC_ORIGIN=https://demo.localhost`, `AUTH_PASSWORD_LOGIN=off`) and the
   `UPLOADS_S3_*` values from `.env.example`.
3. Run `pnpm dev`, then in another terminal `pnpm dev:proxy:up` and `pnpm dev:proxy:trust`.
   Restart your browser once so it trusts the local certificate.
4. Open **https://demo.localhost/** and choose **Try the demo**.

The demo redirects to HTTPS on port 443, so nothing else on your computer can be
using that port. Stripe test payments are optional; the setup is in the
[demo mode notes](../apps/server/src/demo/README.md).

## Option 2: on a server

A one-command installer sets up a public demo on an Ubuntu server with wildcard TLS
through Cloudflare DNS. It asks for the demo domain, an ACME email, a Cloudflare DNS
token and your S3 bucket's details, checks them all before changing anything, and prints
the demo's address. The steps, the DNS records it needs, optional Stripe test
billing, and updating a demo are in [`deploy/demo/README.md`](../deploy/demo/README.md).

## A tour of the sandbox

1. On the start page, sign in as **Owner**: see the dashboard, **Members**, **Schedule**,
   **Ranks & promotions**, **Invoices** and **Settings**. On **Schedule**, the classes marked
   **Needs cover** are waiting for a coach; **Reports → Coaching** shows each coach's classes and
   covers; **Private lessons** shows the booked, attended and cancelled lessons
   ([private-lessons.md](private-lessons.md)).
2. Sign in as **Coach**: take a class that needs cover with **Cover this class**, or withdraw
   your own request.
3. Sign in as **Student**: book a class, book a private lesson with a pack credit, show the
   check-in code and look at the progress page ([member-portal.md](member-portal.md)).
4. Open **Gym website** from the **Demo menu** to see the public site, and **Book a private
   lesson** to book as a visitor. As **Owner**, **Settings → Website design** holds a sample
   design as a draft, with an extra page (**Your first class**) written in HTML around the live
   schedule and plans: preview it, publish it, then roll back or reset to the default look.
5. Open the kiosk and check in a sample member by name and PIN `2468`.
6. From the start page's leaderboard card and **Gym screens**, open the [gym displays](gym-displays.md) on a
   tablet or TV, and try each board style with the leaderboard's buttons. In
   a private copy, sign in as **Owner** on your phone and press **Start** under **Settings → Timers**:
   the **BJJ rounds** screen follows. On the showcase the timer runs only on the screen you start it on.
7. If test billing is configured, follow the start page's join steps: join through
   `/join` with the test card number it shows (any future expiry and any CVC; no real
   money moves), then find the invoice as the owner.
8. As the owner, open the **Demo outbox** to read the emails the actions sent; the
   sign-in link for your new member portal is there. After that, sign in again as
   your new member from the start page or the **Demo menu**.

Throw the sandbox away when you are done: it expires by itself.
