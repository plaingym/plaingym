<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Portal shell

The portal first loads the signed-in user's households. A login with one
household goes straight in; a login with several sees a household picker and,
once one is chosen, a switcher in the header. Every portal query is keyed by the open household
(`['portal', gym, user, 'household', householdId, ...]`, built by `usePortalScope` in `household/api.ts` from the
household lists; the shell keeps its own context under a reserved `shell` segment no page key uses), so one household's cached pages can't be reached from another's. Choosing or switching
stores the household with the session on the server, then writes it into the cached household lists (after
cancelling a list load that began before the switch) and removes every other household's cached queries,
which also cancels their loads in flight. It then reads the lists again, asks for the bootstrap again and
returns to the portal home without waiting for that refetch. When that bootstrap answers in another language than the
page shows (the new household's member has their own, or the previous one had), the page loads again in it, but only
while the person has stayed on the portal home since the switch and nothing is being sent: otherwise the new language
shows from the next page load. Nor does it load again during a sign-out, or over a failed sign-out's message. A waiver
signature, a member's photo and a private booking aren't mutations, so their pages count them with `portalSend`
(`sends.ts`): one being sent puts the reload off until it ends, and a booking that goes on to a payment page leaves the
page to that. A
household the server opens on its own keeps the page, and its notice, until the next load. Every portal answer names the household the server read it for. An answer, the shell's context or a
page's, for a household other than the one its key names is never stored (the household lists are read again instead).
A page shows loading during a recovery it started, with its forms and signatures still mounted. One the shell started leaves the page on screen until the lists answer.
A failed recovery keeps the draft. A confirmed move resets the page's local state
and shows a notice to review the household and unfinished work, including on the household
picker after a revoked link. Recovery rereads a stale in-flight list answer until
it has made a fresh attempt to reach the conflict's household; a second mismatch
fails without looping. Portal 404s also refresh the household lists.
Portal writes name their page household in
`X-Portal-Household`; the server rejects a stale or absent household before the handler,
and a stale page refreshes the lists without showing a saved result or following Checkout.
The context names its household once, in the answer's top-level `householdId`. Once the server has
stored the switch, a later step that fails (the list read, going home) doesn't report a failed switch: the
portal shows the new household. The household lists, the bootstrap, the shell's own entries and root
queries such as demo discovery are not under a household's keys and stay.
Whenever the open household changes any other way, such as the server falling back to another one
because a link was revoked, the pages follow the new key at once; the shell removes the other households'
entries and refetches the bootstrap, so the pages and the name follow it. The household
the name was last settled for is kept in the query cache, not in the layout, so a layout that remounts
(or whose household lists were collected) still notices a change made while it was away.
From a change until the bootstrap refetch it asks for has finished, and after one that fails, the header
shows the generic "Signed in" label, never the previous household's name beside the new scope.
The header shows the gym's name and, under it, the signed-in person's name and their
scope in the open household (account holder or member), so switching logins or
households never loses track of who is signed in; a long name truncates, the scope stays.
The **Account** menu has sign-out and a per-browser theme choice (**System**, **Light**, or **Dark**).
With a household open, **Your account** in the menu opens `/portal/account` (`features/account`), where the login
sees its sign-in email, methods and households and changes its email.
The header stays at the top while the page scrolls, and the page's scroll padding keeps a control focused while
scrolling up from hiding under it. On a screen 500 px tall or less (a phone in landscape) it scrolls away with the page
instead. On a phone, **Menu** opens the navigation as a panel under the header, with the page behind locked and inert
(the skip link, the demo rows with any error message, including one that appears while it is open, and the source footer
too), and focus on the first link. The panel is as tall as its links, but stops 3rem short of the screen's bottom, so a
strip of backdrop shows
below it; it never gets shorter than one link, and when one wouldn't fit below the header, the panel moves up over the
header's lower edge so that one shows. **Menu** again, a link, Escape (which returns focus to **Menu**), a press outside
the panel, another navigation or a wider window closes it. A tap or press on the demo rows above the header only closes
it. On a wider screen the navigation stays beside the page, under the header, and scrolls on its own.
While the browser says it is offline, the portal's reads wait instead of failing, and a banner says so (before the
portal has opened, above the loading state). A
section whose code is already loaded shows its loading state when opened then, and its reads run once the browser is
online again; the portal loads every section's code in the background once it opens online, so a section opened offline
later shows its loading state under the banner; a section whose code hadn't loaded before the connection dropped reloads
the page, which needs a connection. A load that failed runs again when the browser comes back online or on the next
portal navigation; a browser that keeps a failed import loads that section's code only after a reload.
Writes don't wait: one made while offline is sent at once and isn't sent later, and fails if the server can't be reached. The open portal also
checks the browser's answer on each navigation, in case it changed without an event. The claim page (`/portal/claim`)
has no banner, so its reads don't wait.
The portal then reads the authenticated context and renders enabled `portalNav`
contributions using the current member role. The shell's own load error, with
**Try again** and **Sign out**, replaces the portal only while there is nothing to
show; a later read that fails keeps the header, the menu and the page as they
were, with no notice from the shell. The shared login page handles sign-in.
The invitation page consumes its fragment token in memory and removes it from
the address bar. With password login it asks for a password; without it, accepting
emails a sign-in link to the invited address. That link, and the one sent by an
onboarding claim, returns to `/portal/claim?claim=<code>`, which completes the
claim for the signed-in user, removes the code from the address bar and opens the
portal. Signing out clears the query cache before returning to login. While the
sign-out is being sent, the household picker and the header switcher can't be used.
A household the server opens meanwhile loads inside the portal, so the **Account**
menu keeps its **Signing out…** status; the failed-load view says it is signing
out, and its **Try again** waits until the sign-out fails. Either status, when it
mounts during a sign-out, is empty at first and fills a moment (100 ms) after it
appears, so that it is announced. A load still running
when the sign-out fails says so above the loading state, and while the sign-out is
being sent a failed load isn't read again by a window focus or reconnect. A portal
with no section to list (the household picker, or a household still loading) has
no menu. A second move by the server while a household is loading keeps that layout until the household lists have
been read again.
When the header or sidebar control that held the focus is removed and the focus fell to the page, such as the
household switcher once one household is left or a theme choice in a closing menu, the **Account** button takes it at
once; a view with no header leaves that to the next one. A link chosen in the phone menu leaves the focus on **Menu**,
and so does a path change that closes the open phone menu while the menu holds the focus.
The root layout supplies the source-code footer.

