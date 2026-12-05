// SPDX-License-Identifier: AGPL-3.0-only
import { formatCount } from './format.js';

export type Messages = Readonly<Record<string, string>>;
export type LocaleCatalog = Readonly<Record<string, Messages>>;
export type TranslationValues = Readonly<Record<string, string | number>>;
export type Translator = (key: string, values?: TranslationValues) => string;

/** English: the language every catalog falls back to. */
export const englishLanguage = 'en';

/** The plural categories a message can have, as `<message>_<category>` keys (CLDR's set). */
export const pluralCategories = ['zero', 'one', 'two', 'few', 'many', 'other'] as const;
export type PluralCategory = (typeof pluralCategories)[number];

const pluralRules = new Map<string, Intl.PluralRules>();
function rules(language: string): Intl.PluralRules {
  let found = pluralRules.get(language);
  if (!found) pluralRules.set(language, found = new Intl.PluralRules(language));
  return found;
}
/** The plural categories `language` uses, such as `one` and `other` for English. */
export function languagePluralCategories(language: string): readonly PluralCategory[] {
  return rules(language).resolvedOptions().pluralCategories as PluralCategory[];
}
/** The plural category `language` picks for `count`. */
export function pluralCategory(language: string, count: number): PluralCategory {
  return rules(language).select(count) as PluralCategory;
}

export interface TranslatorOptions {
  /** The catalog's language, which picks plural forms. English when left out. */
  readonly language?: string;
  /** The English catalog: a message this catalog doesn't have shows its English text. */
  readonly fallback?: LocaleCatalog;
  /**
   * The reader's formatting locale (`formattingLocale` in languages.ts), which a numeric `count` is shown in:
   * 1,234 in `en`, 1.234 in `pt-BR`. Left out, it shows as the bare number.
   */
  readonly formattingLocale?: string;
}

function lookup(catalog: LocaleCatalog, namespace: string, message: string): string | undefined {
  const messages = Object.hasOwn(catalog, namespace) ? catalog[namespace] : undefined;
  return messages && Object.hasOwn(messages, message) ? messages[message] : undefined;
}
/**
 * The template for `message`: with a numeric `count`, its `<message>_<category>` form for that count (then `_other`),
 * else the plain message (then `_other`).
 */
function template(catalog: LocaleCatalog, language: string, namespace: string, message: string, count: unknown): string | undefined {
  if (typeof count === 'number' && Number.isFinite(count)) {
    return lookup(catalog, namespace, `${message}_${pluralCategory(language, count)}`)
      ?? lookup(catalog, namespace, `${message}_other`) ?? lookup(catalog, namespace, message);
  }
  return lookup(catalog, namespace, message) ?? lookup(catalog, namespace, `${message}_other`);
}

/**
 * A key is "<area>/<part>:<message>". A message with a count has a form per plural category (`<message>_one`,
 * `<message>_other`, and any other category the language uses); a numeric `count` value picks the form and, with a
 * `formattingLocale`, fills `{count}` formatted in it. Every other value shows as given. A message the catalog lacks
 * shows its English text from `fallback`; a key missing from both stays visible as the key.
 */
export function createTranslator(catalog: LocaleCatalog, options: TranslatorOptions = {}): Translator {
  const language = options.language ?? englishLanguage, { fallback, formattingLocale } = options;
  const shown = (name: string, value: string | number) =>
    name === 'count' && formattingLocale !== undefined && typeof value === 'number' && Number.isFinite(value)
      ? formatCount(value, formattingLocale) : String(value);
  return (key, values = {}) => {
    const separator = key.indexOf(':');
    const namespace = key.slice(0, separator), message = key.slice(separator + 1);
    const count = Object.hasOwn(values, 'count') ? values.count : undefined;
    const text = separator > 0
      ? template(catalog, language, namespace, message, count)
        ?? (fallback ? template(fallback, englishLanguage, namespace, message, count) : undefined)
      : undefined;
    return (text ?? key).replace(/\{([a-zA-Z0-9_]+)\}/g, (placeholder: string, name: string) =>
      Object.hasOwn(values, name) ? shown(name, values[name]!) : placeholder,
    );
  };
}
