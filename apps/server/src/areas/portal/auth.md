<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Member authentication and household access

Members use the same Better Auth endpoints as staff. The auth middleware checks
the session's issuing gym before loading a principal. `createPortalPrincipalLoader`
loads staff roles first; a staff identity remains staff even when it is also
linked to a household. Otherwise it chooses one household link in this gym:

* with one usable link, that household;
* with several, the household stored with this session, if the user still has
  a link to it;
* otherwise none: the user keeps a signed-in session with no access, loaded as a
  staff principal with no roles. The admin then explains that the login has no
  staff access instead of showing the login form again, and a user with several
  households gets the portal's household picker.

In the same transaction it reads the person's own saved language (a staff user's
from their staff profile, a member login's from its member) and carries it with
the principal (`carryOwnLanguage`, `core/language.ts`), so the request's language
needs no read of its own.

No request body or parameter supplies the household scope, and the portal never
shows several households at once. Instead every logged-in portal answer
(`portalContracts` and `portalScheduleContracts`) names the household it was
read for: `{ data, householdId }` (plus `pagination` on lists), built with
`portalRoute` from the household this request resolved to, which also refuses an
answer that breaks its contract (a 500, never the answer). The context has just
one household field, at the top level. The household can
change between two requests (another tab switches, or a revoked link falls back
to another household), so the portal compares it with the household it asked
under and never keeps an answer for another one. Signed-link answers name no
household.

Every member-authorized write requires an `X-Portal-Household` header naming the
household the page has open. Authorization compares it with the session's freshly
resolved household before validation or the handler. A missing or mismatched
header returns 409, with `X-Portal-Household` naming the resolved household; no
write, Checkout or receipt-cookie replacement occurs. Reads that send the header
get the same check. The header is a precondition, never a grant of access. Ordinary
revision conflicts do not carry this response header. The household selector and
invitation endpoints use their own session permissions, not this write precondition.

## Choosing a household

`GET /api/portal/households` lists the signed-in user's own household links in
this gym (name and role) and the household the current request resolved to.
`POST /api/portal/households/current` stores a choice with the session
(`auth_session.household_id`, through `createPortalSessionStore`). It accepts only
a household the user is linked to in this gym, refuses staff identities, and is
audited. The choice is a preference, not a grant: every request rechecks it
against the user's current links, so revoking the chosen link returns the user to
the picker, or straight into the remaining household when only one is left. Each
session keeps its own choice. Both routes need a gym-bound session and answer 401
without one.

`createMemberHouseholdContext` implements the shared context interface with a
fresh database authorization snapshot. `createPortalAuthorization` reloads that
snapshot for member permissions and uses the same not-found response for scope
denials. Resource consumers still use `forHousehold`; the context is not a raw
database handle or a substitute for the household query boundary. Revoking a
household login removes its grant immediately, including for an existing session.

## Staff management and invitations

Staff manage household logins with `portal_access.manage`. The original user
list/create/revoke contracts are preserved. The additional portal-login listing
includes email addresses, read through the auth module. Mutations are audited.
Member-only grants require an adult date of birth, checked in the gym's timezone;
children use their payer's household access.

A payer login may name the member who uses it. Only owners and admins say so, and nothing
infers it: with `memberId` on a payer invitation or a created login (403, reason
`names_payer`, for front desk), or on an existing payer login with
`PUT /api/households/{householdId}/users/{householdUserId}/member` (`{ memberId }`, null for
nobody), which needs `staff.manage` too. The member has to be of that household (404) and
not recorded as under 18 (400, `recorded_child`); one without a birth date is allowed. A
member with another login is a 409 (`member_has_login`), and so is a member-only login, which
always names its member (`not_payer_login`). A change writes `household_user.member_changed`
with the member before and after, and leaves the login's scope as it was: every member of the
household. The listing marks a login with `hidesStaffNotes` when revoking it would open the
staff notes about its user (`areas/members/staff-notes.ts`), which the revoke dialog says.

Email and printed invitations expire after seven days. Tokens are random,
stored hashed in `auth_verification`, bound to the gym and to the household login
they grant, and placed in URL fragments. A deliberate resend (a new send generation) invalidates its
old token, and a retry with the same `sendGeneration` returns the first result, sends no second email and leaves the emailed token working; its delivery key is `portal.invitation:<household>:<generation>` (`infra/email/README.md`). Inviting a payer again replaces their earlier payer invitation to that household
whoever it names, so a corrected choice leaves no link with the old one. An invitation grants nothing by itself: the household login is created
only when the invitation is accepted. An address that already has a login for the
household, or a member who already has one, is a conflict. Staff identities cannot
be claimed through a member invitation. The staff invitation endpoint includes a
reason for these refusals and for a missing adult birth date on a member-only invitation.

The household's Portal access tab lists its outstanding invitations: the invitee's
address, the access granted (whole household or one member) and the expiry.
The tab flags member-only access at an older address. Replacing an outstanding
invitation first revokes it, then opens Invite with the member's current email.
`GET /api/households/{householdId}/portal-invitations` reads them through the auth
module, scoped to the gym and to the household in the route. An invitation that has
expired or been accepted is no longer listed, and neither a token nor its hash is
ever returned. Staff with `portal_access.manage` revoke one with
`DELETE /api/households/{householdId}/portal-invitations/{invitationId}`, which deletes
it and writes a `household_user.invitation_revoked` audit event in the same
transaction. Accepting a revoked invitation fails as for an expired one, whether the
invitee holds the link or a claim code already sent. An invitation of another
household or gym, an expired one, and any other verification row answer 404.

