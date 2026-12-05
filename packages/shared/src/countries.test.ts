// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { countriesSource, countryTable } from '../../../scripts/countries.mjs';
import { countries } from './countries.js';

describe('country table', () => {
  it('holds a currency and the official languages of each country', () => {
    expect(countries.BR).toEqual({ currency: 'BRL', languages: ['pt'] });
    expect(countries.PT).toEqual({ currency: 'EUR', languages: ['pt'] });
    expect(countries.CA).toEqual({ currency: 'CAD', languages: ['en', 'fr'] });
    expect(countries.US).toEqual({ currency: 'USD', languages: ['en'] });
    expect(Object.keys(countries).length).toBeGreaterThan(200);
    const names = new Intl.DisplayNames('en', { type: 'region' });
    for (const [code, country] of Object.entries(countries)) {
      expect(code).toMatch(/^[A-Z]{2}$/);
      expect(country.currency).toMatch(/^[A-Z]{3}$/);
      expect(country.languages.length).toBeGreaterThan(0);
      for (const language of country.languages) expect(Intl.getCanonicalLocales(language)).toEqual([language]);
      // A name in the reader's language comes from Intl, so every code must be one it knows.
      expect(names.of(code), code).not.toBe(code);
    }
  });
  it('takes the current tender currency and the official languages by share, from CLDR\'s files', () => {
    const territoryInfo = { supplemental: { territoryInfo: {
      AA: { languagePopulation: { fr: { _populationPercent: '30', _officialStatus: 'official' }, en: { _populationPercent: '80', _officialStatus: 'official' },
        es: { _populationPercent: '90' }, sr_Latn: { _populationPercent: '1', _officialStatus: 'de_facto_official' } } },
      BB: { languagePopulation: { de: { _populationPercent: '5' }, it: { _populationPercent: '50', _officialStatus: 'official_regional' } } },
    } } };
    const currencyData = { supplemental: { currencyData: { region: {
      AA: [{ OLD: { _from: '1990-01-01', _to: '2000-01-01' } }, { TST: { _from: '2001-01-01', _tender: 'false' } }, { NEW: { _from: '2000-01-01' } }],
      BB: [{ BBB: { _from: '2000-01-01' } }],
      CC: [{ GON: { _from: '1950-01-01', _to: '1990-01-01' } }],
      DD: [{ DDD: { _from: '1999-01-01' } }],
      '001': [{ XXX: { _from: '2000-01-01' } }],
    } } } };
    const table = countryTable(territoryInfo, currencyData);
    expect(table).toEqual({ AA: { currency: 'NEW', languages: ['en', 'fr', 'sr-Latn'] }, BB: { currency: 'BBB', languages: ['it'] } });
    const source = countriesSource(table, 'NOTICE\n\nLine');
    expect(source.split('\n')[0]).toBe('// SPDX-License-Identifier: AGPL-3.0-only');
    expect(source).toContain('// NOTICE\n//\n// Line\n');
    expect(source).toContain("  AA: { currency: 'NEW', languages: ['en', 'fr', 'sr-Latn'] },");
    expect(() => countryTable({}, {})).toThrow('Not CLDR');
  });
});
