// SPDX-License-Identifier: AGPL-3.0-only
import { access, readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { logWarn } from '../../core/log.js';
import { AppError, contentPackSchema, englishLanguage, listedLanguage, type ContentPack } from '@plaingym/shared';

/** A pack's name and summary in `language`: its translation when it has one, else the English text (a summary defaults to the name). */
export function packText(pack: ContentPack, language: string): { readonly name: string; readonly summary: string } {
  const translated = Object.hasOwn(pack.translations ?? {}, language) ? pack.translations?.[language] : undefined;
  return translated ?? { name: pack.name, summary: pack.summary ?? pack.name };
}

/** Pack and tag pairs already warned about: the catalog is read on every request, so each pair logs once per process. */
const warnedLanguages = new Set<string>();

/**
 * A definition without the translations whose tag `locales/languages.json` doesn't list, each dropped with a warning
 * naming the pack and tag, so one pack naming a language that isn't shipped (yet, or any more) never fails the catalog.
 * The schema stays strict: a shipped pack naming one fails its test.
 */
function withoutUnlistedLanguages(definition: unknown, fileName: string): unknown {
  const translations = (definition as { translations?: unknown } | null)?.translations;
  if (typeof definition !== 'object' || definition === null || typeof translations !== 'object' || translations === null || Array.isArray(translations)) return definition;
  const kept: Record<string, unknown> = {};
  for (const [tag, text] of Object.entries(translations)) {
    if (tag !== englishLanguage && listedLanguage(tag) === tag) kept[tag] = text;
    else {
      const id = (definition as { id?: unknown }).id;
      const pack = typeof id === 'string' ? id : fileName;
      const key = JSON.stringify([pack, tag]);
      if (!warnedLanguages.has(key)) {
        warnedLanguages.add(key);
        logWarn('packs.language_unlisted', { pack, language: tag });
      }
    }
  }
  return { ...definition, translations: kept };
}

/** Read all definitions before returning any, so an invalid catalog fails closed. */
export async function loadContentPacks(directory?: string): Promise<readonly ContentPack[]> {
  directory ||= process.env.PACKS_DIR || undefined;
  if (directory === undefined) {
    const bundled = new URL('./packs/', import.meta.url);
    try { await access(bundled); directory = fileURLToPath(bundled); }
    catch (error) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error;
      directory = fileURLToPath(new URL('../../../../../packs/', import.meta.url));
    }
  }
  const entries = await readdir(directory, { withFileTypes: true });
  const packs: ContentPack[] = [];
  const ids = new Set<string>();
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const pack = contentPackSchema.parse(withoutUnlistedLanguages(JSON.parse(await readFile(resolve(directory, entry.name), 'utf8')), entry.name));
    if (ids.has(pack.id)) throw new AppError('conflict', 'Duplicate content pack ID');
    ids.add(pack.id);
    packs.push(pack);
  }
  return packs;
}
