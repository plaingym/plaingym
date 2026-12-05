// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { createTranslator, languagePluralCategories, pluralCategory, type LocaleCatalog } from './i18n.js';
import {
  formattingLocale, languageForCountry, languagePacks, listedLanguage, parseLanguagePacks, resolveLanguage, type LanguagePack,
} from './languages.js';
import { formatCount } from './format.js';
import { formatMinorUnits } from './money.js';
import { locales } from '../dist/locales.gen.js';

const english: LocaleCatalog = {
  'test/members': {
    title: 'Members', welcome: 'Welcome, {name}', englishOnly: 'Only in English',
    count_one: 'One member', count_other: '{count} members',
  },
};
const portuguese: LocaleCatalog = {
  'test/members': { title: 'Alunos', welcome: 'Bem-vindo, {name}', count_one: '{count} aluno', count_other: '{count} alunos' },
};
// A pack added only for these tests: the list decides what ships, so it needs no code.
const withSpanish: readonly LanguagePack[] = [...languagePacks, { tag: 'es-MX', name: 'Español (México)', maintained: false }];

describe('translator', () => {
  it('shows a message the pack lacks in English, and an unknown key as itself', () => {
    const t = createTranslator(portuguese, { language: 'pt-BR', fallback: english });
    expect(t('test/members:title')).toBe('Alunos');
    expect(t('test/members:welcome', { name: 'Ana' })).toBe('Bem-vindo, Ana');
    expect(t('test/members:englishOnly')).toBe('Only in English');
    expect(t('test/members:missing')).toBe('test/members:missing');
    expect(t('test/other:title')).toBe('test/other:title');
  });
  it('picks the plural form for the count in each language', () => {
    const en = createTranslator(english), pt = createTranslator(portuguese, { language: 'pt-BR', fallback: english });
    expect([0, 1, 2].map((count) => en('test/members:count', { count }))).toEqual(['0 members', 'One member', '2 members']);
    // Portuguese uses the singular for zero as well as one.
    expect([0, 1, 2].map((count) => pt('test/members:count', { count }))).toEqual(['0 aluno', '1 aluno', '2 alunos']);
    expect(pluralCategory('en', 0)).toBe('other');
    expect(pluralCategory('pt-BR', 0)).toBe('one');
    // A category the pack doesn't write (Portuguese `many`, for a million) shows its `_other` form.
    expect(pluralCategory('pt-BR', 1_000_000)).toBe('many');
    expect(pt('test/members:count', { count: 1_000_000 })).toBe('1000000 alunos');
    expect(languagePluralCategories('pt-BR')).toEqual(expect.arrayContaining(['one', 'other']));
  });
  it('shows a numeric count in the formatting locale, and picks its form from the number', () => {
    const en = createTranslator(english, { formattingLocale: 'en' });
    const pt = createTranslator(portuguese, { language: 'pt-BR', fallback: english, formattingLocale: 'pt-BR' });
    expect([1, 2, 1234].map((count) => en('test/members:count', { count }))).toEqual(['One member', '2 members', '1,234 members']);
    expect([1, 1234, 1_000_000].map((count) => pt('test/members:count', { count }))).toEqual(['1 aluno', '1.234 alunos', '1.000.000 alunos']);
    // The formats follow the formatting locale, whatever language the text is in.
    expect(createTranslator(english, { formattingLocale: 'en-DE' })('test/members:count', { count: 1234 })).toBe('1.234 members');
    expect(createTranslator({ 'test/members': {} }, { language: 'pt-BR', fallback: english, formattingLocale: 'pt-BR' })(
      'test/members:count', { count: 1234 })).toBe('1.234 members');
    // Without one the number shows as it is.
    expect(createTranslator(english)('test/members:count', { count: 1234 })).toBe('1234 members');
  });
  it('shows every other value, and a count given as text, as it is', () => {
    const t = createTranslator({ 'test/members': { title: '{count} of {total}: {name}' } }, { formattingLocale: 'pt-BR' });
    expect(t('test/members:title', { count: '1,234', total: 5678, name: 2027 })).toBe('1,234 of 5678: 2027');
    expect(t('test/members:title', { count: Number.NaN, total: '–', name: 'Ana' })).toBe('NaN of –: Ana');
    expect(t('test/members:title')).toBe('{count} of {total}: {name}');
  });
  it('falls back to the English plural forms, and to `_other` without a count', () => {
    const pt = createTranslator({ 'test/members': {} }, { language: 'pt-BR', fallback: english });
    expect(pt('test/members:count', { count: 1 })).toBe('One member');
    expect(pt('test/members:count', { count: 0 })).toBe('0 members');
    expect(createTranslator(english)('test/members:count')).toBe('{count} members');
    // A string count isn't a number to choose by.
    expect(createTranslator(english)('test/members:title', { count: '3' })).toBe('Members');
  });
  it('keeps every existing English message: the shell has no raw keys in Portuguese', () => {
    const en = locales.en!, pt = createTranslator(locales['pt-BR']!, { language: 'pt-BR', fallback: en });
    for (const message of Object.keys(en['shell/shell']!)) expect(pt(`shell/shell:${message}`)).not.toBe(`shell/shell:${message}`);
    expect(pt('shell/shell:passwordSubmit')).toBe('Entrar');
    // A namespace pt-BR has no file for yet shows English.
    for (const [namespace, messages] of Object.entries(en).filter(([name]) => !Object.hasOwn(locales['pt-BR']!, name)).slice(0, 5)) {
      for (const message of Object.keys(messages)) expect(pt(`${namespace}:${message}`)).toBe(en[namespace]![message]);
    }
  });
});

