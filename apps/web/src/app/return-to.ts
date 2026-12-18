// SPDX-License-Identifier: AGPL-3.0-only
// Same-origin return-to paths carried across sign-in for deep links into `/admin` and `/portal`.
import { sessionDestination, type ShellSession } from './services.js';

const dummyOrigin = 'https://gym.invalid';
const storageKey = 'plaingym.loginReturnTo';
const openPageKey = 'plaingym.signedInPage';
/** Matches the magic-link lifetime so a link opened in another tab still lands on the requested page. */
const browserStorageTtlMs = 15 * 60_000;

interface StoredReturnTo {
  readonly gymId: string;
  readonly to: string;
  readonly expiresAt: number;
  /** The address an email link was sent to; absent for a Google sign-in's entry. */
  readonly email?: string;
  /** The login that had the page open when its session ended; absent when nobody was signed in on it. */
  readonly leftBy?: string;
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * Validates a return-to target: only a same-origin path under `/admin` or `/portal`
 * (never absolute, protocol-relative, with a backslash, or escaping via `..`).
 */
export function safeReturnTo(value: unknown): string | null {
  if (typeof value !== 'string' || !value || value.includes('\\') || hasControlChar(value)) return null;
  if (!value.startsWith('/') || value.startsWith('//')) return null;
  let parsed: URL;
  try { parsed = new URL(value, dummyOrigin); } catch { return null; }
  if (parsed.origin !== dummyOrigin) return null;
  const path = parsed.pathname;
  const prefix = path === '/admin' || path.startsWith('/admin/') ? '/admin'
    : path === '/portal' || path.startsWith('/portal/') ? '/portal' : null;
  if (!prefix) return null;
  return prefix + path.slice(prefix.length) + parsed.search + parsed.hash;
}

export function underArea(path: string, area: '/admin' | '/portal'): boolean {
  return path === area || path.startsWith(area + '/') || path.startsWith(area + '?') || path.startsWith(area + '#');
}

/**
 * Destination after sign-in: the validated `returnTo` when it belongs to this session's area
 * (`/admin` for staff, `/portal` for members), otherwise today's `sessionDestination`.
 */
export function resolveDestination(session: ShellSession, returnTo: unknown): string | null {
  const fallback = sessionDestination(session);
  if (!fallback) return null;
  const safe = safeReturnTo(returnTo);
  return safe && underArea(safe, fallback) ? safe : fallback;
}

export interface RouteLocationLike {
  readonly pathname: string;
  readonly searchStr: string;
  readonly hash: string;
}

/** Combines a router location's pathname, search string and hash into a relative path. */
export function locationPath(location: RouteLocationLike): string {
  const hash = location.hash ? (location.hash.startsWith('#') ? location.hash : '#' + location.hash) : '';
  return location.pathname + location.searchStr + hash;
}

/** Whether a relative path is the bare start page of `area` (no subpath, query, or hash). */
export function isAreaStart(path: string, area: '/admin' | '/portal'): boolean {
  return path === area || path === area + '/';
}

/** Props for `<Navigate>`, `<Link>`, or `navigate()` targeting a validated same-origin destination (preserving query and hash). */
export function destinationOptions(destination: string): { to: string; href: string; replace: true } {
  const parsed = new URL(destination, dummyOrigin);
  return { to: parsed.pathname, href: destination, replace: true };
}

/** Props for `<Navigate>` to `/login`, carrying `returnTo` only for a deep link under `/admin` or `/portal`. */
export function loginRedirect(path: string): { to: '/login'; replace: true; search?: { returnTo: string } } {
  const safe = safeReturnTo(path);
  if (!safe || safe === '/admin' || safe === '/admin/' || safe === '/portal' || safe === '/portal/') {
    return { to: '/login', replace: true };
  }
  return { to: '/login', search: { returnTo: safe }, replace: true };
}

function getStorage(kind: 'session' | 'local'): Storage | undefined {
  try { return kind === 'session' ? window.sessionStorage : window.localStorage; } catch { return undefined; }
}

function sameEmail(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

/**
 * A saved target, the address it was saved for, and the login that left the page: only a sign-in as that address, and
 * as that login, may use it (`returnToFor`).
 */
export interface SavedReturnTo {
  readonly to: string;
  readonly email?: string;
  readonly leftBy?: string;
}

/** Records, in this tab only, the page a signed-in login has open, so a session that ends there leaves it to that login. */
export function noteSignedInPage(gymId: string, userId: string, path: string): void {
  const to = safeReturnTo(path);
  if (!to) return;
  try { getStorage('session')?.setItem(openPageKey, JSON.stringify({ gymId, userId, to })); } catch { /* storage unavailable */ }
}

/** The login that last had `path` open in this tab (`noteSignedInPage`), or undefined: a link nobody had open is anyone's. */
export function pageLeftBy(gymId: string, path: string): string | undefined {
  try {
    const page = JSON.parse(getStorage('session')?.getItem(openPageKey) ?? 'null') as { gymId?: unknown; userId?: unknown; to?: unknown } | null;
    return page && page.gymId === gymId && page.to === path && typeof page.userId === 'string' ? page.userId : undefined;
  } catch {
    return undefined;
  }
}

/**
 * One store's entry. A tab's entry (Google) names no address, since none is known before Google returns, and lives in
 * `sessionStorage`. A browser's entry (email link) names the address it was requested for.
 */
function readFrom(kind: 'session' | 'local', gymId: string, now: number): SavedReturnTo | null {
  try {
    const raw = getStorage(kind)?.getItem(storageKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredReturnTo> | null;
    if (!parsed || parsed.gymId !== gymId || typeof parsed.expiresAt !== 'number' || parsed.expiresAt <= now) return null;
    // Each kind keeps only its own sort of entry; anything else (an older copy) is not followed.
    if (kind === 'session' ? parsed.email !== undefined : typeof parsed.email !== 'string') return null;
    const to = safeReturnTo(parsed.to);
    return to ? { to, ...(parsed.email === undefined ? {} : { email: parsed.email }),
      ...(typeof parsed.leftBy === 'string' ? { leftBy: parsed.leftBy } : {}) } : null;
  } catch {
    return null;
  }
}

/**
 * Remembers a validated return-to across external sign-in callbacks. Google returns in this tab: `'tab'` keeps it in
 * this tab's `sessionStorage` only. An email sign-in link may open in a new tab within its lifetime: `{ email }` keeps
 * it in `localStorage` for the address the link was sent to, and no copy stays in this tab. `leftBy` is the login that
 * left the page, as `SavedReturnTo` has it.
 */
export function rememberReturnTo(gymId: string, returnTo: unknown, scope: 'tab' | { readonly email: string }, now: number = Date.now(), leftBy?: string): void {
  const safe = safeReturnTo(returnTo);
  const email = scope === 'tab' ? undefined : scope.email.trim().toLowerCase();
  if (!safe || email === '') { clearStoredReturnTo(); return; }
  const payload = JSON.stringify({ gymId, to: safe, expiresAt: now + browserStorageTtlMs, ...(email === undefined ? {} : { email }),
    ...(leftBy === undefined ? {} : { leftBy }) } satisfies StoredReturnTo);
  const [keep, drop] = email === undefined ? ['session', 'local'] as const : ['local', 'session'] as const;
  try { getStorage(keep)?.setItem(storageKey, payload); } catch { /* storage unavailable */ }
  try { getStorage(drop)?.removeItem(storageKey); } catch { /* storage unavailable */ }
}

/** Reads a remembered return-to for `gymId` with the address it was saved for, without clearing it (safe in React StrictMode renders). */
export function readSavedReturnTo(gymId: string, now: number = Date.now()): SavedReturnTo | null {
  return readFrom('session', gymId, now) ?? readFrom('local', gymId, now);
}

/** Who a target is read for: a session, or before sign-in only the address typed (its login isn't known yet). */
export type ReturnToReader = string | Pick<ShellSession, 'userId' | 'email'>;

/** The target of `saved` for `reader`, or null when it was saved for another address or left by another login. */
export function returnToFor(saved: SavedReturnTo | null, reader: ReturnToReader): string | null {
  if (!saved) return null;
  const { email = '', userId } = typeof reader === 'string' ? { email: reader, userId: undefined } : reader;
  if (saved.email !== undefined && !sameEmail(saved.email, email)) return null;
  return saved.leftBy !== undefined && userId !== undefined && saved.leftBy !== userId ? null : saved.to;
}

/**
 * Reads a remembered return-to's target without clearing it. `signedInAs` is who reads it: an entry saved for another
 * address, or left by another login, is not returned. Null reads whatever is saved, for no one in particular.
 */
export function readStoredReturnTo(gymId: string, now: number = Date.now(), signedInAs: ReturnToReader | null = null): string | null {
  const saved = readSavedReturnTo(gymId, now);
  return signedInAs === null ? saved?.to ?? null : returnToFor(saved, signedInAs);
}

/**
 * Reads a remembered return-to that belongs to `session`'s area and sign-in, and is not already the bare `currentArea` start page.
 * Pure read (call `clearStoredReturnTo()` in an effect on commit so StrictMode renders stay consistent).
 */
export function storedAreaReturnTo(gymId: string, session: ShellSession, currentArea: '/admin' | '/portal', now: number = Date.now()): string | null {
  const stored = readStoredReturnTo(gymId, now, session);
  if (!stored) return null;
  const fallback = sessionDestination(session);
  if (!fallback || !underArea(stored, fallback)) return null;
  if (stored === currentArea || stored === currentArea + '/') return null;
  return stored;
}

/** Clears any remembered return-to from both tab and browser storage, and the page this tab's login had open. */
export function clearStoredReturnTo(): void {
  try { getStorage('session')?.removeItem(storageKey); } catch { /* storage unavailable */ }
  try { getStorage('session')?.removeItem(openPageKey); } catch { /* storage unavailable */ }
  try { getStorage('local')?.removeItem(storageKey); } catch { /* storage unavailable */ }
}
