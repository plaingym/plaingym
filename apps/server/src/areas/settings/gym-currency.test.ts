// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it, vi } from 'vitest';
// eslint-disable-next-line database/system-tables -- The lock-wait probe reads backend PIDs.
import { sql } from 'drizzle-orm';
import { uuidv7, type Transaction } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { TestClock } from '../../core/clock.js';
import type { MutationContext } from '../../core/interfaces/common.js';
import { createCatalogService } from '../billing/catalog.js';
import { createDiscountCatalogService } from '../billing/discounts/catalog.js';
import { createPackCatalogService } from '../billing/packs/catalog.js';
import { createPrivatesCatalogService } from '../privates/catalog.js';
import { createPrivatePackCatalogService } from '../privates/packs.js';
import { createSettingsService } from './settings.js';

/** One create at a time may pause right after reading the currency, holding the gym row's share lock. */
const pause = vi.hoisted(() => ({ next: null as null | { locked: (pid: number) => void; release: Promise<void> } }));
vi.mock('./gym-currency.js', async importOriginal => {
  const actual = await importOriginal<typeof import('./gym-currency.js')>();
  return { ...actual, async lockGymCurrency(tx: Transaction, gymId: string) {
    const currency = await actual.lockGymCurrency(tx, gymId), held = pause.next;
    if (held) {
      pause.next = null;
      // eslint-disable-next-line database/system-tables -- The holder's backend PID, for the lock-wait probe.
      held.locked((await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`))[0]!.pid);
      await held.release;
    }
    return currency;
  } };
});
/** One currency change at a time may pause after locking the gym row `for update`, before its records check. */
const change = vi.hoisted(() => ({ next: null as null | { locked: (pid: number) => void; release: Promise<void> } }));
vi.mock('./currency-lock.js', async importOriginal => {
  const actual = await importOriginal<typeof import('./currency-lock.js')>();
  return { ...actual, async assertCurrencyChangeable(tx: Transaction, gymId: string, currency: string) {
    const held = change.next;
    if (held) {
      change.next = null;
      // eslint-disable-next-line database/system-tables -- The holder's backend PID, for the lock-wait probe.
      held.locked((await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`))[0]!.pid);
      await held.release;
    }
    return actual.assertCurrencyChangeable(tx, gymId, currency);
  } };
});

const db = useTestDatabase(), factory = createFactories(db), clock = new TestClock('2026-11-28T12:00:00Z');
const settings = createSettingsService({ scope: db.forGym, clock });

