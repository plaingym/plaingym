// SPDX-License-Identifier: AGPL-3.0-only
import { asc, eq } from 'drizzle-orm';
import { auditEvents, gymDomains, gyms, uuidv7 } from '@plaingym/db';
import type { useTestDatabase } from '@plaingym/db/testing/database';
import { TestClock } from '../../core/clock.js';
import { createOperatorApi, type OperatorApi, type OperatorApiOptions } from './operator.js';

type TestDatabase = ReturnType<typeof useTestDatabase>;
/** A test token, long enough for a multi-gym install; built here so no secret-like literal sits in the source. */
export const operatorTestToken = ['operator', 'token', 'for', 'two', 'test', 'gyms'].join('-');
/** The client address the operator test app sees unless a request names another in `x-test-peer`. */
export const operatorTestPeer = '192.0.2.10';

export interface TestGym { readonly id: string; readonly name: string; readonly slug: string; readonly hostname: string }

/**
 * Two active gyms, A and B, each with a verified `default` hostname. An operator action names one of them in its path;
 * its cross-gym test checks that the other's rows (`gymRows`) are exactly as they were.
 */
export async function createTwoGyms(database: TestDatabase, clock = new TestClock('2026-12-01T12:00:00Z')): Promise<{ a: TestGym; b: TestGym }> {
  const gym = async (label: string): Promise<TestGym> => {
    const id = uuidv7(), slug = `operator-${label}-${id.slice(-12)}`, hostname = `${slug}.example.test`, name = `Gym ${label.toUpperCase()}`;
    await database.forSystem(async (tx) => {
      await tx.insert(gyms).values({ id, name, slug });
      await tx.insert(gymDomains).values({ gymId: id, hostname, kind: 'default', verifiedAt: clock.now() });
    });
    return { id, name, slug, hostname };
  };
  return { a: await gym('a'), b: await gym('b') };
}

/** Every row of a gym an operator action may change: its `gyms` row, its hostnames and its audit rows. */
export async function gymRows(database: TestDatabase, gymId: string) {
  return database.forGym(gymId, async (tx) => ({
    gym: await tx.select().from(gyms).where(eq(gyms.id, gymId)),
    hostnames: await tx.select().from(gymDomains).where(eq(gymDomains.gymId, gymId)).orderBy(asc(gymDomains.hostname)),
    audits: await tx.select().from(auditEvents).where(eq(auditEvents.gymId, gymId)).orderBy(asc(auditEvents.id)),
  }));
}

export type OperatorTestApi = OperatorApi & {
  readonly clock: TestClock;
  /** A request to the operator app with the test token, unless `token` says otherwise (`null` sends none). */
  request(path: string, init?: RequestInit & { token?: string | null; peer?: string }): Promise<Response>;
};
/**
 * The operator app of a multi-gym install with the test token, on the test database. Create and delete answer an error
 * unless the test passes its own services; the client address comes from `x-test-peer` (default `operatorTestPeer`).
 */
export function operatorTestApi(database: TestDatabase, overrides: Partial<OperatorApiOptions> = {}): OperatorTestApi {
  const clock = overrides.clock instanceof TestClock ? overrides.clock : new TestClock('2026-12-01T12:00:00Z');
  const unused = (name: string) => async () => { throw new Error(`${name} is not part of this test`); };
  const api = createOperatorApi({
    mode: 'multi', token: operatorTestToken, system: database.forSystem, scope: database.forGym, clock,
    createGym: unused('createGym'), gymDelete: { remove: unused('gymDelete') },
    fetch: unused('fetch') as unknown as typeof fetch,
    clientIp: { peerAddress: (context) => context.req.header('x-test-peer') ?? operatorTestPeer },
    ...overrides,
  });
  if (!api) throw new Error('The operator test app needs a multi-gym install with a token');
  return { ...api, clock, async request(path, init = {}) {
    const { token = operatorTestToken, peer, headers, ...rest } = init;
    const sent = new Headers(headers);
    if (token !== null) sent.set('authorization', `Bearer ${token}`);
    if (peer) sent.set('x-test-peer', peer);
    return api.app.request(path, { ...rest, headers: sent });
  } };
}
