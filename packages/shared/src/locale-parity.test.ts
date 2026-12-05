// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { checkLanguageFolders, loadLocale, translatorFor } from '../../../locales/loader.js';
import { packProblems } from '../../../locales/parity.js';
import { languagePacks, type LanguagePack } from './languages.js';
import type { LocaleCatalog } from './i18n.js';

const root = fileURLToPath(new URL('../../../locales/', import.meta.url));
function readPack(tag: string): LocaleCatalog {
  const files: Record<string, unknown> = {};
  for (const path of readdirSync(join(root, tag), { recursive: true, encoding: 'utf8' })) {
    if (path.endsWith('.json')) files[`${tag}/${path.replaceAll('\\', '/')}`] = JSON.parse(readFileSync(join(root, tag, path), 'utf8'));
  }
  return loadLocale(files, tag);
}

describe('language packs', () => {
  it('has a folder for every listed language and lists every folder', () => {
    const folders = readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    expect(() => checkLanguageFolders(languagePacks, folders)).not.toThrow();
  });
  it.each(languagePacks.filter((pack) => pack.tag !== 'en').map((pack) => [pack.tag, pack] as const))(
    'keeps %s in step with English', (_tag, pack) => {
      expect(packProblems(readPack('en'), readPack(pack.tag), pack.tag, pack.maintained)).toEqual([]);
    });
  it('refuses a language folder the list doesn\'t name, and a listed language with no folder', () => {
    const packs: LanguagePack[] = [{ tag: 'en', name: 'English', maintained: true }, { tag: 'pt-BR', name: 'Português', maintained: true }];
    expect(() => checkLanguageFolders(packs, ['en', 'pt-BR', 'fr'])).toThrow('missing from locales/languages.json: fr');
    expect(() => checkLanguageFolders(packs, ['en'])).toThrow('with no folder: pt-BR');
    expect(() => checkLanguageFolders(packs, ['en', 'pt-BR'])).not.toThrow();
  });
});

describe('pack parity', () => {
  const english: LocaleCatalog = {
    'area/part': { title: 'Members', welcome: 'Welcome, {name}', items_one: 'One item', items_other: '{count} items', shown_other: '{name} is shown' },
  };
  const complete = { title: 'Alunos', welcome: 'Bem-vindo, {name}', items_one: 'Um item', items_other: '{count} itens', shown_other: '{name} aparece' };
  it('passes a complete maintained pack, which may leave the count out of a singular and add its own plural forms', () => {
    expect(packProblems(english, { 'area/part': complete }, 'pt-BR', true)).toEqual([]);
    expect(packProblems(english, { 'area/part': { ...complete, items_many: '{count} de itens' } }, 'pt-BR', true)).toEqual([]);
  });
  it('fails a missing key in a maintained pack', () => {
    const missing: Record<string, string> = { ...complete };
    delete missing.welcome;
    expect(packProblems(english, { 'area/part': missing }, 'pt-BR', true)).toEqual(['pt-BR/area/part.json: missing welcome']);
  });
  it('fails a renamed placeholder, and a dropped one outside plural forms', () => {
    expect(packProblems(english, { 'area/part': { ...complete, welcome: 'Bem-vindo, {nome}' } }, 'pt-BR', true)).toEqual([
      'pt-BR/area/part.json: welcome has placeholders English doesn\'t: nome',
      'pt-BR/area/part.json: welcome is missing placeholders: name',
    ]);
    expect(packProblems(english, { 'area/part': { ...complete, shown_other: 'Aparece' } }, 'pt-BR', true))
      .toEqual(['pt-BR/area/part.json: shown_other is missing placeholders: name']);
  });
  it('fails an extra key, a plural category the language doesn\'t use, and a file English doesn\'t have', () => {
    expect(packProblems(english, { 'area/part': { ...complete, extra: 'Extra' } }, 'pt-BR', true))
      .toEqual(['pt-BR/area/part.json: extra isn\'t an English key']);
    expect(packProblems(english, { 'area/part': { ...complete, items_few: '{count} itens' } }, 'pt-BR', true))
      .toEqual(['pt-BR/area/part.json: items_few isn\'t an English key or a pt-BR plural form']);
    expect(packProblems(english, { 'area/other': {} }, 'pt-BR', false)).toEqual(['pt-BR/area/other.json: no English file']);
  });
  it('passes an unmaintained pack with missing keys, which show English', () => {
    const partial = { 'area/part': { title: 'Títulos' } };
    expect(packProblems(english, partial, 'es-MX', false)).toEqual([]);
    expect(packProblems(english, partial, 'es-MX', true)).toHaveLength(4);
    const t = translatorFor({ 'en/area/part.json': english['area/part'], 'es-MX/area/part.json': partial['area/part'] }, 'es-MX');
    expect(t('area/part:title')).toBe('Títulos');
    expect(t('area/part:welcome', { name: 'Ana' })).toBe('Welcome, Ana');
    expect(t('area/part:items', { count: 3 })).toBe('3 items');
  });
  it('accepts plural forms only in a language that uses the category', () => {
    // Japanese has no `one`: a maintained pack needs only `_other`.
    expect(packProblems(english, { 'area/part': { title: 'メンバー', welcome: 'ようこそ、{name}', items_other: '{count} 件', shown_other: '{name}' } }, 'ja', true))
      .toEqual([]);
  });
});