describe('languages', () => {
  it('lists English first and pt-BR as maintained', () => {
    expect(languagePacks.map((pack) => pack.tag)).toEqual(['en', 'pt-BR']);
    expect(languagePacks.every((pack) => pack.maintained)).toBe(true);
  });
  it('refuses a malformed list', () => {
    expect(() => parseLanguagePacks({})).toThrow('languages array');
    expect(() => parseLanguagePacks({ languages: [{ tag: 'pt-BR', name: 'Português', maintained: true }] })).toThrow('English comes first');
    expect(() => parseLanguagePacks({ languages: [{ tag: 'en', name: 'English', maintained: true }, { tag: 'pt-br', name: 'x', maintained: false }] }))
      .toThrow('canonical');
    expect(() => parseLanguagePacks({ languages: [{ tag: 'en', name: 'English', maintained: true }, { tag: 'en', name: 'x', maintained: false }] }))
      .toThrow('twice');
    expect(() => parseLanguagePacks({ languages: [{ tag: 'en', name: '', maintained: true }] })).toThrow('a name');
  });
  it('resolves the first listed choice, ignoring unknown and unshipped tags', () => {
    expect(listedLanguage('PT-br')).toBe('pt-BR');
    expect(listedLanguage('pt')).toBeUndefined();
    expect(resolveLanguage(['xx', null, 'pt-BR', 'en'])).toBe('pt-BR');
    expect(resolveLanguage([undefined, 'fr'])).toBe('en');
    expect(resolveLanguage(['es-MX'])).toBe('en');
    // A pack added to the list in a fixture resolves with no code change.
    expect(resolveLanguage(['es-mx'], withSpanish)).toBe('es-MX');
  });
  it('chooses a country\'s language from the list: its own pack, else one of the same base language, else English', () => {
    expect(languageForCountry('BR')).toBe('pt-BR');
    expect(languageForCountry('PT')).toBe('pt-BR');
    expect(languageForCountry('AO')).toBe('pt-BR');
    expect(languageForCountry('CA')).toBe('en');
    expect(languageForCountry('US')).toBe('en');
    expect(languageForCountry('DE')).toBe('en');
    expect(languageForCountry('ZZ')).toBe('en');
    expect(languageForCountry('MX')).toBe('en');
    expect(languageForCountry('MX', withSpanish)).toBe('es-MX');
    expect(languageForCountry('ES', withSpanish)).toBe('es-MX');
  });
  it('formats in the language with the gym\'s country, and as English did with no country', () => {
    expect(formattingLocale('en', null)).toBe('en');
    expect(formattingLocale('en', undefined)).toBe('en');
    expect(formattingLocale('pt-BR', 'BR')).toBe('pt-BR');
    expect(formattingLocale('pt-BR', 'PT')).toBe('pt-PT');
    expect(formattingLocale('pt-BR', null)).toBe('pt-BR');
    expect(formattingLocale('en', 'CA')).toBe('en-CA');
    expect(formattingLocale('en', 'DE')).toBe('en-DE');
  });
});

describe('formats by locale', () => {
  it('formats BRL in pt-BR, and USD with no region exactly as before', () => {
    expect(formatMinorUnits(123456, 'BRL', formattingLocale('pt-BR', 'BR')).replace(/\s/g, ' ')).toBe('R$ 1.234,56');
    expect(formatMinorUnits(123456, 'USD', formattingLocale('en', null))).toBe('$1,234.56');
    expect(formatMinorUnits(123456, 'USD')).toBe('$1,234.56');
    expect(formatMinorUnits(250000, 'JPY', 'en')).toBe('¥250,000');
  });
  it('formats counts in the locale, English by default', () => {
    expect(formatCount(1234)).toBe('1,234');
    expect(formatCount(1234, 'en')).toBe('1,234');
    expect(formatCount(1234, 'pt-BR')).toBe('1.234');
    expect(formatCount(1234567, 'en-CA')).toBe('1,234,567');
  });
});
