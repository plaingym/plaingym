<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Shared primitives

The package root is browser-safe. It exports permissions, response envelopes, the
content-pack schema, translation helpers, the clock interface, and composition
registries.

## Transaction context

Node code imports the transaction marker from `@plaingym/shared/transaction`:

```ts
import { runInTransaction, assertNoTransaction } from '@plaingym/shared/transaction';

await runInTransaction(async () => {
  // Run the database transaction here.
});
assertNoTransaction('email.sendEmail');
```

`runInTransaction` propagates the marker across asynchronous calls and rejects
nesting. It marks an application transaction; it does not open a database
connection. `isInTransaction()` reports the current asynchronous context.
The subpath has a Node-only export condition and is not re-exported at the package
root.

## Permissions and responses

`staffPermissions` and `memberPermissions` are the capability maps.
`canAccessMember` checks both gym and household identity, then restricts a member
login to its own profile. A payer can act for the household without having a
member profile.

Success responses use `{ data }`. Errors use
`{ error: { code, message, details? }, requestId }`.
`AppError` represents a safe public error; `errorResponse` redacts other errors.

The shared contracts include install liveness, source metadata and redirect, and
the OpenAPI document, CSP reports, signed upload downloads and Stripe webhooks
(`installContracts`), public signature admission, and the demo HTML preview.
`EndpointContract` describes JSON responses; `RawEndpointContract` carries explicit
response media types, headers and status codes in `responses`. Both check methods
and permissions at compile time. Rank JSON configuration and CSV upload fields
carry OpenAPI metadata on their shared Zod schemas, retaining their runtime validation.

Household addresses, emergency contacts, rank sub-ranks and criterion entries have
stripping read schemas beside their strict write schemas. Server readers use those
schemas for stored JSON; request and response contracts stay strict. Provider-owned
criterion configuration keeps its provider's validation. See
[`docs/versioning.md`](../../docs/versioning.md) for the compatibility limits.

New CSV exports always save the complete current dataset catalog. Reads accept
unique, nonempty subsets of that catalog so runs from older releases remain
readable. A pending export streams the manifest saved when it was created, even
if an upgrade has added datasets.

`reportsContracts.attendance` declares the attendance report for `reports.read`
(owners, admins and coaches), and `reportsContracts.revenue` declares the
revenue report for `reports.revenue` (owners and admins). `reportRangeQuerySchema`
accepts inclusive month ranges up to 24 months; the service checks the current
gym-local month using its clock. Report buckets expose local start dates and
exclusive end dates alongside their instant boundaries, `partial` for a clipped
week and `inProgress` when the request clock falls inside the bucket. Counts stay
numeric; a null program ID and name means an unassigned visit. Each attendance
bucket also lists `tags` with the same counts; a null tag ID and name counts the
visits without a class tag.

## Registration

`discountContracts` exports the four discount catalog management endpoints,
all guarded by `plans.manage`. Their schemas are in `contracts/billing/catalog.ts`.
The `discounts`, `discount_plans` and `membership_discounts` selectors are included
in `exportDatasets` for gym exports.

The [server registry](../../apps/server/src/core/registry.ts) exports
`route(definition, handler)`, which requires a permission and retains the
OpenAPI request and response types. Its mount operation requires authorization
middleware. Module availability can be resolved separately for each request and
job.

Area `routes.ts` and `jobs.ts` files compose their part arrays. Email templates
export a `templates` array. The CLI composes command arrays. Web contributions
declare navigation, profile tabs, session panels, settings sections, portal pages,
and setup steps. Placeholder web entries are disabled; consumers must respect
`enabled`, module availability, and permissions. Navigation visibility does not
replace authorization.

The infrastructure interfaces and fakes are in
[auth](../../apps/server/src/infra/auth/index.ts),
[jobs](../../apps/server/src/infra/jobs/index.ts),
[email](../../apps/server/src/infra/email/index.ts),
[payments](../../apps/server/src/infra/payments/index.ts), and
[storage](../../apps/server/src/infra/storage/index.ts).
Reusable [contract suites](../../apps/server/src/core/registry-infra-contracts.ts)
exercise the adapter contracts.

The jobs fake runs due work explicitly with `runNext()`; scheduled occurrences
are explicitly triggered. It does not interpret cron expressions. The payments
fake supports response loss, uncertain lookups, expiring idempotency keys,
Checkout completion, refunds, disputes, and normalized payment-object retrieval.
Its webhook signature format is only for fake fixtures. Storage fakes retain
bytes in memory, while exposing streaming interfaces and multipart abort behavior.
Upload keys include the gym prefix, remain immutable after deletion, and are
removed only by an explicit sweep under the caller's backup lock.

## Generation and translations

Run `pnpm generate` to produce the TanStack route tree, typed OpenAPI fetch client,
and locale catalogs. Generated output stays in ignored locations. Generation
runs automatically before type checking, development, builds, and tests.

The generated client is available at `@plaingym/shared/api`. Catalogs are generated for each language
`locales/languages.json` lists (a language folder the list doesn't name, or a listed language with no folder, fails
generation): every language at `@plaingym/shared/locales` (the server's), English alone at
`@plaingym/shared/locales/en`, and a loader per other language at `@plaingym/shared/locale-chunks`, which the web app
imports so each language is its own chunk. Translation keys have the form `area/part:message`. `createTranslator`
substitutes named `{values}`, takes a `fallback` catalog (English) for messages the language lacks, and returns the key
only when both lack it; with a numeric `count` it picks the message's plural form (`<message>_one`,
`<message>_other`, ...) for the `language` option's plural rules, and with a `formattingLocale` option it shows that
number formatted in it (`formatCount`) where it fills `{count}`. Locale JSON files use `$comment` for their license
notice; it is excluded from messages.

`languages.ts` reads the list (`languagePacks`), resolves a choice of languages to a listed one (`resolveLanguage`),
picks a country's default (`languageForCountry`, from the CLDR country table in `countries.ts`) and gives the
formatting locale (`formattingLocale(language, region)`). The contracts' `languageSchema` accepts a listed tag,
`regionSchema` a country in the table. `formatCount(value, locale)` and `formatMinorUnits(amount, currency, locale)`
format in a locale, `en` by default. See `locales/README.md`.
