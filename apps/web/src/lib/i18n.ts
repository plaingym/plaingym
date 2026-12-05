// SPDX-License-Identifier: AGPL-3.0-only
// One translator for the whole app, `t`. The entry point (main.tsx) loads the page's language with `loadLanguage` before
// it imports the app, so `t()` calls at module scope already read it; a language change reloads the page. Only English
// is in the main bundle: each other language is its own chunk, loaded when a page shows it.
import { createTranslator, englishLanguage, formattingLocale, type LocaleCatalog, type Translator } from '@plaingym/shared';
import { catalog as english } from '@plaingym/shared/locales/en';
import { catalogLoaders } from '@plaingym/shared/locale-chunks';

export function createShellTranslator(catalog: LocaleCatalog = english, language = englishLanguage, formats: string = language) {
  return createTranslator({ ...catalog, 'shell/shell': { ...english['shell/shell'], ...catalog['shell/shell'] } },
    { formattingLocale: formats, ...(language === englishLanguage ? {} : { language, fallback: english }) });
}

let active: Translator = createShellTranslator(), shown = englishLanguage, locale = englishLanguage;
export const t: Translator = (key, values) => active(key, values);
/** The language the page shows: a listed pack's tag. */
export const pageLanguage = () => shown;
/** The locale dates, numbers and money on this page are formatted in: `en` for an English gym with no country. */
export const displayLocale = () => locale;

/**
 * Shows `language` (with the gym's `region` for formats) from now on: loads its chunk, then switches `t`, the display
 * locale and `<html lang>`. A language without a chunk, or whose chunk fails to load, leaves the page in English.
 */
export async function loadLanguage(language: string, region?: string | null): Promise<void> {
  let catalog: LocaleCatalog | undefined;
  if (language !== englishLanguage && Object.hasOwn(catalogLoaders, language)) {
    try { catalog = await catalogLoaders[language]!(); } catch { catalog = undefined; }
  }
  shown = catalog ? language : englishLanguage;
  locale = formattingLocale(shown, region);
  active = createShellTranslator(catalog ?? english, shown, locale);
  document.documentElement.lang = shown;
}
