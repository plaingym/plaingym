// SPDX-License-Identifier: AGPL-3.0-only
// The member-facing surfaces (portal, kiosk, sign-in, attendance and bookings) are complete in Brazilian Portuguese.
// The parity test holds each translated catalog to its English keys; this holds that every catalog is translated.
import { describe, expect, it } from 'vitest';
import { locales } from '@plaingym/shared/locales';
import { personLocale, withLocale } from '../../core/language.js';
import { portalManifest } from './auth.pwa.js';

const catalogs = (language: string, area: string) => Object.keys(locales[language] ?? {}).filter(name => name.startsWith(area + '/')).sort();

describe('Brazilian Portuguese', () => {
  it.each(['portal', 'kiosk', 'auth', 'attendance', 'bookings'])('translates every %s catalog', area => {
    expect(catalogs('en', area)).not.toEqual([]);
    expect(catalogs('pt-BR', area)).toEqual(catalogs('en', area));
  });
  it('names the installed portal in the request’s language', () => {
    expect(portalManifest()).toMatchObject({ name: 'PlainGym member portal', lang: 'en' });
    expect(withLocale(personLocale('pt-BR', { language: 'en', region: null }), portalManifest))
      .toMatchObject({ name: 'PlainGym: portal do aluno', lang: 'pt-BR' });
  });
});
