// SPDX-License-Identifier: AGPL-3.0-only
// Every maintained language pack translates all of English. The parity test holds each file a pack does translate to
// its English file; this one also holds that no English file is left out. `locales/languages.json` decides which packs
// are maintained, so a pack added or marked there is covered without a change here.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadLocale } from '../../../locales/loader.js';
import { packProblems } from '../../../locales/parity.js';
import { englishLanguage, type LocaleCatalog } from './i18n.js';
import { languagePacks, type LanguagePack } from './languages.js';

const root = fileURLToPath(new URL('../../../locales/', import.meta.url));
function readPack(tag: string): LocaleCatalog {
  const files: Record<string, unknown> = {};
  for (const path of readdirSync(join(root, tag), { recursive: true, encoding: 'utf8' })) {
    if (path.endsWith('.json')) files[`${tag}/${path.replaceAll('\\', '/')}`] = JSON.parse(readFileSync(join(root, tag, path), 'utf8'));
  }
  return loadLocale(files, tag);
}

/**
 * What keeps the maintained packs among `packs` from being complete, one line per problem: an English file with no file
 * in the pack, or a pack file that is short of its English one. A pack that isn't maintained is never read.
 */
function incomplete(packs: readonly LanguagePack[], read: (tag: string) => LocaleCatalog): string[] {
  const english = read(englishLanguage);
  return packs.filter((pack) => pack.maintained && pack.tag !== englishLanguage).flatMap(({ tag }) => {
    const catalog = read(tag);
    return [
      ...Object.keys(english).filter((namespace) => !Object.hasOwn(catalog, namespace)).map((namespace) => `${tag}/${namespace}.json: missing file`),
      ...packProblems(english, catalog, tag, true),
    ];
  });
}

const source = languagePacks.find((pack) => pack.tag === englishLanguage)!;
const maintained = languagePacks.filter((pack) => pack.maintained && pack !== source);

describe('maintained language packs', () => {
  const english = readPack(englishLanguage);
  // A message with no plural suffix, so every language needs it.
  const [namespace, key] = Object.entries(english).flatMap(([name, messages]) =>
    Object.keys(messages).filter((message) => !message.includes('_')).map((message) => [name, message] as const))[0]!;

  it('translate every English file completely', () => {
    expect(incomplete(languagePacks, readPack)).toEqual([]);
  });

  it.each(maintained.map((pack) => [pack.tag, pack] as const))('fail %s with a message or a file removed', (tag, pack) => {
    const catalog = readPack(tag);
    const withPack = (changed: LocaleCatalog) => incomplete([source, pack], (wanted) => wanted === tag ? changed : english);
    const messages: Record<string, string> = { ...catalog[namespace] };
    delete messages[key];
    expect(withPack({ ...catalog, [namespace]: messages })).toEqual([`${tag}/${namespace}.json: missing ${key}`]);
    const files: Record<string, LocaleCatalog[string]> = { ...catalog };
    delete files[namespace];
    expect(withPack(files)).toEqual([`${tag}/${namespace}.json: missing file`]);
  });

  it('don\'t include an unmaintained pack, which may lack files and messages', () => {
    const started = { tag: 'es-MX', name: 'Español (México)', maintained: false };
    const partial: LocaleCatalog = { [namespace]: {} };
    const read = (tag: string) => tag === started.tag ? partial : english;
    expect(incomplete([source, started], read)).toEqual([]);
    // The same pack, once marked maintained, is held to every English file and message.
    const problems = incomplete([source, { ...started, maintained: true }], read);
    expect(problems).toContain(`${started.tag}/${namespace}.json: missing ${key}`);
    expect(problems.filter((problem) => problem.endsWith(': missing file'))).toHaveLength(Object.keys(english).length - 1);
  });
});
