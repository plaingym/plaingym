<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Translations

Every piece of text the app shows is a message in a catalog here, in
`locales/<language>/<area>/<part>.json`, read through `t('<area>/<part>:<message>')`. English (`en`) is the source
every other language translates. `{name}` in a message is a placeholder the code fills in; dates, numbers and money
arrive already formatted. The one exception is a number passed as `count`, which the web app's and the server's
translators show formatted for the reader: 1,234 in `en`, 1.234 in `pt-BR`.

## The language list

[`languages.json`](languages.json) lists every shipped language pack: its BCP 47 tag (also its folder name), its name
in its own language, and whether it is `maintained`. The list, not the folders, decides what ships: the language
choices, the request's language, a country's default language, the generator and the tests all read it. `pnpm generate`
fails when a folder here isn't listed, or a listed language has no folder.

| Tag | Language | Maintained | Translation |
| :--- | :--- | :--- | :--- |
| `en` | English | yes | the source |
| `pt-BR` | Português (Brasil) | yes | machine translated, unreviewed ([glossary](pt-BR/GLOSSARY.md)) |

**Coverage.** A maintained pack translates the whole app: every English file, and every message in it. The
completeness test, [`packages/shared/src/locale-completeness.test.ts`](../packages/shared/src/locale-completeness.test.ts),
reads `languages.json` and fails when an English file has no complete counterpart in a maintained pack. It names no
language itself, so marking a pack maintained is what holds it to this. Unmaintained packs are not checked for
completeness.

**Spoken names.** Where a control shows words and has a longer spoken name (`aria-label`), the spoken one holds the
visible words together and in order, capitals aside, so voice control finds it.
[`apps/web/src/lib/spoken-names.test.ts`](../apps/web/src/lib/spoken-names.test.ts) reads the web app's source and
checks this in every maintained pack.

**Machine translation.** The Brazilian Portuguese was machine translated and hasn't been reviewed by a person. A
better word or a whole message is welcome as a pull request (below).

## How a message is chosen

* A person's language: theirs if they set one, else the gym's, else English. On a page, a language chosen with the
  switcher (`?lang=<tag>`, kept in the `lang` cookie) comes first while the gym allows it, until a signed-in person
  who has a language saved next loads the admin or the portal; the kiosk shows the gym's.
* A message the language's file doesn't have shows its English text, never the raw key. No language falls back to
  another: Portugal, Angola and Mozambique read `pt-BR` until a `pt-PT` pack exists, and the gym's country sets their
  date, number and money formats.
* A message with a count has a form per plural category: `items_one`, `items_other`, and any other category the
  language uses (`Intl.PluralRules`). The code passes `count` as a number, never as formatted text (which picks no
  form), and `{count}` shows it formatted. A message that shows the number under another name, such as `{number}`, gets
  that value already formatted beside `count`. Portuguese picks `_one` for 0 and 1. A form the language uses but the
  file leaves out (Portuguese `many`, for a million) shows its `_other` form.

## Fixing a translation

1. Find the message in `locales/<language>/<area>/<part>.json` (search for the text you see, or for the key in the
   English file next to it).
2. Change the text, keeping every `{placeholder}` exactly as the English has it, and the words in the language's
   `GLOSSARY.md`.
3. Open a pull request against `next` (see [`CONTRIBUTING.md`](../CONTRIBUTING.md)); the CLA applies as for code.

`pnpm test packages/shared/src/locale-parity.test.ts packages/shared/src/locale-completeness.test.ts` checks every
listed language against English, and every maintained one for completeness.

## Adding a language

1. Create `locales/<tag>/` (a BCP 47 tag such as `es-MX` or `fr`) with a `GLOSSARY.md` of the app's terms in that
   language (start from [`pt-BR/GLOSSARY.md`](pt-BR/GLOSSARY.md)).
2. Add `{ "tag": "<tag>", "name": "<its own name>", "maintained": false }` to `languages.json`. No code changes: the
   language choices and the country defaults pick it up.
3. Translate any files you like, at the same paths as their English ones; each file starts with
   `"$comment": "SPDX-License-Identifier: AGPL-3.0-only"`. A message you leave out shows in English.

The parity test holds each language to its English files: every key in a translated file exists in English (or is a
plural form the language uses), with the same placeholders (a plural form may leave the count out, as "Um aluno"
does), and no file exists without an English one. A new pack starts unmaintained and may lag. The maintainers mark
it maintained (`"maintained": true` in `languages.json`) once it is complete; from then on it must have every English
file and every message in it, so every change to an English message, and every new English file, changes the pack in
the same pull request. The demo's product page also needs a maintained pack's own screenshots, captured by hand with
Docker ([`e2e/ux-pass/PRODUCT.md`](../e2e/ux-pass/PRODUCT.md)).

## Country data

`packages/shared/src/countries.ts` holds each country's currency and official languages, generated from Unicode CLDR's
supplemental data by `node scripts/generate-countries.mjs` (the release and its file hashes are pinned in
`scripts/countries.mjs`); country names come from `Intl.DisplayNames` in the reader's language. A country's default
language is its first official language with a pack: that language in that country (`pt-BR` for Brazil), the bare
language, or a pack of the same base language; English otherwise.

The data is under the Unicode License v3, whose notice ships in `THIRD_PARTY_LICENSES`. A new CLDR release also updates
the table's entry in `scripts/compliance/assets.json` (its version, SHA-256 and notice file under
`scripts/compliance/notices/`); then `pnpm compliance --write` regenerates `THIRD_PARTY_LICENSES`.
