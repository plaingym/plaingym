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
which wait. A `deleting` gym is one whose deletion has started: it is unreachable,
its jobs wait, and a deletion that fails partway leaves it `deleting` until it is
retried.

The audit log has an `operator` actor, for changes made by whoever runs the install;
it names no user and no device.

## Create a gym

This version doesn't serve this action yet: `gym-app gyms create` creates a gym.

## Hostnames

This version doesn't serve these actions yet.

## Suspend and resume

This version doesn't serve these actions yet.

## Delete a gym

This version doesn't serve this action yet.
