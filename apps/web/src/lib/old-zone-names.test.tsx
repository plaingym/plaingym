// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
// Firefox and Safari refuse the old three-letter zone names a stored gym may carry, so every screen that hands a gym's
// zone to `Intl` names it first. Each test here runs with an `Intl` that refuses them too.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { localTime } from '../features/schedule/calendar.js';
import { createWaiversClient } from '../features/waivers/api.js';
import { MemberWaivers } from '../features/waivers/screens.js';
import { dateLabel, instantLabel, timeLabel } from './instant.js';

const Real = Intl.DateTimeFormat;
const oldNames = new Set(['ACT', 'AET', 'AGT', 'ART', 'AST', 'BET', 'BST', 'CAT', 'CNT', 'CST', 'CTT', 'EAT', 'ECT', 'IET', 'IST',
  'JST', 'MIT', 'NET', 'NST', 'PLT', 'PNT', 'PRT', 'PST', 'SST', 'VST']);

beforeEach(() => {
  vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(function (locales?: Intl.LocalesArgument, options?: Intl.DateTimeFormatOptions) {
    if (oldNames.has(options?.timeZone?.toUpperCase() ?? '')) throw new RangeError(`invalid time zone: ${options!.timeZone}`);
    return new Real(locales, options);
  } as typeof Intl.DateTimeFormat);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it('formats an instant, a date and a time in an old zone name', () => {
  expect(() => new Intl.DateTimeFormat('en', { timeZone: 'IST' })).toThrow(RangeError);
  const value = '2026-07-15T20:00:00Z';
  expect(instantLabel(value, 'IST', 'en')).toBe('Jul 16, 2026, 1:30 AM');
  expect(dateLabel(value, 'ist', 'en')).toBe('Jul 16, 2026');
  expect(timeLabel(value, 'PST', 'en')).toBe('1:00 PM');
});

it('reads the wall time of a class in an old zone name', () => {
  expect(localTime(new Date('2026-07-15T20:00:00Z'), 'IST')).toBe('01:30');
});

it('dates a signed waiver at a gym with an old zone name', async () => {
  const template = { id: '01900000-0000-7000-8000-000000000001', name: 'Participation', kind: 'waiver', version: 1, body: 'Text', retiredAt: null, createdAt: '2026-07-01T12:00:00Z' };
  const snapshot = { template: { id: template.id, name: template.name, version: 1, kind: 'waiver', body: 'Text' },
    member: { id: template.id, firstName: 'Asha', lastName: 'Rao', dateOfBirth: '1990-01-01' },
    signer: { kind: 'self', name: 'Asha Rao' }, signedAt: '2026-07-15T20:00:00Z', signatureImage: { key: 'gym/signature.png', hash: 'a'.repeat(64) } };
  const signature = { id: '01900000-0000-7000-8000-000000000002', memberId: template.id, templateId: template.id, snapshot: JSON.stringify(snapshot),
    snapshotHash: 'b'.repeat(64), signatureImageKey: 'gym/signature.png', signatureImageHash: 'a'.repeat(64), signedAt: '2026-07-15T20:00:00Z' };
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async url => {
    const rows = String(url).includes('templates') ? [template] : [signature];
    return Response.json({ data: rows, pagination: { limit: 20, offset: 0, total: rows.length } });
  });
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <MemberWaivers gymId="gym" memberId={template.id} manage={false} timezone="IST" locale="en" client={createWaiversClient(fetcher)} />
  </QueryClientProvider>);
  expect(await screen.findByText('Jul 16, 2026, 1:30 AM')).toBeDefined();
});
