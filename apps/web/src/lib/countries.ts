// SPDX-License-Identifier: AGPL-3.0-only
// Country names and search for the country choice (the setup wizard's country screen and Settings → Language and region).
// Names come from `Intl.DisplayNames`: in the screen's language, in English, and in the country's own first official
// language, so "Brazil", "Brasil" and "BR" all find Brazil.
import { countries, languageForCountry } from '@plaingym/shared';

export interface CountryEntry {
  /** ISO 3166 alpha-2 code. */
  readonly code: string;
  /** The name in the screen's language. */
  readonly name: string;
  /** What the choice shows: the name, with the country's own name beside it when that differs ("Brazil (Brasil)"). */
  readonly label: string;
  /** Every name the search matches, folded to lowercase without accents. */
  readonly keys: readonly string[];
}

/** Lowercase without accents or surrounding spaces, so "brasil", "Brasil" and "BRÁSIL" match alike. */
export const foldName = (value: string) => value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim();

function regionName(code: string, locale: string): string {
  try {
    return new Intl.DisplayNames([locale], { type: 'region', fallback: 'code' }).of(code) ?? code;
  } catch {
    return code;
  }
}

const entriesByLanguage = new Map<string, readonly CountryEntry[]>();
/** Every country in the table, named in `language`, sorted by that name. */
export function countryEntries(language: string): readonly CountryEntry[] {
  const known = entriesByLanguage.get(language);
  if (known) return known;
  const entries = Object.keys(countries).map((code): CountryEntry => {
    const name = regionName(code, language), english = regionName(code, 'en');
    const ownLanguage = countries[code]!.languages[0];
    const own = ownLanguage ? regionName(code, `${ownLanguage}-${code}`) : name;
    const label = foldName(own) === foldName(name) || own === code ? name : `${name} (${own})`;
    return { code, name, label, keys: [...new Set([name, english, own].map(foldName))] };
  }).sort((a, b) => a.name.localeCompare(b.name, language));
  entriesByLanguage.set(language, entries);
  return entries;
}

/** The country's name in `language`. */
export function countryName(code: string, language: string): string {
  return countryEntries(language).find((entry) => entry.code === code)?.name ?? code;
}

/**
 * The countries whose code is `query`, or one of whose names starts with or contains it, best first: the code, then
 * names that start with it, then the rest, each by name. Empty for an empty query.
 */
export function searchCountries(query: string, language: string, limit = 8): CountryEntry[] {
  const wanted = foldName(query);
  if (!wanted) return [];
  const scored = countryEntries(language).flatMap((entry) => {
    const score = entry.code.toLowerCase() === wanted ? 0 : entry.keys.some((key) => key.startsWith(wanted)) ? 1
      : entry.keys.some((key) => key.includes(wanted)) ? 2 : -1;
    return score < 0 ? [] : [{ entry, score }];
  });
  // `sort` is stable, so entries of one score keep their order by name.
  return scored.sort((a, b) => a.score - b.score).slice(0, limit).map(({ entry }) => entry);
}

let knownCurrencies: ReadonlySet<string> | undefined;
/** Whether this browser can show amounts in `currency`, so the app can use it. */
export function acceptedCurrency(currency: string): boolean {
  if (!/^[A-Z]{3}$/.test(currency)) return false;
  try {
    knownCurrencies ??= new Set(Intl.supportedValuesOf('currency'));
  } catch {
    return true;
  }
  return knownCurrencies.has(currency);
}

/**
 * What choosing `region` fills in: its language (the country's own when a pack exists, else English) and its currency,
 * or US dollars when the app can't use the country's (`proposedUsd`, so the screen can say so).
 */
export function countryDefaults(region: string): { language: string; currency: string; proposedUsd: boolean } {
  const currency = Object.hasOwn(countries, region) ? countries[region]!.currency : 'USD';
  const accepted = acceptedCurrency(currency);
  return { language: languageForCountry(region), currency: accepted ? currency : 'USD', proposedUsd: !accepted };
}