The home page summarizes the next booked, scheduled class within 30 days (not a
waitlist place), with the attending household members, and links directly to the
check-in code. It shows the current unsigned-waiver count and, for payers only,
the total number of open and past-due invoices. Rank progress follows the selected
visible member and includes the current rank, next rank and criterion bars; for a
member in no program with ranks, as in a gym without ranks, the card only links to
their progress page.
Each summary loads independently and offers a retry when it fails with nothing to
show; a read that fails later keeps the summary on screen. Every read uses
the open household's cache key and checks the response's household before display.

The portal-access member tab supports email or printed invitations, revocation,
and protected password resets when password login is enabled. Owners and admins also
choose which adult of the household uses a payer login, and revoking a login that hides
the staff notes about its user says so. Server permissions
are authoritative. A printed URL is displayed in full with wrapping so it remains
readable on paper.

Browser checks use the built web app and isolated API fixtures, while server tests
cover real authentication and database isolation. After `pnpm build` and installing
the pinned `e2e/` dependencies, run from the repository root:

```sh
node apps/server/node_modules/tsx/dist/cli.mjs apps/web/src/features/portal/shell/tests/browser-check.ts
```

The check uses headless Chromium (or `E2E_BROWSER_CHANNEL`) with an isolated temporary profile, checks 360 px and
1280 px, axe A/AA, touch targets, the household picker and header switcher,
invitations and resets, and Chromium's manifest
and installability checks. Screenshots are saved under `coverage/portal/browser`.
It closes its server/browser and removes the temporary profile on completion.
