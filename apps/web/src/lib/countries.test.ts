// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { countries } from '@plaingym/shared';
import { acceptedCurrency, countryDefaults, countryEntries, countryName, foldName, searchCountries } from './countries.js';
import { readSetupChoice } from './setup-choice.js';

const first = (query: string, language = 'en') => searchCountries(query, language)[0]?.code;

describe('country search', () => {
  it('finds Brazil by its English name, its own name and its code, in any case and without accents', () => {
    for (const query of ['Brazil', 'brazil', 'Brasil', 'brasil', 'BR', 'br', ' BRASÍL ']) expect(first(query)).toBe('BR');
    expect(searchCountries('Brasil', 'en')[0]!.label).toBe('Brazil (Brasil)');
  });
  it('names countries in the screen\'s language and still finds the English name', () => {
    expect(countryName('BR', 'pt-BR')).toBe('Brasil');
    expect(searchCountries('Brasil', 'pt-BR')[0]!.label).toBe('Brasil');
    expect(first('Germany', 'pt-BR')).toBe('DE');
    expect(first('Alemanha', 'pt-BR')).toBe('DE');
    expect(first('Deutschland')).toBe('DE');
  });
  it('puts the code first, then names that start with the query, then the rest', () => {
    const codes = searchCountries('ca', 'en', 50).map((entry) => entry.code);
    expect(codes[0]).toBe('CA');
    expect(codes.indexOf('KH')).toBeLessThan(codes.indexOf('CF')); // Cambodia starts with "ca"; Central African Republic only contains it
    expect(searchCountries('', 'en')).toEqual([]);
    expect(searchCountries('zzzz', 'en')).toEqual([]);
    expect(searchCountries('a', 'en')).toHaveLength(8);
  });
  it('lists every country in the table once', () => {
    const codes = countryEntries('en').map((entry) => entry.code);
    expect(new Set(codes).size).toBe(Object.keys(countries).length);
    expect(foldName('Côte d’Ivoire')).toBe('cote d’ivoire');
  });
});

describe('country defaults', () => {
  it('fills Brazil with Brazilian Portuguese and reais, Canada with English and Canadian dollars', () => {
    expect(countryDefaults('BR')).toEqual({ language: 'pt-BR', currency: 'BRL', proposedUsd: false });
    expect(countryDefaults('CA')).toEqual({ language: 'en', currency: 'CAD', proposedUsd: false });
    // Portugal has no pack of its own, so it gets the Portuguese one there is.
    expect(countryDefaults('PT')).toEqual({ language: 'pt-BR', currency: 'EUR', proposedUsd: false });
    // A country whose own language has no pack gets English.
    expect(countryDefaults('JP')).toEqual({ language: 'en', currency: 'JPY', proposedUsd: false });
  });
  it('proposes US dollars for a currency the app can\'t use', () => {
    expect(acceptedCurrency('BRL')).toBe(true);
    expect(acceptedCurrency('XXQ')).toBe(false);
    expect(acceptedCurrency('usd')).toBe(false);
  });
});

describe('the setup wizard\'s kept choice', () => {
  const stored = (value: unknown) => ({ getItem: () => JSON.stringify(value) });
  it('reads a listed country, language and currency, or just a listed language, and nothing else', () => {
    expect(readSetupChoice(stored({ region: 'BR', language: 'pt-br', currency: 'BRL' }))).toEqual({ region: 'BR', language: 'pt-BR', currency: 'BRL' });
    expect(readSetupChoice(stored({ language: 'pt-br' }))).toEqual({ language: 'pt-BR' });
    for (const value of [null, {}, { region: 'XX', language: 'en', currency: 'USD' }, { region: 'BR', language: 'fr', currency: 'EUR' },
      { region: 'BR', language: 'en', currency: 'real' }, { region: 'BR', language: 'en' }, { language: 'en', currency: 'USD' }, 'BR'])
      expect(readSetupChoice(stored(value))).toBeNull();
    expect(readSetupChoice({ getItem: () => '{not json' })).toBeNull();
    expect(readSetupChoice(undefined)).toBeNull();
  });
});
