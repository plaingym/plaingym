// SPDX-License-Identifier: AGPL-3.0-only
import list from '../../../locales/languages.json' with { type: 'json' };
import { countries, type Country } from './countries.js';
import { englishLanguage } from './i18n.js';

/** A shipped language pack, as `locales/languages.json` lists it. */
export interface LanguagePack {
  /** The pack's BCP 47 tag and its folder under `locales/`. */
  readonly tag: string;
  /** The language's name in its own language, as a language choice shows it. */
  readonly name: string;
  /** Whether the pack keeps up with every English change; one that isn't may lag and shows English where it does. */
  readonly maintained: boolean;
}

/** Checks a language list: English first, each tag a canonical BCP 47 tag listed once, each with a name. */
export function parseLanguagePacks(value: unknown): readonly LanguagePack[] {
  const entries = (value as { languages?: unknown } | null)?.languages;
  if (!Array.isArray(entries) || entries.length === 0) throw new Error('The language list needs a languages array');
  const packs = entries.map((entry: unknown): LanguagePack => {
    const { tag, name, maintained } = (entry ?? {}) as Record<string, unknown>;
    if (typeof tag !== 'string' || typeof name !== 'string' || !name.trim() || typeof maintained !== 'boolean')
      throw new Error('Each language needs a tag, a name and maintained');
    let canonical: string | undefined;
    try { canonical = Intl.getCanonicalLocales(tag)[0]; } catch { canonical = undefined; }
    if (canonical !== tag) throw new Error(`Not a canonical language tag: ${tag}`);
    return Object.freeze({ tag, name, maintained });
  });
  if (packs[0]!.tag !== englishLanguage) throw new Error('English comes first in the language list');
  if (new Set(packs.map((pack) => pack.tag.toLowerCase())).size !== packs.length) throw new Error('A language is listed twice');
  return Object.freeze(packs);
}

/** Every shipped language pack, English first. */
export const languagePacks: readonly LanguagePack[] = parseLanguagePacks(list);

/** The listed pack `tag` names (matched without regard to case), or undefined for an unknown or unshipped tag. */
export function listedLanguage(tag: string | null | undefined, packs: readonly LanguagePack[] = languagePacks): string | undefined {
  if (!tag) return undefined;
  const wanted = tag.toLowerCase();
  return packs.find((pack) => pack.tag.toLowerCase() === wanted)?.tag;
}

/**
 * The first of `choices` that names a listed pack, else English. Callers pass the choices in order: a person's own
 * language before the gym's, and for a request the switcher's choice before both.
 */
export function resolveLanguage(choices: readonly (string | null | undefined)[], packs: readonly LanguagePack[] = languagePacks): string {
  for (const choice of choices) {
    const listed = listedLanguage(choice, packs);
    if (listed) return listed;
  }
  return englishLanguage;
}

const baseLanguage = (tag: string) => new Intl.Locale(tag).language;

/**
 * The pack a gym in `region` starts with: for each of the country's official languages in turn, the pack for that
 * language in that country (`pt-BR` in Brazil), else the pack for the bare language, else a pack of the same base
 * language (Portugal gets `pt-BR` while no `pt-PT` pack exists); English when none has a pack.
 */
export function languageForCountry(region: string, packs: readonly LanguagePack[] = languagePacks,
  table: Readonly<Record<string, Country>> = countries): string {
  const country = Object.hasOwn(table, region) ? table[region] : undefined;
  for (const language of country?.languages ?? []) {
    const found = listedLanguage(`${language}-${region}`, packs) ?? listedLanguage(language, packs)
      ?? packs.find((pack) => baseLanguage(pack.tag) === language)?.tag;
    if (found) return found;
  }
  return englishLanguage;
}

/**
 * The locale dates, numbers and money are formatted in: the language with the gym's country (`pt-BR`, `pt-PT`, `en-CA`),
 * or the language's own tag when the gym has no country, so an English gym with none formats as `en` did before.
 */
export function formattingLocale(language: string, region: string | null | undefined): string {
  if (!region) return language;
  try {
    return new Intl.Locale(language, { region }).toString();
  } catch {
    return language;
  }
}