async function fixture() {
  const gymId = uuidv7(); await factory('gyms', gymId, { currency: 'USD' });
  const context: MutationContext = { gymId, actor: { kind: 'system' } };
  const options = { scope: db.forGym, clock };
  const profile = await factory('staffProfiles', gymId), instructor = await factory('privateInstructors', gymId, { staffProfileId: profile.id });
  return { gymId, context, options, instructor };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
type Create = (f: Fixture, currency: string) => Promise<{ currency: string }>;
const lessonType: Create = (f) => createPrivatesCatalogService(f.options).create(f.context,
  { name: 'One-to-one', durationMinutes: 60, taxRateIds: [], instructors: [{ instructorId: f.instructor.id, amountCents: 8000 }] });
/** Each catalog create that takes the gym's currency; a private pack needs a lesson type, made first. */
const creates: Record<string, { create: Create; setup?: (f: Fixture) => Promise<unknown> }> = {
  'private lesson type': { create: lessonType },
  'plan': { create: (f, currency) => createCatalogService(f.options).createPlan(f.context,
    { name: 'Unlimited', currency, amountCents: 10000, interval: 'monthly' }) },
  'charge type': { create: (f, currency) => createCatalogService(f.options).createChargeType(f.context,
    { name: 'Drop-in', currency, amountCents: 2000 }) },
  'class pack': { create: (f, currency) => createPackCatalogService(f.options).create(f.context,
    { name: 'Ten classes', currency, amountCents: 10000, credits: 10 }) },
  'discount': { create: (f, currency) => createDiscountCatalogService(f.options).create(f.context,
    { name: 'Waiver', currency, waivesSignupFee: true }) },
  'private lesson pack': { setup: f => lessonType(f, 'USD'), create: async (f, currency) => {
    const [type] = (await createPrivatesCatalogService(f.options).list(f.gymId, {})).data;
    return createPrivatePackCatalogService(f.options).create(f.context, { lessonTypeId: type!.id, name: 'Five', lessons: 5, amountCents: 40000, currency });
  } },
};
const changeCurrency = async (f: Fixture, currency: string) =>
  settings.update(f.context, 'currency', { revision: (await settings.get(f.gymId)).revision, currency });

describe('a catalog create reads the gym currency under the gym row lock', () => {
  for (const [name, { create, setup }] of Object.entries(creates)) {
    it(`${name}: a currency change waits for an open first insert and is then refused`, async () => {
      const f = await fixture(); await setup?.(f);
      const locked = Promise.withResolvers<number>(), release = Promise.withResolvers<void>();
      pause.next = { locked: locked.resolve, release: release.promise };
      const creating = create(f, 'USD');
      const pid = await locked.promise;
      let finished = false;
      const changing = changeCurrency(f, 'CAD').finally(() => { finished = true; })
        .then(value => ({ value }), (error: unknown) => ({ error }));
      try {
        await expect.poll(async () => {
          // eslint-disable-next-line database/system-tables -- The lock-wait probe.
          const rows = await db.system.db.execute<{ n: number }>(
            sql`select count(*)::int as n from pg_stat_activity where ${pid} = any(pg_blocking_pids(pid))`);
          return rows[0]!.n;
        }, { timeout: 10_000, interval: 10 }).toBeGreaterThan(0);
        expect(finished).toBe(false);
      } finally {
        release.resolve();
      }
      expect(await creating).toMatchObject({ currency: 'USD' });
      expect(await changing).toMatchObject({ error: { code: 'conflict' } });
      expect((await settings.get(f.gymId)).currency).toBe('USD');
    });
  }
  for (const [name, { create }] of Object.entries(creates).filter(([, entry]) => !entry.setup)) {
    it(`${name}: a currency change that committed first is the one the create reads`, async () => {
      const f = await fixture();
      await changeCurrency(f, 'CAD');
      if (name === 'private lesson type') expect(await create(f, 'USD')).toMatchObject({ currency: 'CAD' });
      else {
        await expect(create(f, 'USD')).rejects.toMatchObject({ code: 'conflict' });
        expect(await create(f, 'CAD')).toMatchObject({ currency: 'CAD' });
      }
    });
  }
});

/** Makes a USD record, then gives the update that sets its currency. A private lesson type's currency never changes. */
type Update = (f: Fixture) => Promise<(currency: string) => Promise<{ currency: string }>>;
const updates: Record<string, Update> = {
  'plan': async f => {
    const service = createCatalogService(f.options), plan = await service.createPlan(f.context,
      { name: 'Unlimited', currency: 'USD', amountCents: 10000, interval: 'monthly' });
    return currency => service.updatePlan(f.context, plan.id, { currency, revision: plan.revision });
  },
  'charge type': async f => {
    const service = createCatalogService(f.options), charge = await service.createChargeType(f.context,
      { name: 'Drop-in', currency: 'USD', amountCents: 2000 });
    return currency => service.updateChargeType(f.context, charge.id, { currency, revision: charge.revision });
  },
  'class pack': async f => {
    const service = createPackCatalogService(f.options), pack = await service.create(f.context,
      { name: 'Ten classes', currency: 'USD', amountCents: 10000, credits: 10 });
    return currency => service.update(f.context, pack.id, { currency, revision: pack.revision });
  },
  'private lesson pack': async f => {
    await lessonType(f, 'USD');
    const [type] = (await createPrivatesCatalogService(f.options).list(f.gymId, {})).data;
    const service = createPrivatePackCatalogService(f.options), pack = await service.create(f.context,
      { lessonTypeId: type!.id, name: 'Five', lessons: 5, amountCents: 40000, currency: 'USD' });
    return currency => service.update(f.context, pack.id, { currency, revision: pack.revision });
  },
};
const waitsOn = (pid: number) => expect.poll(async () => {
  // eslint-disable-next-line database/system-tables -- The lock-wait probe.
  const rows = await db.system.db.execute<{ n: number }>(
    sql`select count(*)::int as n from pg_stat_activity where ${pid} = any(pg_blocking_pids(pid))`);
  return rows[0]!.n;
}, { timeout: 10_000, interval: 10 }).toBeGreaterThan(0);

// A stored record already refuses a currency change (its records check, and the `(gym_id, currency)` foreign key to the
// gym row), so the change below is held open after it locked the gym row and is then refused; the update waits for it
// and reads the currency it left.
describe('a catalog update that sets a currency reads the gym currency under the gym row lock', () => {
  for (const [name, setup] of Object.entries(updates)) {
    for (const [requested, outcome] of [['USD', 'keeps it'], ['CAD', 'is refused']] as const) {
      it(`${name}: an update to ${requested} waits for an open currency change and then ${outcome}`, async () => {
        const f = await fixture(), update = await setup(f);
        const locked = Promise.withResolvers<number>(), release = Promise.withResolvers<void>();
        change.next = { locked: locked.resolve, release: release.promise };
        const changing = changeCurrency(f, 'CAD').then(value => ({ value }), (error: unknown) => ({ error }));
        const pid = await locked.promise;
        let finished = false;
        const updating = update(requested).finally(() => { finished = true; })
          .then(value => ({ value }), (error: unknown) => ({ error }));
        try {
          await waitsOn(pid);
          expect(finished).toBe(false);
        } finally {
          release.resolve();
        }
        expect(await changing).toMatchObject({ error: { code: 'conflict' } });
        if (requested === 'USD') expect(await updating).toMatchObject({ value: { currency: 'USD' } });
        else expect(await updating).toMatchObject({ error: { code: 'conflict', details: { reason: ['currency_mismatch'] } } });
        expect((await settings.get(f.gymId)).currency).toBe('USD');
      });
    }
  }
});
