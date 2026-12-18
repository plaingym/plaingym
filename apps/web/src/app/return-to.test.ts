// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import {
  clearStoredReturnTo,
  destinationOptions,
  isAreaStart,
  loginRedirect,
  noteSignedInPage,
  pageLeftBy,
  readSavedReturnTo,
  readStoredReturnTo,
  rememberReturnTo,
  resolveDestination,
  safeReturnTo,
  storedAreaReturnTo,
} from './return-to.js';
import type { ShellSession } from './services.js';

const staff: ShellSession = { userId: 'u-staff', displayName: 'Staff', roles: ['coach'], member: false };
const member: ShellSession = { userId: 'u-member', displayName: 'Member', roles: [], member: true };
const unlinked: ShellSession = { userId: 'u-none', displayName: 'None', roles: [], member: false };

afterEach(() => {
  sessionStorage.clear();
  localStorage.clear();
});

describe('safeReturnTo', () => {
  it.each([
    ['/admin', '/admin'],
    ['/admin/', '/admin/'],
    ['/admin/account?type=019a0af0-9c00-7000-8000-000000000010', '/admin/account?type=019a0af0-9c00-7000-8000-000000000010'],
    ['/admin/members/123#credentials', '/admin/members/123#credentials'],
    ['/portal', '/portal'],
    ['/portal/credentials?member=m1&type=t1', '/portal/credentials?member=m1&type=t1'],
    ['/portal/schedule#week', '/portal/schedule#week'],
  ])('keeps a same-origin path under /admin or /portal: %s', (input, expected) => {
    expect(safeReturnTo(input)).toBe(expected);
  });

  it.each<unknown>([
    undefined,
    null,
    123,
    {},
    '',
    ' ',
    'https://evil.example/admin',
    'http://evil.example/portal/credentials?type=1',
    '//evil.example/admin',
    '///evil.example/portal',
    '/\\evil.example/admin',
    '/admin\\evil',
    '/admin/account?type=1\\2',
    'javascript:alert(1)',
    '/',
    '/login',
    '/kiosk',
    '/setup',
    '/api/auth/sign-out',
    '/administrator',
    '/portals',
    '/admin-other',
    '/portal2',
    '/admin/../login',
    '/admin/%2e%2e/login',
    '/portal/..',
    '/portal/../../evil',
    ' /admin/account',
    '/admin/account\r\n',
    '/portal/credentials\t',
    '/portal/credentials\u0000',
  ])('rejects outside, non-area or malformed return-to: %p', (input) => {
    expect(safeReturnTo(input)).toBeNull();
  });
});

describe('resolveDestination', () => {
  it('keeps a validated return-to matching the session area and falls back otherwise', () => {
    expect(resolveDestination(staff, '/admin/account?type=1')).toBe('/admin/account?type=1');
    expect(resolveDestination(member, '/portal/credentials?member=m&type=1')).toBe('/portal/credentials?member=m&type=1');
    expect(resolveDestination(staff, '/portal/credentials?member=m&type=1')).toBe('/admin');
    expect(resolveDestination(member, '/admin/account?type=1')).toBe('/portal');
    expect(resolveDestination(staff, 'https://evil.example/admin')).toBe('/admin');
    expect(resolveDestination(member, '//evil.example/portal')).toBe('/portal');
    expect(resolveDestination(unlinked, '/admin/account?type=1')).toBeNull();
  });
});

describe('loginRedirect and destinationOptions', () => {
  it('omits returnTo for bare start pages and carries deep links with query and hash', () => {
    expect(loginRedirect('/admin')).toEqual({ to: '/login', replace: true });
    expect(loginRedirect('/admin/')).toEqual({ to: '/login', replace: true });
    expect(loginRedirect('/portal')).toEqual({ to: '/login', replace: true });
    expect(loginRedirect('/portal/credentials?member=m1&type=t1')).toEqual({
      to: '/login', search: { returnTo: '/portal/credentials?member=m1&type=t1' }, replace: true,
    });
    expect(loginRedirect('/admin/account?type=t1#creds')).toEqual({
      to: '/login', search: { returnTo: '/admin/account?type=t1#creds' }, replace: true,
    });
  });

  it('splits pathname and full href for router navigation', () => {
    expect(destinationOptions('/portal/credentials?member=m1&type=t1')).toEqual({
      to: '/portal/credentials', href: '/portal/credentials?member=m1&type=t1', replace: true,
    });
    expect(isAreaStart('/admin', '/admin')).toBe(true);
    expect(isAreaStart('/admin?x=1', '/admin')).toBe(false);
    expect(isAreaStart('/admin/account', '/admin')).toBe(false);
  });
});

