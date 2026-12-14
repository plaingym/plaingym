// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from 'vitest';
import { invoices, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { TestClock } from '../../core/clock.js';
import { createDiscountCatalogService } from '../../areas/billing/discounts/catalog.js';
import { createPackCatalogService } from '../../areas/billing/packs/catalog.js';
import { catalogExtrasSeed, demoClassPack, demoDiscount } from './catalog-extras.js';

const db = useTestDatabase(), factory = createFactories(db), clock = new TestClock('2026-12-14T12:00:00Z');
const context = (gymId: string) => ({ gymId, timezone: 'UTC', enabledModules: new Set<string>() });
const page = { limit: 100, offset: 0 };

it('seeds one class pack and one discount once, with no invoice, and leaves other gyms alone', async () => {
  const gymId = uuidv7(), other = uuidv7();
  await factory('gyms', gymId); await factory('gyms', other);
  const options = { scope: db.forGym, clock }, step = catalogExtrasSeed(options);
  const packs = createPackCatalogService(options), discounts = createDiscountCatalogService(options);
  await step.run(context(gymId));
  const seeded = { packs: await packs.list(gymId, page), discounts: await discounts.list(gymId, page) };
  expect(seeded.packs.data).toMatchObject([{ ...demoClassPack, active: true, taxRateIds: [] }]);
  expect(seeded.discounts.data).toMatchObject([{ ...demoDiscount, active: true, uses: 0, planIds: [], termsLocked: false }]);

  await step.run(context(gymId));
  expect({ packs: await packs.list(gymId, page), discounts: await discounts.list(gymId, page) }).toEqual(seeded);
  expect(await db.forGym(gymId, tx => tx.$count(invoices))).toBe(0);
  expect((await packs.list(other, page)).data).toEqual([]);
  expect((await discounts.list(other, page)).data).toEqual([]);
});

it('leaves a gym that already has the discount\'s name or code, in any case, with the one it has', async () => {
  const options = { scope: db.forGym, clock }, discounts = createDiscountCatalogService(options);
  for (const taken of [{ name: 'founding MEMBER', code: 'OTHER' }, { name: 'Early bird', code: 'founding10' }]) {
    const gymId = uuidv7();
    await factory('gyms', gymId);
    await discounts.create({ gymId, actor: { kind: 'system' } }, { ...taken, percentBasisPoints: 500, currency: 'USD', amountCents: null,
      waivesSignupFee: false, duration: 'forever', cycles: null, endsOn: null, maxUses: null, active: false, planIds: [] });
    await catalogExtrasSeed(options).run(context(gymId));
    expect((await discounts.list(gymId, page)).data).toMatchObject([{ name: taken.name, active: false }]);
  }
});
