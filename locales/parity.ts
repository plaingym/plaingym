// SPDX-License-Identifier: AGPL-3.0-only
import { languagePluralCategories, pluralCategories, type LocaleCatalog, type Messages, type PluralCategory } from '../packages/shared/src/i18n.js';

const placeholders = (text: string) => new Set([...text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((match) => match[1]!));
const categories: ReadonlySet<string> = new Set(pluralCategories);

/** `<base>_<category>` when `message` is a plural form of a message English has in plural forms (`_one` and `_other`). */
function pluralForm(english: Messages, message: string): { base: string; category: PluralCategory } | undefined {
  const separator = message.lastIndexOf('_');
  if (separator <= 0) return undefined;
  const base = message.slice(0, separator), category = message.slice(separator + 1);
  return categories.has(category) && Object.hasOwn(english, `${base}_one`) && Object.hasOwn(english, `${base}_other`)
    ? { base, category: category as PluralCategory } : undefined;
}

/**
 * What is wrong with a language pack against English, one line per problem: a file with no English file, a key English
 * doesn't have (a plural form counts when English has the message's `_one` and `_other` forms and the language uses the
 * category),
 * or placeholders English doesn't have (a plural form may leave one out, as "Um aluno" leaves out the count). A
 * maintained pack's files must also have every key of their English files, except a plural form for a category the
 * language doesn't use; a form for a category only the language uses (Portuguese `many`) may be left out, and `_other`
 * shows instead.
 */
export function packProblems(english: LocaleCatalog, pack: LocaleCatalog, language: string, maintained: boolean): string[] {
  const problems: string[] = [], used = new Set<string>(languagePluralCategories(language));
  for (const [namespace, messages] of Object.entries(pack)) {
    const source = Object.hasOwn(english, namespace) ? english[namespace]! : undefined;
    if (!source) {
      problems.push(`${language}/${namespace}.json: no English file`);
      continue;
    }
    for (const [message, text] of Object.entries(messages)) {
      const form = pluralForm(source, message);
      const original = Object.hasOwn(source, message) ? source[message] : form && used.has(form.category) ? source[`${form.base}_other`] : undefined;
      if (original === undefined) {
        problems.push(`${language}/${namespace}.json: ${message} isn't an English key${form ? ` or a ${language} plural form` : ''}`);
        continue;
      }
      const expected = placeholders(original), actual = placeholders(text);
      const extra = [...actual].filter((name) => !expected.has(name)), missing = [...expected].filter((name) => !actual.has(name));
      if (extra.length) problems.push(`${language}/${namespace}.json: ${message} has placeholders English doesn't: ${extra.join(', ')}`);
      if (missing.length && !form) problems.push(`${language}/${namespace}.json: ${message} is missing placeholders: ${missing.join(', ')}`);
    }
    if (!maintained) continue;
    for (const message of Object.keys(source)) {
      if (Object.hasOwn(messages, message)) continue;
      const form = pluralForm(source, message);
      if (form && !used.has(form.category)) continue;
      problems.push(`${language}/${namespace}.json: missing ${message}`);
    }
  }
  return problems;
}
