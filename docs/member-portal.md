<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Member portal and booking guide

The member portal (`/portal`) is where members and parents book classes, show their
check-in code, see their progress, pay invoices, update their card and sign
waivers. It works in a phone browser and can be installed to the home screen. This
guide covers setting up what members book, inviting them, and what they see. Who can
see what is described in [security-model.md](security-model.md).

## 1. Set up what members can book

1. **Classes.** In **Schedule**, add weekly classes (*New weekly class*) and one-off
   sessions (*New one-off session*). A weekly class can run on several weekdays: tick
   each day and Save makes one weekly class per day with the same time, coach,
   capacity and programs, all or none. Editing a weekly class changes that one day's
   class, with a single weekday. A session with a **capacity** needs a booking:
   members book it in the portal, and when it is full they can join its waitlist
   through the cancellation cutoff.
   A session with no capacity needs no booking, and the portal shows "No booking needed".
   Changing a weekly class's capacity also changes its upcoming sessions that still
   have the old capacity; a session given a different capacity keeps it. A lowered
   capacity also leaves a cancelled date unchanged when more members were booked at
   its cancellation than the new capacity (members erased since the cancellation
   don't count).
2. **Booking rules.** In **Settings → Class and booking rules**, set:
   * **Booking window (days)**: how many calendar days before the class date booking
     opens, from midnight in your gym's timezone (`0` opens it on the day);
   * **Cancellation cutoff (minutes)**: how long before the start a member can still
     cancel or leave the waitlist. After it, the portal says to contact the gym.
3. **Waivers.** Create the documents members must sign under **Waivers and
   agreements**; members sign them in the portal (or when joining online).

## 2. Give members a login

A member gets in through a login linked to their household. Staff create the link
from the member's profile, on its **Portal access** tab:

1. Open **Members**, then the member (or the household's payer).
2. On **Portal access**, enter the **Login email** and choose the access:
   * **Whole household (payer)**: manages everyone in the household, sees invoices
     and saved payment methods, signs for children;
   * **This member only**: an adult sees only their own profile and bookings. It needs
     a date of birth showing the person is at least 18. Children use their payer's
     login.

   For a payer, an owner or admin can also answer **Whose login is this?** (below).
3. Choose **Send email** or **Print private link** and select **Invite**. The invitation
   expires after seven days, and **Revoke invitation** stops its link working.
   Nobody has access until they accept it.

**Invite** starts with the member's current email. The tab flags older addresses
on their member-only invitations and logins. **Resend to current email** asks you
to revoke the old invitation, then opens **Invite** with the current address.
If the gym rejects an invitation, the dialog explains when the address is already
linked to the household, the member already has a login, the address belongs to staff,
or the member needs an adult date of birth. To change an existing login's access,
revoke it and invite the person again with the intended access.

**Whose login a payer login is.** A payer login belongs to a household, and doesn't say
which of its members signs in with it: the payer may be a parent who doesn't train. The
app never guesses. Owners and admins can say so under **Whose login is this?**, on a payer
invitation or later with **Choose whose login** on the login: one of the household's adult
members, with or without a date of birth, or nobody. Each login row shows the choice
(**Used by**), and each change is audited. A member has at most one login, and a member
recorded as under 18 can't be chosen. The choice changes nothing the login sees or does
for the household. It does mean that:

* a member without a date of birth counts as an adult, so they appear on the
  [weekly leaderboard](gym-displays.md) and decide their own photo and choices;
* a coach or front desk user can't open the [staff notes](security-model.md) about
  themselves, and can open those about the rest of their household.

A member with their own **This member only** login keeps an adult date of birth: it can't
be cleared, or changed to one under 18, until that login is revoked. A CSV import that
would change it so reports that row as an error.

If the payer opened their onboarding link before accepting an invitation that names a
member, the invitation is still accepted and the login stays as it is: choose its user on
the login. When the member a payer login names is **deleted** while others remain in the
household, the login stays for them and names nobody. When that member is **erased**, the
login goes with them, so invite the household's payer again.

A payer login that names nobody, as joining online creates it, is **not** removed by an
erasure while the household has other members, even if it was the erased person's. The
erased member's profile says when there is one from before the erasure, to owners, admins
and front desk staff: if it was that person's, revoke it under **Portal access**. A payer
invitation that names nobody stays too, and the profile doesn't mention it: revoke it
there if it was theirs.

Revoking a payer login that names nobody, in a household with an erased member, also
removes its sign-in shortly afterwards: the password, any Google link, the sessions, and
the email and name (where the gym's history still refers to the login, only an ID stays).
A sign-in that a staff role or staff profile, another household or another gym on the same
install still uses is kept, and one with an open invitation is kept while that invitation
lasts. If the login was a remaining parent's, invite them again: they set up sign-in anew.
Revoke the login before you delete the erased member's record: with no erased member left
in the household, revoking it removes its access only.

What the member sees when they accept depends on your email setup:

* **Gym has email:** accepting emails a sign-in link to the invited address; every
  later sign-in is by an emailed link.
* **No email set up:** accepting asks them for a password (12–128 characters). Staff can
  reset it from the same tab (**Reset password**).

When the gym has a Google OAuth client, from the install's configuration or entered by the owner ([configuration.md](configuration.md#google-sign-in)),
the portal's sign-in page also offers **Sign in with Google**. It signs in only an
existing login whose email is the Google account's address, once both addresses are
verified, so a member whose login has an unverified address (a password login on a
gym without email) still signs in by password.

When the gym signs in by password, a household that joins online through `/join` is
listed on the dashboard under **Households awaiting portal confirmation**, and its
**Portal access** tab shows **Awaiting portal confirmation**. A password login can't
prove who owns an email address, so check the person, then **Confirm and print
invitation**; they set their password from it. A printed invitation proves who
held the paper, not whose address it names, so when the gym also signs in by email
link, the address's first login link sends it one email saying its login already has
a password (never what it is) and, if the reader didn't set it, to ask the gym for a
new one. The password and the sessions stay as they are, and that email is sent once.
If the address's owner had already opened a login link before the invitation was
accepted, no later link would say so: the acceptance itself then sends the address one
email that a password was set for its account (again never what it is, and what to do
if the reader didn't set it). An address never gets both emails, for an emailed
invitation as for a printed one, and one that can't be sent isn't tried again.

When the gym signs in by email, online joiners see the same conditional sign-in link
message. If the address belongs to a staff login, the household's **Portal access** tab
shows the refusal so staff can invite the member with another address.

Revoking a login (**Revoke access**) removes access at once, including an open
session. The person's sign-in itself stays, except for a payer login that names nobody in
a household with an erased member (above). Front desk can't revoke their own login, since it is what hides the staff
notes about them; someone else has to. When revoking a coach's or front desk user's login
would open those notes to them, the dialog says so: link their staff profile to their
member first to keep the notes hidden. The staff profile form (**Staff**) says the same when
clearing or changing its member or account would open them, and when linking a member would open
the notes on others in the household because the account's login there names nobody. A person with logins to several households
picks one when they sign in and can switch from the portal header.
**Account** → **Your account** shows their sign-in email and lets them change it. They first give their current password
(where they have one and the gym has password sign-in on) or open a link sent to
their current address; the change then applies when they open the link sent to
the new address (see [security-model.md](security-model.md#sign-in)).

## 3. What members see

Members open `https://your-gym/portal` (or the root address, when the website
module is off) and sign in. In the **Account** menu, members can choose **Light**,
**Dark**, or **System** to follow the device. The browser remembers the choice.

The portal takes the gym's colors, fonts and corners once any of them is set under **Settings → Gym details →
Brand**. When the gym chose a background or card color, the portal is light or dark to match it and members have
no theme choice.

Each adult member also chooses their **Language** in the **Account** menu: the gym's
default or any language the app ships, saved as their own, after which the portal
reloads in it. A child's own login has no such choice: the payer decides it. The
sign-in page has the same choice for visitors; it is kept in the browser, and an adult
who signs in with no language saved keeps what they chose there as their own. A saved
language wins over a choice left in the browser once its owner signs in, in the portal
and the admin alike. While someone has no language saved and the browser keeps a choice
in another language than the gym's, the **Account** menu shows that language as chosen,
marked **(this browser)**. Choosing the same language without that mark saves it as their
own; choosing **Gym default** there clears it and the page reloads in the gym's language.
On the **Household** page each adult sets their own language and the payer each
child's. Staff set any member's on the member page, which shows it (or **Gym
default**) to staff who can only view the member. A gym that turns the language
switcher off hides these choices from members and visitors; staff still set them.
Erasing a member's personal data clears their saved language.

Booking confirmations from the waitlist, staff cancellations of a booking and
notices that a whole class was cancelled or restored, by email or text, are written
in the reader's own language, else the gym's. So is the portal's sign-in link. When
one of these emails, or an announcement, goes to a household's billing address, it
follows the single adult there, even when it is about a child who chose another
language. That adult must be a payer: a payer login is linked to them, or the
household has payer logins and none is linked to a member. A receipt follows
the language the portal shows. The check-in kiosk shows the gym's language.

| Page | Who | What it does |
| :--- | :--- | :--- |
| **Schedule** | Everyone | One week of classes at a time. **Book**, or **Join the waitlist** once the booking window opens; **Cancel booking** or **Leave the waitlist** until the cutoff. A payer can book for each household member. If the week can't be loaded again after a booking or cancellation, the page says so with **Try again** and offers none of these until it loads. |
| **Check-in** | Everyone | A QR code for the kiosk camera, per member. **Replace this code** if it was shared or a device was lost; the old code stops working at once. |
| **Progress** | Everyone | Current rank and what's next in each program that has ranks, promotion history (with the certificate or registration number staff recorded on a promotion, when there is one; promotion notes stay with staff) and attendance: this week's visits, the streak, the last 12 months as a grid with a square for each day (also as a table), then the visits, newest first. The streak counts the weeks in a row with a visit; weeks start on Monday in the gym's time zone, and the current week can't end the streak until it's over. Staff see the same grid on the member page's **Attendance** tab. A member in no such program and with no promotion sees attendance alone; where the gym has an active program whose rank system has ranks, the page says rank progress will show after training in a program with ranks. |
| **Billing** | Everyone (invoices: payers) | A **Class credits** card shows how many classes are left and when the soonest credits expire, for each household member who holds credits (a payer sees every such member; other adults see only their own, or "No class credits"; read-only, and nothing is sold here). Payers also get invoices, **pay** an open one or **update the card** on Stripe's hosted page, and receipts for paid invoices. |
| **Private lesson packs** | Everyone (buying: payers), while private lessons are on | Each member's private lesson credits, and the packs the gym sells online, which a payer buys for a household member through Stripe Checkout (`docs/private-lessons.md`, Buying a pack in the portal). |
| **Waivers** | Everyone | Documents waiting to be signed and signed copies as PDFs. A payer signs for a child whose recorded date of birth is under 18; for a member with no date of birth, the page asks the payer to have the gym add it. |
| **Credentials** | Payers and adult members | The credentials the gym keeps on file (memberships, certificates, checks) for each household member the login can see, with their state, dates and earlier records; restricted ones never show. Where a type lets holders send their own in, **Send in** or **Send in a renewal** asks for the number, dates and a photo or PDF of the card; an adult sends their own and the payer a child's. A submission waits for staff to check it, and the holder gets an email when it's approved or rejected ([credentials.md](credentials.md), Sent in by holders). The menu lists it only while the gym keeps a credential for members (a type members hold that isn't archived or restricted); otherwise the page, opened by its address, shows "Nothing on file." |
| **Household** | Payers (members read-only) | Contact details (phone numbers have a country code choice), and each person's profile and memberships. A payer gives text message consent for themself and for a child whose recorded date of birth is under 18; for a member with no date of birth, the page asks the payer to have the gym add it. Each adult chooses or removes their own photo, and the payer each child's; the gym sees it on the member page. A child's own login shows its photo without changing it. |

To install the portal, a member uses the browser's *Add to home screen* / *Install
app* option.

Paid, partially refunded and fully refunded invoices offer **Download receipt**.
The PDF includes the total successfully refunded amount when there is one;
pending or unsuccessful refunds do not count. Receipts also work in demo sandboxes.

The payer's **Payment methods** section marks the household default. It shows a
card's network, last four digits and expiry. Saved bank accounts show the bank
name when available and the account's last four digits. When the default is a
bank account or the household has only saved bank accounts, **Use a card instead**
opens Stripe Checkout to choose a payment method for automatic payments. A
household without saved payment methods sees **Add a card**. Stripe also offers
an eligible bank account when the gym has enabled bank payments.

### Private lessons

While the gym has private lessons on ([private-lessons.md](private-lessons.md)), the
**Private lessons** page lists the upcoming and past private lessons of the
household's members: a payer sees every member's, other adults only their own.
**Cancel** is offered until a lesson's cancellation cutoff: a credit comes back
(not one whose pack has expired or was refunded), an unpaid invoice is voided and
a card or bank payment is refunded in full (the gym hands back cash or another
payment staff recorded in person). After the cutoff the page says to contact the
gym, and a cancelled lesson says whether anything came back. When the list can't
be loaded again, the page keeps what it showed, says so with **Try again** and
offers no **Cancel** until it loads.

**Book a private lesson** on that page books one: a member for themselves, a
payer for any member they may book classes for, except a cancelled member. They choose a lesson type, a
date and an open time with one of the free instructors and its price, then pay
with a private lesson credit of the type (the default when there is one), at the
gym, or online through Stripe Checkout, as the gym's payment rule allows
([private-lessons.md](private-lessons.md), Booking in the member portal).

## How booking works

* To book or join a waitlist in the portal, a member must be active, on a trial
  or a visitor. A prospect who holds an unused, unexpired class credit can book
  and check in at the kiosk too; their status stays prospect. The portal refuses
  other prospects, and frozen and cancelled members, with a message to contact
  the front desk; for a prospect without a credit, staff set the member active
  or book for them. Bookings a member already holds stay, and they can still
  cancel them.
* A member who has held class credits also needs an unexpired credit or an active or
  trial membership to book or join a waitlist in the portal. If neither is
  available, the portal refuses the booking; contact the front desk. Booking does not
  reserve or spend a credit. Staff can still book on the member's behalf, whatever
  the member's status or credits.
* At the kiosk, a member who has held credits and has neither a usable credit nor
  an active or trial membership sees the neutral front-desk message. The kiosk
  shows no credit balance or reason; staff who can read billing can inspect the
  standing reason.
* Booking a full class puts the member on the **waitlist** at a numbered position.
  A new booking first promotes eligible waiting members, so it never takes a place they can fill.
* When a place opens (a cancellation, or you raise the capacity), waitlisted members
  are promoted in order and told by email, if member emails are on. A place a member
  waitlisted for in the portal is skipped while the portal would refuse them a new
  booking (say they were since frozen, or their class credits ran out); they keep
  their place in line and the next member is promoted. Once they can book again (their
  membership is activated or resumed, staff change their status, or they get class credits),
  their places in line are promoted where a place is free, without waiting for the class's
  next booking change. Promotion stops
  at the cancellation cutoff, so the waitlist is frozen near class time and a freed place
  can be booked by staff or through the portal. The portal and staff booking forms
  stop offering the waitlist after the cutoff; the server also refuses joining it.
* A member who cancels in the portal (for themself or a household member) gets no notice.
  When staff cancel one member's booking from the class's **Bookings and check-ins** list,
  they choose whether to tell the member: **Email**, **Text**, both or neither (both start
  unticked), with an optional note that goes in the email only. The email goes to the
  member's own address or the household's billing address when member emails are on,
  the address can receive email, and the recipient hasn't opted out. The text goes
  to a phone with notices consent when member texts are on. Each choice works
  independently. Both messages name the member, the class and its date and time. Erasing the
  member, or booking them into the same class again before the notice goes out,
  suppresses both, even if that later booking is cancelled too: only a notice
  staff chose for the latest cancellation goes out, with its own note. If the
  cancellation opens a place, the waitlisted member is promoted first, so a slow
  notice never costs them the place, and they get their own waitlist notice.
* You can lower a class's capacity only to the number of people already booked.
* Booking and waitlist promotion are safe when many people act at once; the server
  re-checks capacity for each change.

## Check it works

1. Create a test household and invite yourself as its payer with an email you control
   that isn't a staff sign-in address: staff accounts can't be given portal logins.
2. Accept the invitation and sign in at `/portal`.
3. On **Schedule**, book a class inside the booking window, then cancel it before the
   cutoff. Try a full class to see the waitlist.
4. On **Check-in**, create a code, and scan it at the kiosk (`/kiosk`) or check in
   there by name and PIN. Register the kiosk device under **Settings → Kiosk devices**,
   then scan the setup code it shows, or open the setup link, on that device. They are
   shown once, and replace the device token stored in that browser. To update an
   already-open kiosk tab, paste the setup link into that tab's address bar. If
   that browser is still signed in as staff or a member, the kiosk asks you to
   sign out before it shows check-in.
   If the device has no camera, use name and PIN. Scanning a code or receiving a
   response restarts the idle period; unfinished QR selections reset after 60
   seconds without pointer or keyboard activity anywhere on the kiosk page.
   Completed results reset after eight seconds without activity. After a request
   error, **Try again** starts a fresh scan. A camera access error also offers
   **Try again** after allowing access. Production kiosks check the server release
   before each lookup or check-in and reload when their bundle is stale.

## Sending a member a link

Members who haven't signed in to the portal can still finish their part through a
signed link. On a member's record, the **Links** tab sends one to that member's
household. Front desk staff, admins and owners see it; coaches don't.

1. Pick the **Purpose**: **Complete registration** (the household signs the current
   waivers and saves a payment method), **Update card** (save a new card on file) or
   **Sign documents** (this member's waivers). Pay links are sent from the invoice
   instead.
2. Pick how to **Send by**: **Email the household** (to the household's email),
   **Show the link** (shown on screen to copy or open on a front-desk tablet, with
   nothing sent), or a text to the household's billing phone or one of its members.
3. Send it. Every link expires after seven days.

Texts go only to phones with notices consent and a valid number, and each text is
charged to the gym. A card update link can be texted only to the payer: the
billing phone, or, when there is none, a member at the billing email. Recipients
who can't get a text are shown but disabled, with the reason. If the app can't
confirm a send, it says so and the button reads **Send again**: check with the
member before sending another.
