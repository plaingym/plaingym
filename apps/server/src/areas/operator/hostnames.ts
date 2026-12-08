// SPDX-License-Identifier: AGPL-3.0-only
import { randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import { and, asc, eq, isNotNull, ne } from 'drizzle-orm';
import { auditActor, gymDomains, gyms, writeAudit, type Transaction } from '@plaingym/db';
import { AppError } from '@plaingym/shared';
import { assertNoTransaction } from '@plaingym/shared/transaction';
import { normalizeHostname } from '../../core/tenancy.js';
import type { OperatorServices } from './operator.js';
import { hostnameCheckPath } from './hostname-check.js';

/** A gym's hostname as the operator API answers it. */
export interface OperatorHostname {
  readonly hostname: string;
  readonly kind: 'default' | 'custom';
  /** When the hostname was verified (ISO 8601); null while it is unverified and doesn't resolve. */
  readonly verifiedAt: string | null;
}
/** Why a verify failed; the 409's `details.reason`. The fetched body never appears in an answer or a log. */
export type HostnameCheckFailure = 'unreachable' | 'timeout' | 'redirect' | 'status' | 'too_large' | 'mismatch';

export interface OperatorHostnameService {
  /** Adds an unverified `custom` hostname; adding one the gym already holds answers it unchanged. */
  add(gymId: string, hostname: string): Promise<OperatorHostname>;
  /**
   * Fetches the check token back through `https://<hostname>`; only a match verifies the hostname. A failed check
   * leaves no token served; one overtaken by another change answers that conflict, with no `reason`. A hostname the gym
   * already holds as verified is answered unchanged, with no check.
   */
  verify(gymId: string, hostname: string): Promise<OperatorHostname>;
  /** Removes a `custom` hostname, never the `default` one or the gym's last verified one. */
  remove(gymId: string, hostname: string): Promise<void>;
}
export interface OperatorHostnameOptions {
  /** How long the check fetch may take, body included; 10 s by default. */
  readonly timeoutMs?: number;
  /** The most of the check response's body read; 1 KB by default. */
  readonly maxBytes?: number;
}

type DomainRow = typeof gymDomains.$inferSelect;
const answer = (row: DomainRow): OperatorHostname => ({ hostname: row.hostname, kind: row.kind === 'default' ? 'default' : 'custom',
  verifiedAt: row.verifiedAt ? row.verifiedAt.toISOString() : null });
const notFound = () => new AppError('not_found', 'Not found.');
function normalized(hostname: string): string {
  const value = normalizeHostname(hostname);
  if (!value) throw new AppError('invalid_request', 'Invalid hostname.');
  return value;
}
/**
 * What a new gym, a new hostname and a check by `verify` take: a normalized hostname that is a domain name with a dot, never an
 * IP address. Normalizing already refuses an IPv6 address and writes every spelling of an IPv4 one as four dotted
 * numbers. `add`, `remove`, and `verify` of an already verified hostname, take any hostname the gym already holds.
 */
export function assertDomainName(hostname: string): void {
  if (isIP(hostname) || !hostname.includes('.')) {
    throw new AppError('invalid_request', 'A hostname must be a domain name with a dot, not an IP address.');
  }
}
/** Locks the gym's row, so one gym's hostname changes run one at a time; a missing gym is 404, a deleting one 409. */
async function lockGym(tx: Transaction, gymId: string): Promise<void> {
  const [gym] = await tx.select({ status: gyms.status }).from(gyms).where(eq(gyms.id, gymId)).for('update');
  if (!gym) throw notFound();
  if (gym.status === 'deleting') throw new AppError('conflict', 'The gym is being deleted.');
}
async function ownRow(tx: Transaction, gymId: string, hostname: string): Promise<DomainRow | undefined> {
  const [row] = await tx.select().from(gymDomains).where(and(eq(gymDomains.gymId, gymId), eq(gymDomains.hostname, hostname))).limit(1);
  return row;
}
function failed(reason: HostnameCheckFailure): AppError {
  return new AppError('conflict', 'The hostname did not serve its check token, so it stays unverified.', { reason: [reason] });
}
const changed = () => new AppError('conflict', 'The hostname changed while it was being checked; verify it again.');
/** The gym's row for `hostname` only while it still holds `token`: a newer verify, or a remove, takes it away. */
const holding = (gymId: string, hostname: string, token: string) =>
  and(eq(gymDomains.gymId, gymId), eq(gymDomains.hostname, hostname), eq(gymDomains.verificationToken, token));

/**
 * A gym's hostnames, for the operator API and `gym-app gyms hostnames`. Every change runs in the gym's own context
 * (`scope`), which sees only its own `gym_domains` rows, with its `operator` audit row in the same transaction; the
 * hostname's unique constraint keeps one gym from taking another's. Only a verified hostname resolves
 * (`core/tenancy.ts`).
 */
export function createOperatorHostnameService(services: Pick<OperatorServices, 'scope' | 'clock' | 'fetch'>,
  options: OperatorHostnameOptions = {}): OperatorHostnameService {
  const { scope, clock } = services, timeoutMs = options.timeoutMs ?? 10_000, maxBytes = options.maxBytes ?? 1024;
  const audit = (tx: Transaction, gymId: string, action: string, row: DomainRow) => writeAudit(tx, { gymId, ...auditActor({ kind: 'operator' }),
    action, targetType: 'gym_domain', targetId: row.id, occurredAt: clock.now(), after: { hostname: row.hostname, kind: row.kind } });

  /** Whether `https://<hostname>` serves `token` at the check path, read with no redirect, `timeoutMs` and `maxBytes`. */
  async function check(hostname: string, token: string): Promise<HostnameCheckFailure | undefined> {
    assertNoTransaction('hostname check');
    const signal = AbortSignal.timeout(timeoutMs);
    const unreachable = (): HostnameCheckFailure => signal.aborted ? 'timeout' : 'unreachable';
    let response: Response;
    try {
      response = await services.fetch(`https://${hostname}${hostnameCheckPath}`, { method: 'GET', redirect: 'manual', signal,
        headers: { accept: 'text/plain' } });
    } catch { return unreachable(); }
    const body = response.body;
    const refuse = async (reason: HostnameCheckFailure) => { await body?.cancel().catch(() => {}); return reason; };
    if ((response.status >= 300 && response.status < 400) || response.type === 'opaqueredirect') return refuse('redirect');
    if (response.status !== 200 || !body) return refuse('status');
    const reader = body.getReader(), chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) { await reader.cancel().catch(() => {}); return 'too_large'; }
        chunks.push(value);
      }
    } catch { return unreachable(); }
    return Buffer.concat(chunks).toString('utf8') === token ? undefined : 'mismatch';
  }

  return {
    async add(gymId, input) {
      const hostname = normalized(input);
      const row = await scope(gymId, async (tx) => {
        await lockGym(tx, gymId);
        const existing = await ownRow(tx, gymId, hostname);
        if (existing) return existing;
        assertDomainName(hostname);
        const [inserted] = await tx.insert(gymDomains).values({ gymId, hostname, kind: 'custom' })
          .onConflictDoNothing({ target: gymDomains.hostname }).returning();
        // The gym's context sees only its own rows, so a conflict it can't see is another gym's hostname.
        if (!inserted) throw new AppError('conflict', 'Another gym holds this hostname.');
        await audit(tx, gymId, 'gym.hostname_added', inserted);
        return inserted;
      });
      return answer(row);
    },

    async verify(gymId, input) {
      const hostname = normalized(input), token = randomBytes(32).toString('base64url');
      // First commit a new token, which the check route serves for this hostname while it is unverified.
      const pending = await scope(gymId, async (tx) => {
        await lockGym(tx, gymId);
        const row = await ownRow(tx, gymId, hostname);
        if (row?.verifiedAt) return row;
        assertDomainName(hostname);
        if (!row) throw notFound();
        await tx.update(gymDomains).set({ verificationToken: token }).where(eq(gymDomains.id, row.id));
        return undefined;
      });
      if (pending) return answer(pending);
      // Then fetch it back outside every transaction.
      const failure = await check(hostname, token);
      if (failure) {
        // Stop serving this verify's token. One compare-and-set, so it needs no gym lock and also works once a deletion
        // has started. If the token is already gone, the check raced another change, and its failure says nothing
        // about the hostname.
        const cleared = await scope(gymId, (tx) => tx.update(gymDomains).set({ verificationToken: null })
          .where(holding(gymId, hostname, token)).returning({ id: gymDomains.id }));
        throw cleared.length ? failed(failure) : changed();
      }
      // Then verify only the row still holding this token: a newer verify, or a remove, in between wins.
      const verified = await scope(gymId, async (tx) => {
        await lockGym(tx, gymId);
        const [row] = await tx.update(gymDomains).set({ verifiedAt: clock.now(), verificationToken: null })
          .where(holding(gymId, hostname, token)).returning();
        if (!row) throw changed();
        await audit(tx, gymId, 'gym.hostname_verified', row);
        return row;
      });
      return answer(verified);
    },

    async remove(gymId, input) {
      const hostname = normalized(input);
      await scope(gymId, async (tx) => {
        await lockGym(tx, gymId);
        const row = await ownRow(tx, gymId, hostname);
        if (!row) throw notFound();
        if (row.kind === 'default') throw new AppError('conflict', 'A gym\'s default hostname can\'t be removed.');
        if (row.verifiedAt) {
          const [other] = await tx.select({ id: gymDomains.id }).from(gymDomains)
            .where(and(eq(gymDomains.gymId, gymId), ne(gymDomains.id, row.id), isNotNull(gymDomains.verifiedAt)))
            .orderBy(asc(gymDomains.id)).limit(1);
          if (!other) throw new AppError('conflict', 'A gym\'s last verified hostname can\'t be removed.');
        }
        await tx.delete(gymDomains).where(eq(gymDomains.id, row.id));
        await audit(tx, gymId, 'gym.hostname_removed', row);
      });
    },
  };
}
