<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Operator API

A multi-gym install (`TENANCY=multi`) can be run through the operator API: a JSON API
under `/api/operator/` for whoever runs the install, apart from every gym's own API
under `/api`.

The security rules are summarized in [security-model.md](security-model.md#operator-api);
the code and its conventions are in `apps/server/src/areas/operator/README.md`.

## Turning it on

Set `OPERATOR_API_TOKEN` ([configuration.md](configuration.md)) and restart the app.
The token must be at least 32 characters of visible ASCII with no spaces, or the app
stops at start; `openssl rand -hex 32` makes one. Without it, and on every
single-gym install, the operator API doesn't exist: every path under `/api/operator/`
answers 404, as an unknown path does.

The API answers at any hostname the install serves, before the app looks up a gym by
hostname, and an operator route names its gym in its path. To reach it from some
networks only, restrict `/api/operator/` at your reverse proxy.

## Authentication

Every request, the OpenAPI document included, sends the token as a bearer token:

```
Authorization: Bearer <OPERATOR_API_TOKEN>
```

A missing or wrong token answers 401 with `WWW-Authenticate: Bearer`, before any
route runs, so it changes nothing. Every operator response is `Cache-Control: no-store`
and carries an `X-Request-ID`. Errors have the gym API's shape:
`{ "error": { "code", "message", "details"? }, "requestId" }`.

## Failed attempts

Each client address gets 10 failed attempts (a missing or wrong token) in a fixed
one-minute window. After the tenth, every request from that address answers 429,
with a `Retry-After` header, until the window ends, a correct token included. The
client address is the one every other limit uses: the connecting address, or behind
a trusted proxy the address it forwards (`TRUST_PROXY`, `TRUST_CLOUDFLARE`). The
failures are counted in the database, so every app process sharing it sees the
same count.

## The document

`GET /api/operator/openapi.json` (with the token) returns the operator API's own
OpenAPI 3.0 document. It lists exactly the operator routes this version serves, each
naming the `operatorToken` bearer security scheme, and the gym API's
`/api/openapi.json` lists none of them.

## Gym statuses

A gym is `active`, `suspended` or `deleting`. Only an `active` gym is served at its
hostnames and runs its jobs. A `suspended` gym keeps its data and its queued jobs,
which wait ([Suspend and resume](#suspend-and-resume)). A `deleting` gym is one whose deletion has started: it is unreachable,
its jobs wait, and a deletion that fails partway leaves it `deleting` until it is
retried.

The audit log has an `operator` actor, for changes made by whoever runs the install;
it names no user and no device.

## Create a gym

`POST /api/operator/gyms` creates a gym and sends its first owner a sign-in link. It
takes what `gym-app gyms create` takes, as JSON, and runs the same steps, so the two
give the same result:

```json
{
  "slug": "north-gym",
  "hostname": "north.example.com",
  "ownerEmail": "owner@example.com",
  "name": "North Gym",
  "timezone": "America/Vancouver",
  "currency": "CAD"
}
```

* `slug`: lower-case letters and digits, words joined by single hyphens; it names
  the gym for a retry (below).
* `hostname`: the gym's first hostname, served at `https://<hostname>`. It is stored
  in lower case without a port, as the app reads a request's `Host`. It must be a
  domain name with a dot: a new gym with an IP address, or a name such as
  `localhost`, answers 400 and creates nothing.
* `ownerEmail`: the first owner, who gets an emailed sign-in link to
  `https://<hostname>` through the install's SMTP.
* `timezone`: `UTC` or a region such as `America/Vancouver`; `currency`: a
  three-letter code such as `CAD`.

It answers 201 with `{ "data": { "gymId", "userId", "delivery": "email" } }`: the new
gym's ID, the owner's user ID and how the owner got their sign-in. The gym is
`active` and its audit log names the `operator` actor on each row the create
writes: `gym.created`, and `auth.user_created` (when the owner had no login yet)
and `auth.owner_provisioned` for its first owner. `gyms create` writes the same.

* **A retry is safe.** The gym is saved before the owner is set up and emailed. If
  that fails (the answer is an error), send the identical request again: it finds
  the gym by its slug, answers 201 with the same `gymId`, and sends the link,
  without making a second login or owner. If the owner was already made and only the
  email failed, the retry grants no role; it only sends the link.
* Once a create has finished (the owner was set up and the link sent), the
  identical request answers 409 `conflict` with `details.reason` `already_created`
  and the gym's ID in `details.gymId` (for a caller whose 201 answer was lost).
  So does the retry of a create whose email failed, when the owner it made no longer
  has a role in the gym, and every identical request after it, even once that person
  has a role again. Either way it makes nobody an owner and sends nothing, so a
  delayed or repeated request can't hand the gym back to an owner its staff removed.
  `gyms create` prints that the gym was already created and exits 1. A gym created
  by an earlier version has no record that its link was sent: its first identical
  request is handled like a retry after a failed email, and once that has sent the
  link, the ones after it answer 409.
* A hostname another gym holds answers 409 `conflict` with `details.reason`
  `hostname_taken` and creates nothing.
* A slug that exists with any other detail than its gym has now (name, hostname,
  owner, timezone, currency) answers 409 `conflict` with `details.reason`
  `details_mismatch`, and so does one whose gym isn't `active`. So once a gym is
  renamed, moves to another timezone or currency, or loses its first hostname, its
  original request answers 409. A gym suspended, or whose deletion starts, while its
  create is running answers the same if its owner isn't set up yet: nobody is made an
  owner and nothing is sent. After a resume, the identical request finishes the
  create.
* Details the command would refuse answer 400 `invalid_request`.
* A demo install (`DEMO_MODE=true`) refuses with 403 `forbidden`, as `gyms create`
  does: demo gyms come from the sandbox entry page.

The command line equivalent is
`gym-app gyms create <slug> <hostname> <owner-email> <name> <timezone> <currency>`,
which prints the same `gymId`, `userId` and `delivery` as JSON.

## Hostnames

A gym is served at each of its verified hostnames: the `default` one it was created
with, and any `custom` ones added here. A hostname added here doesn't resolve until
it is verified, which proves it reaches this install. Each action names the gym by ID
and the hostname as typed; the server lower-cases it, drops a trailing dot and a
port, and converts an international name to its ASCII form, as it does a request's
`Host`. A hostname that isn't valid answers 400, an unknown gym, or a hostname the
gym doesn't hold, 404, and a gym being deleted 409. Add and verify also answer 400
for an IP address, IPv4 or IPv6 however it is written, and for a name with no dot,
such as `localhost`; remove still takes one the gym holds from before, add answers
one the gym already holds unchanged, and verify one it already holds as verified. Each change writes the gym's
audit row with the `operator` actor (`gym.hostname_added`, `gym.hostname_verified`,
`gym.hostname_removed`).

| Action | Request | `gym-app` |
| :--- | :--- | :--- |
| Add | `POST /api/operator/gyms/{gymId}/hostnames` with `{ "hostname": "…" }` | `gym-app gyms hostnames add <gym-id> <hostname>` |
| Verify | `POST /api/operator/gyms/{gymId}/hostnames/{hostname}/verify` | `gym-app gyms hostnames verify <gym-id> <hostname>` |
| Remove | `DELETE /api/operator/gyms/{gymId}/hostnames/{hostname}` | `gym-app gyms hostnames remove <gym-id> <hostname>` |

Add and verify answer the hostname, `{ "data": { "hostname", "kind", "verifiedAt" } }`
(`verifiedAt` is null while it is unverified); remove answers
`{ "data": { "removed": true } }`. The `gym-app` commands print the same `data` as
JSON, or the refusal's message (with a failed verify's reason in brackets) and exit 1.

* **Add** stores the hostname unverified. Adding one the gym already holds answers it
  unchanged; one another gym holds is 409 and changes nothing.
* **Verify** proves the hostname reaches this install. Point the hostname's DNS at the
  install and give the proxy a certificate for it first (TLS is yours to set up). The
  server stores a new random token for the hostname, then requests
  `https://<hostname>/.well-known/plaingym-hostname`, where the install serves that
  token for that hostname while it is unverified (404 otherwise, never cached); every
  multi-gym install serves this path, so `gym-app gyms hostnames verify` works with
  or without `OPERATOR_API_TOKEN`. The
  request follows no redirect, waits at most 10 seconds, and reads at most 1 KB. Only
  a 200 whose body is exactly the token verifies the hostname, which then resolves to
  the gym at once. Anything else answers 409 with `details.reason` (`unreachable`,
  `timeout`, `redirect`, `status`, `too_large` or `mismatch`); the hostname stays
  unverified and its token is no longer served. Verify again once it's fixed. If
  another verify of the hostname, or its removal, overtakes a verify while it is
  checking, that verify answers 409 with no `details.reason`, saying the hostname
  changed while it was being checked: its result says nothing about the hostname.
  Verifying a verified hostname answers it unchanged without a request.
* **Remove** deletes a `custom` hostname, which stops resolving at once. The `default`
  hostname, and a gym's last verified hostname, are 409.

A hostname's reach is checked once, at verify: moving its DNS elsewhere later doesn't
unverify it. Remove a hostname the gym no longer uses.

## Suspend and resume

```
POST /api/operator/gyms/{gymId}/suspend
POST /api/operator/gyms/{gymId}/resume
gym-app gyms suspend <gym-id>
gym-app gyms resume <gym-id>
```

Suspend pauses an `active` gym without deleting anything; resume makes a
`suspended` gym `active` again. Each answers `{ "data": { "gymId", "status" } }`
(the command prints the same object). Each change bumps the gym's revision and
writes an audit row (`gym.suspended` or `gym.resumed`, by the `operator` actor);
nothing else about the gym changes. Asking for the status the gym already has
changes nothing and answers the same. A `deleting` gym answers 409, an unknown
gym ID 404. The command refuses a single-gym install.

Resume also answers 409 `conflict` (`details.reason`: `deletion_started`) and
changes nothing for a `suspended` gym whose deletion started at or after its last
suspend (by the times the gym's records of its latest start and latest suspend
hold, kept apart from the audit log), or that has such a start and was never
suspended here. Earlier releases
marked a gym `suspended` while deleting it, so a deletion that failed partway under
one of them, on an install that had since returned to it, can leave a `suspended`
gym with uploads missing. [Delete](#delete-a-gym) it to finish.

Resume answers 503 `unavailable` when it can't check whether such a deletion
started. The gym stays `suspended`; send the same call again. The app can answer
503 for up to a minute after a failed check, and while a long audit history is
still being read (`audit_catchup.request_went_on` in the log). If it keeps
answering 503, the app's log has the error (`audit_catchup.step_failed` or
`audit_catchup.marks_failed`). The command waits for the whole read; if the check
fails, it exits 1 and prints that log line and the message on its own stderr.

While a gym is suspended:

* A browser opening a page at one of its hostnames (a `GET` or `HEAD` that
  accepts `text/html`, outside `/api` and `/webhooks`, with no file extension) gets
  a notice naming the gym, with status 503 and `Cache-Control: no-store`.
* Every other request there answers 404, as for an unknown hostname: sign-in,
  the API, files, and the Stripe webhook. Stripe retries a webhook it couldn't
  deliver, and the gym's billing reconciles Stripe's changes after it resumes.
* Its queued and scheduled jobs wait. After resume they run as after any pause:
  a job that was put off runs within the hour.
* Its sessions, sign-in links and signed links are kept, not revoked, and work
  again after resume while they are still valid.

## Delete a gym

```
DELETE /api/operator/gyms/{gymId}
{ "slug": "<the gym's slug>" }
```

Deletes the gym, every row it owns and every upload under its storage prefix
(its folder in `UPLOADS_DIR`, or its prefix in the S3 bucket); no other gym's rows
or uploads change. The body repeats the gym's slug as confirmation. It answers
`200 { "data": { "deleted": true } }` once the gym is gone. An `active` or
`suspended` gym can be deleted.

It works in this order:

1. Mark the gym `deleting`, with a `gym.deletion_started` audit row whose actor is
   `operator` and the gym's record of its latest deletion start. From here the gym is unreachable at its hostnames and runs no new jobs.
2. Wait for the gym's running jobs to finish.
3. Remove its uploads.
4. Delete its rows.

If a step after the first fails (storage unreachable, say), the call answers an
error and the gym stays `deleting`, unreachable, with its rows and any uploads not
yet removed. Send the same call again: it takes a `deleting` gym on from step 2,
without a second audit row. The audit row is one of the gym's rows, so it goes
with them once the deletion finishes.

Deletions of one gym may overlap, for instance when a request is sent again while
the first is still waiting. A call that finds another deletion's mark takes the gym
on from step 2 beside it, without a second audit row, and a call whose gym is gone
by the time it finishes, or fails, answers 200. A call made after the gym is gone
answers 404.

| Answer | When |
| :--- | :--- |
| 400 `invalid_request` | The body has no slug, or it isn't a slug. |
| 404 `not_found` | No gym has that ID, including one already deleted. |
| 409 `conflict` | The slug isn't the gym's (`details.reason`: `slug_mismatch`; nothing changed), or the gym changed between the call reading it and marking it and no other deletion has marked it since (`revision_conflict`; nothing deleted), such as a suspend at the same moment. Send the same call again. |
| 503 `unavailable` | The gym's running jobs didn't finish in time (step 2). The gym stays `deleting`; send the same call again. |

From the command line:

```
gym-app gyms delete <gym-id> <slug>
```

does the same with the install's own database and uploads settings. It prints
`{"deleted":true}` and exits 0, or prints the error and exits 1 (2 for wrong
arguments); after a failure partway, the same command finishes the deletion. It
refuses a single-gym install.

## Replace a gym's QR check-in key

Each gym has its own random QR check-in key, stored encrypted with
`APP_ENCRYPTION_KEY`. Its members' check-in codes and its household PINs are
derived from it. There is no API action; from the command line:

```
gym-app gyms qr-key <gym-id> --confirm
```

gives that gym a new key, made and stored as gym creation does, also when its key
was removed from the database. In one transaction it:

* stores the new key, encrypted with the current `APP_ENCRYPTION_KEY`;
* gives every member's active check-in code a new value: the old QR code is
  refused from then on, and the member's portal shows the new one. A revoked code
  stays revoked;
* clears every household's PIN, since a PIN can't be checked against the new key
  without being set again. Staff set each household's PIN again;
* gives every member and household a new revision, so a code regenerate or PIN
  save already under way answers a conflict rather than use the old key;
* writes a `gym.qr_key.replaced` audit row with the `operator` actor and the two
  counts.

Only that gym changes. The app reads the key from the database on every check-in,
so running app processes use the new key at once, without a restart. The command
prints `{"gymId","checkinCodes","pinsCleared"}` (the number of codes changed and
PINs cleared) and exits 0, or prints the error and exits 1 (2 for wrong
arguments). It never prints the key. Without `--confirm` it changes nothing, says
what would change and exits 2. It refuses a single-gym install.