Inviting provisions an identity for the invitee's address. When an invitation is
revoked, or the hourly `members.portal-invitations.expire` job deletes it after it
expires, that identity is deleted too if nothing else holds it: no account (password
or Google), no other invitation row in any gym (an expired one counts until its own
gym's job deletes it), no pending passwordless onboarding claim, and no household
link, staff role or history in any gym. It is re-checked under a lock on the identity
in the same transaction, so an acceptance running at the same time either links it
first and keeps it, or finds the invitation gone. Its sessions go with it, so it can
no longer sign in by magic link to a session without access. Deleting a gym runs the
same cleanup for that gym's invitations.

A passwordless onboarding claim keeps its identity for as long as its claim code is
valid (one hour at most), even if an invitation for the same address is revoked or
expires meanwhile; an abandoned claim's identity is deleted with the gym's next hourly
job if nothing else holds it. A claim completed after its identity is gone anyway
answers 404, and the person starts again from the onboarding link.

Acceptance proves the account before linking it:

* **Password login:** the claim page asks for a password. An existing password
  must be supplied and is never replaced; a new account sets one. The token is
  consumed, the login created and any password set in one transaction.
* **Without password login:** email and printed invitations alike send a login
  link to the invited address. The household login is created on that link's
  callback, for the signed-in user the invitation names, while the invitation is
  still valid; completing consumes it.

## Joins awaiting confirmation

A password-mode join provisions no account (`public/pages/join.md`). Its completion calls
`requestPortalConfirmation`, an audited system marker on the household that holds no contact
details. Until the household has a payer login, the portal-login listing returns
`awaitingConfirmation` with the household's current address, and the staff panel offers to
confirm it. Staff check the person, then issue the printed payer invitation for that address;
the person sets the password, or proves an existing one, on `/portal/claim`. An invitation that
expires or is lost leaves the household awaiting, and printing again replaces it; revoking
the payer login later offers confirmation again. A household without an address, such as an
erased one, never awaits confirmation. Staff accounts are refused as for any invitation.

Password-mode installs have no mail to tell staff, so the dashboard does: the
`members.portal-confirmations` widget (`household-users.widget.ts`, for staff with
`portal_access.manage`) counts the households awaiting confirmation and lists up to
twenty by name, each linking to the Portal access tab of its first member. It holds no
address, and the dashboard hides it while nothing is waiting. A household with no
member left to open, such as one whose members were all anonymized, isn't listed.
Neither is one with an outstanding payer invitation issued at or after its latest
confirmation request, since staff have acted; it returns if that invitation is revoked
or expires, and its Portal access tab still lists the invitation. An invitation issued
before the latest request, such as the one a failed join sign-in left, doesn't count.
A household that already awaits confirmation gets no second request, so a sign-in retry
after staff invited it doesn't list it again. A join's own sign-in invitation issued after
the latest request, with no staff invitation after it, does let the retry write a new
request, so the household is listed.

## Onboarding links

An active onboarding link can create payer access only for its own household.
It neither consumes the onboarding link nor changes its card/waiver requirements.
The browser offers portal setup before those steps; completing the link without
claiming remains possible. With password login, the password proves the account
(an existing account's password must match) and the claim revalidates and locks
the signed link in the transaction that creates the login. Without password login,
the claim provisions the account if needed, links nothing, and emails a login link
to the address entered. The payer login is created on its callback, for the
signed-in user with that address, only while the onboarding link is still active
and unused. Passwords are refused in multi mode, and staff accounts are refused.

## Claim callbacks

Passwordless claims carry no stored pending state. The login link's callback is
`/portal/claim?claim=<code>`, a stateless code signed with a key derived from
`AUTH_SECRET` that names the gym, the user and the onboarding link or invitation,
and expires after an hour (never later than what it names). The magic-link
verification accepts no other destination besides the admin. The claim page posts
the code to `POST /api/portal/claims/complete`, which requires the signed-in
session of the user the code names in the same gym, rechecks the onboarding link
or invitation under a row lock, refuses staff identities, creates the household
login, audits it, and opens that household for the session.

Member password resets use the existing protected-account policy and terminate
the user's gym sessions. The reset route checks its household-login ID again
inside the password transaction; front desk cannot reset an account with a staff
role, and owners cannot be reset through the web interface.

## Composition

Composition supplies `createPortalPrincipalLoader` to `sessionMiddleware`, passing
the verified session so the loader sees its chosen household; mounts with
`createPortalAuthorization`; configures `configurePortalAccess` with the
invitation service and canonical gym origin; and passes the same invitation
service to `configureLinkPages`. The invitation service's `loginLink` sends the
claim login links through the auth service's `sendLoginLink`. Email delivery uses
the gym SMTP resolver. Tests exercise these exports with real PostgreSQL and the
real registrations.

A portal login sees and changes its own sign-in email on its account page
(`/portal/account`), and its password when it has one and the gym has password
sign-in on, served by the staff area's account routes
(`areas/staff/auth.account.ts`, described in `areas/staff/profiles.md`). They act
only for the session's own login, never take a household or login from the
request, and refuse a change link opened while another household's login is
signed in.

The PWA manifest, generated PNG icons and service worker are public assets. The
manifest names the app in the language of the request for it.
The worker has no fetch handler and stores no offline caches. Portal API responses
are private and uncached; the portal needs an internet connection.