describe('stored return-to across external callbacks', () => {
  const now = 1_700_000_000_000;

  it('keeps tab-scoped return-to in sessionStorage only and enforces gym, area and expiry', () => {
    rememberReturnTo('gym-a', '/admin/account?type=t1', 'tab', now);
    expect(readStoredReturnTo('gym-a', now + 1000)).toBe('/admin/account?type=t1');
    expect(readStoredReturnTo('gym-b', now + 1000)).toBeNull();
    expect(readStoredReturnTo('gym-a', now + 15 * 60_000)).toBeNull();
    expect(storedAreaReturnTo('gym-a', staff, '/admin', now + 1000)).toBe('/admin/account?type=t1');
    expect(storedAreaReturnTo('gym-a', member, '/admin', now + 1000)).toBeNull();
    sessionStorage.clear();
    expect(readStoredReturnTo('gym-a', now + 1000)).toBeNull();
  });

  it('keeps an email link\'s return-to in localStorage for its address only, with no copy in the requesting tab', () => {
    rememberReturnTo('gym-a', '/portal/credentials?member=m1&type=t1', { email: ' Mia@Example.test ' }, now);
    expect(sessionStorage.length).toBe(0);
    const mia: ShellSession = { ...member, email: 'mia@example.test' };
    expect(storedAreaReturnTo('gym-a', mia, '/admin', now + 1000)).toBe('/portal/credentials?member=m1&type=t1');
    expect(storedAreaReturnTo('gym-a', { ...mia, email: 'MIA@example.test' }, '/admin', now + 1000)).toBe('/portal/credentials?member=m1&type=t1');
    // Before sign-in the sign-in page reads it with its address, so only an attempt for that address carries it on.
    expect(readSavedReturnTo('gym-a', now + 1000)).toEqual({ to: '/portal/credentials?member=m1&type=t1', email: 'mia@example.test' });
    expect(readStoredReturnTo('gym-a', now + 1000)).toBe('/portal/credentials?member=m1&type=t1');
    expect(storedAreaReturnTo('gym-a', staff, '/admin', now + 1000)).toBeNull();
    clearStoredReturnTo();
    expect(readStoredReturnTo('gym-a', now + 1000)).toBeNull();
  });

  it('does not forward another person who signs in within the 15 minutes, nor a session that names no address', () => {
    rememberReturnTo('gym-a', '/admin/account?type=t1', { email: 'owner@example.test' }, now);
    expect(storedAreaReturnTo('gym-a', { ...staff, email: 'other@example.test' }, '/admin', now + 60_000)).toBeNull();
    expect(storedAreaReturnTo('gym-a', staff, '/admin', now + 60_000)).toBeNull();
    expect(storedAreaReturnTo('gym-a', { ...staff, email: 'owner@example.test' }, '/admin', now + 60_000)).toBe('/admin/account?type=t1');
    expect(storedAreaReturnTo('gym-a', { ...staff, email: 'owner@example.test' }, '/admin', now + 15 * 60_000)).toBeNull();
  });

  it('keeps a Google sign-in\'s entry to its tab and a new request replaces the other kind', () => {
    rememberReturnTo('gym-a', '/admin/account?type=t1', 'tab', now);
    expect(localStorage.length).toBe(0);
    expect(storedAreaReturnTo('gym-a', { ...staff, email: 'any@example.test' }, '/admin', now + 1000)).toBe('/admin/account?type=t1');
    rememberReturnTo('gym-a', '/admin/account?type=t2', { email: 'owner@example.test' }, now);
    expect(sessionStorage.length).toBe(0);
    rememberReturnTo('gym-a', '/admin/account?type=t3', { email: '  ' }, now);
    expect(readStoredReturnTo('gym-a', now + 1000)).toBeNull();
  });

  it('keeps the page a login left for that login, whichever way the next person signs in', () => {
    const page = '/admin/account?type=t1', other: ShellSession = { ...staff, userId: 'u-other', email: 'other@example.test' };
    noteSignedInPage('gym-a', staff.userId, page);
    expect(pageLeftBy('gym-a', page)).toBe(staff.userId);
    // Another page, or another gym's, was not left by anyone.
    expect(pageLeftBy('gym-a', '/admin/members')).toBeUndefined();
    expect(pageLeftBy('gym-b', page)).toBeUndefined();
    rememberReturnTo('gym-a', page, 'tab', now, staff.userId);
    expect(storedAreaReturnTo('gym-a', other, '/admin', now + 60_000)).toBeNull();
    expect(storedAreaReturnTo('gym-a', staff, '/admin', now + 60_000)).toBe(page);
    // An email link to the other person's own address doesn't hand them the page either.
    rememberReturnTo('gym-a', page, { email: 'other@example.test' }, now, staff.userId);
    expect(storedAreaReturnTo('gym-a', other, '/admin', now + 60_000)).toBeNull();
    expect(storedAreaReturnTo('gym-a', { ...staff, email: 'other@example.test' }, '/admin', now + 60_000)).toBe(page);
    clearStoredReturnTo();
    expect(pageLeftBy('gym-a', page)).toBeUndefined();
    expect(sessionStorage.length).toBe(0);
  });

  it('records no page outside the signed-in areas, and reads a damaged record as nobody\'s', () => {
    noteSignedInPage('gym-a', staff.userId, '/login');
    expect(sessionStorage.length).toBe(0);
    for (const value of ['{', 'null', '[]', '{"gymId":"gym-a","to":"/admin/account","userId":7}']) {
      sessionStorage.setItem('plaingym.signedInPage', value);
      expect(pageLeftBy('gym-a', '/admin/account')).toBeUndefined();
    }
  });

  it('does not follow a copy in the wrong store', () => {
    const entry = { gymId: 'gym-a', to: '/admin/account', expiresAt: now + 60_000 };
    localStorage.setItem('plaingym.loginReturnTo', JSON.stringify(entry));
    expect(readStoredReturnTo('gym-a', now)).toBeNull();
    localStorage.clear();
    sessionStorage.setItem('plaingym.loginReturnTo', JSON.stringify({ ...entry, email: 'owner@example.test' }));
    expect(readStoredReturnTo('gym-a', now)).toBeNull();
  });

  it('ignores invalid or bare start-page entries in storage', () => {
    localStorage.setItem('plaingym.loginReturnTo', JSON.stringify({ gymId: 'gym-a', to: 'https://evil.example', expiresAt: now + 60_000 }));
    expect(readStoredReturnTo('gym-a', now)).toBeNull();
    rememberReturnTo('gym-a', '/admin', 'tab', now);
    expect(storedAreaReturnTo('gym-a', staff, '/admin', now + 1000)).toBeNull();
  });
});
