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

## After restoring the database

A multi-gym install's database is backed up and restored with your own tools, outside
the app. A database restored to an earlier moment has forgotten every payment made since,
while Stripe has not: started as it is, the app charges those members again within
minutes. Before you start it, turn billing, member emails and member texts off in every
gym. There is no API action; from the command line:

```
gym-app gyms restored <moment> --confirm
gym-app gyms restored --status
```

Keep this order:

1. **Stop every app process.** The command refuses while one is connected.
2. **Restore the database**, and note the moment it was restored to. For a dump, that is
   when the dump **started**.
3. **Run this release's migrate step** (`database.sh prepare`; [deploy/README.md](../deploy/README.md)).
4. **Run the command** in a one-off container of the app service, with the app still
   stopped: `docker compose run --rm app gym-app gyms restored 2026-12-21T09:30:00Z --confirm`.
   Go on only when it exits 0.
5. **Start the app.**

Give the moment as a date and time with its time zone (`Z`, or an offset such as
`-08:00`). **If you aren't sure of it, give an earlier one:** payments between the real
moment and a later one you gave are never looked for. If you gave a wrong moment, run the
command again with the right one; that counts as another restore and turns every gym off
again, also when you go back to a moment you gave before it.

**A moment you used for an earlier restore can't be used for a new one.** A backup taken
after that earlier run holds its records, so the command can't tell your new restore from a
repeat: it leaves the gyms as they are, billing included, and exits 3. Give a slightly
earlier moment, a second is enough.

In each gym, suspended and `deleting` ones included, one transaction turns the three
switches off, writes the `restore.completed` audit row and the gym's record of the
restore, and queues the same payment check the app's own restore makes. The checks run
once the app does. Each gym's staff then turn its switches back on in **Settings → Go
live**, and billing only once the gym's check is clear, as after any restore
([payment reconciliation](restore-reference.md#payment-reconciliation)). Sign-in emails
keep working meanwhile.

It prints one JSON line for each gym, `{"gymId","slug","result"}`:

| `result` | Meaning |
| :--- | :--- |
| `turned_off` | The switches are off and the check is queued. |
| `already_done` | An earlier run with the same moment covered the gym, at `coveredAt`, and this one changed nothing: whatever staff turned back on since stays on. `waiting` is true while its switches are off and the app hasn't taken up its check, not even to put it off while the gym is suspended, so nothing is missed. |
| `created_since` | The gym was created after an earlier run with the same moment first covered a gym, at `coveredAt`, and this one changed nothing. `waiting` is false: it has no check. |
| `deleted` | The gym was deleted while the command ran. |
| `failed` | Nothing changed in this gym; `reason` has the database's error code. The others go on. |

**After anything but 0, don't start the app** until you have done what its exit code asks:

* **0:** every gym is covered.
* **1:** a gym failed, an app process connected while it ran, or it refused. Fix the cause
  and run the same command again: it finishes the gyms that are left.
* **3:** no gym failed, but it left gyms as they are, `already_done` or `created_since`
  without `waiting`, and names each with its `coveredAt`. If you restored the database again
  since then, those gyms may charge members twice: run the command with another moment,
  slightly earlier. If you didn't, this was only a repeat and nothing is left to do.

Without `--confirm` it prints each gym's switches and what it would do, changes nothing
and exits 2, as it does for wrong arguments. It refuses a single-gym install (whose
[own restore](restoring.md) does all this), a moment in the future or without a time
zone, and a database whose tables or columns aren't this release's: run the migrate step
first, or, if a newer release migrated it, use that release.

`gyms restored --status` changes nothing and also works while the app runs. It prints a
JSON line for each gym with its `status`, its three switches, `restoredTo` (the moment of
its latest restore) and `check`:

| `check` | Meaning |
| :--- | :--- |
| `waiting` | The check hasn't finished: it is queued or running. A suspended gym's runs once it is resumed. |
| `clear` | Every payment since the moment is accounted for. |
| `needs_attention` | The check found payments to settle, couldn't read Stripe or the gym's key, or read another Stripe account mode than the one saved now. The gym's staff see it in Go live. Also a check that stopped without a result, with none left queued or running: the gym's staff choose **Check restored payments again** there. |
| `no_stripe_key` | The gym has no Stripe key and its records refer to no Stripe payment. |
| `not_covered` | Other gyms were covered for the latest restore and this one wasn't: run the command again with that moment, with the app stopped. |
| `not_restored` | No restore has reached this gym. |

It exits 3 when a gym is `needs_attention` or `not_covered`, else 4 when an `active` gym
is still `waiting`, else 0. A `deleting` gym never counts. It exits 1 when it can't tell.
It reports the restores the command recorded, so it doesn't show that a database was
restored again since: only the exit code of `gyms restored <moment> --confirm` says you can
start the app.

**What you repeat by hand.** The database has forgotten these too, and nothing in it says
so. Compare it with your own records of what happened since the moment:

* **Gyms created since** are gone from the database: create them again. Their uploads are
  still under the old gym ID.
* **Gyms deleted since** are back, without the uploads their deletion removed:
  [delete them](#delete-a-gym) again.
* **Gyms suspended or resumed since** have their old status: [suspend or
  resume](#suspend-and-resume) them again, suspending before you start the app.
* **Hostnames** added or removed since: [add or remove them](#hostnames) again.
* **QR check-in keys replaced since** are the old ones again, so old codes work and
  members' newer ones don't: [replace the key](#replace-a-gyms-qr-check-in-key) again
  before you start the app.
* **The encryption key, if you rotated it since:** the stored secrets are encrypted with
  the old one again. Between steps 3 and 4, [rotate them](../deploy/README.md#rotating-the-encryption-key)
  from the old key to the one the install uses now, `restore-connect` included.
* **Access taken away since** is back: a removed staff member's role, a revoked kiosk
  device, a replaced display link. Each gym's owner must take it away again.
* **Members erased since** are back with their personal data. Each gym's staff must erase
  them again.

Only a gym's own people can do the last two, so tell every gym the moment you restored to.
