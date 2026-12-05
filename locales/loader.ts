// SPDX-License-Identifier: AGPL-3.0-only
import { createTranslator, englishLanguage, type LocaleCatalog, type Messages } from '../packages/shared/src/i18n.js';
import type { LanguagePack } from '../packages/shared/src/languages.js';

export function loadLocale(files: Readonly<Record<string, unknown>>, locale = 'en'): LocaleCatalog {
  const catalog: Record<string, Messages> = Object.create(null) as Record<string, Messages>;
  for (const [path, contents] of Object.entries(files)) {
    const normalized = path
      .replaceAll('\\', '/')
      .replace(/^.*?locales\//, '')
      .replace(/^\.\//, '');
    if (!normalized.startsWith(locale + '/') || !normalized.endsWith('.json')) continue;
    if (typeof contents !== 'object' || contents === null || Array.isArray(contents))
      throw new Error(`Invalid locale: ${path}`);
    const messages: Record<string, string> = Object.create(null) as Record<string, string>;
    for (const [key, value] of Object.entries(contents)) {
      if (key === '$comment') continue;
      if (typeof value !== 'string') throw new Error(`Invalid translation: ${path}:${key}`);
      messages[key] = value;
    }
    const namespace = normalized.slice(locale.length + 1, -5);
    if (Object.hasOwn(catalog, namespace)) throw new Error(`Duplicate namespace: ${namespace}`);
    catalog[namespace] = messages;
  }
  return catalog;
}
/** A translator for `locale` whose missing messages show their English text. */
export function translatorFor(files: Readonly<Record<string, unknown>>, locale = 'en') {
  return createTranslator(loadLocale(files, locale), {
    language: locale, ...(locale === englishLanguage ? {} : { fallback: loadLocale(files, englishLanguage) }),
  });
}
/**
 * Refuses a language folder under `locales/` that the list doesn't name, and a listed pack with no folder: the list,
 * not the folders, decides which languages ship.
 */
export function checkLanguageFolders(packs: readonly LanguagePack[], folders: readonly string[]): void {
  const listed = new Set(packs.map((pack) => pack.tag)), present = new Set(folders);
  const unlisted = folders.filter((folder) => !listed.has(folder)), missing = [...listed].filter((tag) => !present.has(tag));
  if (unlisted.length) throw new Error(`Language folders missing from locales/languages.json: ${unlisted.join(', ')}`);
  if (missing.length) throw new Error(`Languages listed in locales/languages.json with no folder: ${missing.join(', ')}`);
}
