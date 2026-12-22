<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Operator area

The operator API of a multi-gym install: the actions whoever runs the install takes on
its gyms, under `/api/operator/`, apart from every gym's own API. The operator's guide
is [`docs/operator-api.md`](../../../../../docs/operator-api.md); the security rules are
in [`docs/security-model.md`](../../../../../docs/security-model.md#operator-api).

## Files

| File | What it holds |
| :--- | :--- |
| `operator.ts` | `createOperatorApi` (the app, its route list and the gym app's middleware), `operatorRoute`, `OperatorServices`. |
| `token.ts` | The token check and its failed-attempt limit; `assertOperatorToken`. |
| `create.routes.ts`, `hostnames.routes.ts`, `status.routes.ts`, `delete.routes.ts` | Each action's routes, one file per action group. |
| `hostnames.ts` | `createOperatorHostnameService`: add, verify and remove a gym's hostnames, for the routes and `gyms hostnames`. |
| `hostname-check.ts` | `createHostnameCheck`: the gym app's middleware serving a hostname's check token at `/.well-known/plaingym-hostname`. |
| `status.ts` | `createGymStatusService`: suspend and resume, shared by the routes and `gyms suspend` and `gyms resume`. |
| `suspended-notice.ts` | `createSuspendedNotice`, the gym app's middleware that shows a suspended gym's notice to page navigations at its hostnames. |
| `delete.ts` | `createOperatorGymDelete`: checks the confirming slug, then runs `areas/settings/gym-delete.ts`'s service with the operator actor and its retry of a `deleting` gym, so that overlapping deletions of one gym succeed once it is gone; the delete route and `gyms delete` both call it. |
| `routes.ts`, `jobs.ts` | The area's barrels: `routes.ts` lists every route file for the operator app (never `core/registry-areas.ts`); the area has no jobs. |
| `fixture.test-helper.ts` | The two-gym test fixture and the operator test app. |

The matching `gym-app gyms` commands are in `cli/gyms.ts` (the `gyms` dispatcher and
`gyms create`), `cli/gyms-hostnames.ts`, `cli/gyms-status.ts` and `cli/gyms-delete.ts`.
`cli/gyms-qr-key.ts` (`gyms qr-key`) has no API action; its service is `createGymKeyReplacer` in
`areas/settings/gym-keys.ts`. `cli/gyms-restored.ts` (`gyms restored`) has none either; its service is
`areas/health/restore.gyms.ts` ([System health and recovery](../health/README.md#a-multi-gym-database-restored-outside-the-app)).

## The app

`createOperatorApi(options)` returns nothing unless the install is multi-gym
(`TENANCY=multi`, or `options.mode`) and `OPERATOR_API_TOKEN` (or `options.token`) is set,
so no operator path exists and each answers 404. A token shorter than 32 characters,
or with anything but visible ASCII without spaces, throws, so the install doesn't start.

Otherwise it returns `{ app, routes, middleware }`:

* `app` is its own `OpenAPIHono`, with its own registry: `/api/openapi.json` lists none
  of its routes, and its document is `GET /api/operator/openapi.json`. Its routes are
  not in `core/registry-areas.ts`.
* `routes` is every mounted route, the document included; the document lists exactly
  these (`operator.test.ts`).
* `middleware` is for the gym app: it answers every request under `/api/operator/`
  from `app`, keeping the gym app's request ID and client address, and passes every
  other request on. The gym app mounts it after the restore gate and before static
  assets and tenant resolution, so an operator request resolves no gym from its
  hostname and the gym app's flood limit doesn't count it.

Every request first passes `createOperatorTokenCheck` (`token.ts`): a bearer token whose
HMAC-SHA256 over a random per-process value, keyed by the token, equals the configured
one's (`timingSafeEqual`). A missing or wrong token
answers 401 with `WWW-Authenticate: Bearer` and counts one failure for the client address
(`clientIp`) in a fixed one-minute window. Once an address has 10 failures in the window,
every request from it answers 429 until the window ends, a correct token included. The
count is kept in the shared rate-limit store (`SharedRateLimitStore.count` and `consume`,
budget `operator.token_failures`, no gym) when the runtime installed one, else in the
process. The token never reaches a log, an error, an audit row or the counters.

## Adding an action

An action fills its own route file and `cli/gyms-*.ts` list; no action changes
`createOperatorApi`'s options:

* Declare each route with `operatorRoute(definition, handler)`, spreading its contract
  from `operatorContracts` (`packages/shared/src/contracts/operator.ts`). Operator
  contracts declare no gym permission, so `route()` refuses them and they can't be
  mounted on the gym API; `operatorRoute` refuses a path outside `/api/operator/` and
  names the `operatorToken` security scheme on every route.
* Take what the action needs from `OperatorServices`: `system` for the `gyms` and
  `gym_domains` rows (the system-table lint allows `areas/operator/`), `scope` for the
  gym's own rows and its audit row (`auditActor({ kind: 'operator' })`), `clock`,
  `createGym` (`gym-app gyms create`'s service), `gymDelete` (the staff Settings
  delete's service) and `fetch` (never inside a transaction).
* The route reads its gym from its path, never from `context.get('context').gym`,
  which the operator app leaves unset.
* Add the matching `gyms` subcommand to its `cli/gyms-*.ts` list (`GymsSubcommand`), and
  test both against the two-gym fixture: the action changes gym A and leaves gym B's
  `gymRows` exactly as they were.
* Write the action's section in `docs/operator-api.md`.

## Hostnames

Only a verified `gym_domains` row resolves (`gymForHostname` and
`reportHostnameSnapshot` in `core/tenancy.ts`); a test that resolves a hostname it
makes with the `gymDomains` factory sets `verifiedAt`. `createOperatorHostnameService`
changes a gym's rows in its own context (`scope`), which sees only that gym's
hostnames, so a hostname another gym holds shows up only as the unique constraint's
conflict (409). Each change locks the gym's row first, so one gym's changes run one at
a time. `add` and `verify` take only a domain name with a dot, never an IP address
(`assertDomainName`, which `createGymService` also runs on a new gym's hostname);
`remove` takes any hostname the gym holds, `add` answers any the gym already holds
unchanged, and `verify` any it already holds as verified. Verify runs in three steps: store a new
random token and commit; fetch it back through
`https://<hostname>/.well-known/plaingym-hostname` with `fetch`, outside every
transaction (no redirect, 10 s, 1 KB); then, in a new transaction, set `verified_at`
and clear the token only on the row still holding that token. A failed check instead
clears the token in one compare-and-set on that token (no gym lock). Where the row no
longer holds it, verify answers that the hostname changed while it was being checked,
never the failure's reason.

`createHostnameCheck` is the other half: mounted in every multi-gym install's gym app
beside the operator middleware (with or without the operator API, since
`gyms hostnames verify` needs no token), before tenant resolution, it answers `GET` or `HEAD` at the check path with
the token of the unverified row for the request's `Host`, else 404, both `no-store`.

## Gym statuses

`gyms.status` is `active`, `suspended` or `deleting`. Only an `active` gym resolves a
hostname (`core/tenancy.ts`) or runs jobs (`core/tenancy-jobs.ts`). `deleting` is what
`areas/settings/gym-delete.ts` sets when a deletion starts; a deletion that fails
partway leaves it for a retry. `suspended` is a gym paused with its data kept.
`gymForHostname` (`core/tenancy.ts`) finds the gym a hostname names whatever its
status, for code that answers a gym that isn't active differently.

## Suspend and resume

`createGymStatusService` locks the gym row in the gym's own context and moves
`active` to `suspended` (suspend) or back (resume), bumping the revision and
`updated_at` and writing `gym.suspended` or `gym.resumed` by the `operator` actor in
the same transaction. The status the gym already has is a no-op; a `deleting` gym is
a 409 conflict. So is resuming a `suspended` gym whose `gym.deletion_started`
marker is at or after its `gym.suspended` one, or that has the first and not the
second: earlier releases marked a gym `suspended` while deleting it, so its uploads
may be partly gone. The markers are gym rows in `gym_markers` holding the latest
deletion start (set by `areas/settings/gym-delete.ts` when it marks a gym `deleting`)
and the latest suspend (set here), so the rule never reads the audit log; the
`gym.deletion_started`, `gym.suspended` and `gym.resumed` audit rows stay as history.
Before a resume decides, it runs the audit catch-up for a `suspended` gym
(`areas/health/README.md`), whose own jobs don't run: a deletion start or suspend an
earlier release recorded only as an audit row then has its marker
(`areas/health/markers.catchup.ts`). If that step fails, is waiting after a failure
or is still running when the request stops waiting, the resume answers 503
`unavailable` and the gym stays suspended.
Nothing else changes: sessions and links are kept, and tenant resolution and the job
policy already refuse a gym that isn't `active`.

`createSuspendedNotice` is middleware for the gym app of a multi-gym install,
mounted before static assets so it also covers the admin and portal pages. A page
navigation (a `GET` or `HEAD` accepting `text/html`, outside `/api` and `/webhooks`,
with no file extension; `isPageNavigation`) at a `suspended` gym's hostname gets
`suspendedNoticePage`: the gym's name and the text of
`public/suspended` messages in the gym's language (or, while the gym allows the
switcher, the one the visitor's `?lang=` or `lang` cookie names), with no assets of
its own, its one style allowed by hash, 503 and `no-store`. Every other request is passed on, so tenant resolution
answers it 404. A single-gym install passes every request on.
