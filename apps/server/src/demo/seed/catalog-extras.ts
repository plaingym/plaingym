// SPDX-License-Identifier: AGPL-3.0-only
import { forGym } from '@plaingym/db';
import type { Clock } from '@plaingym/shared';
import { clock as defaultClock } from '../../core/clock.js';
import type { MutationContext } from '../../core/interfaces/common.js';
import { createDiscountCatalogService } from '../../areas/billing/discounts/catalog.js';
import { createPackCatalogService } from '../../areas/billing/packs/catalog.js';
import { createGymSettingsAccessor } from '../../areas/settings/settings.js';
import type { SeedStep } from './index.js';

/** The sample class pack, priced in the gym's currency (minor units). */
export const demoClassPack = { name: '10-class pack', amountCents: 15000, credits: 10, expiryDays: 180 } as const;
/** The sample discount: a tenth off every billing cycle, on any plan, by its code. */
export const demoDiscount = { name: 'Founding member', code: 'FOUNDING10', percentBasisPoints: 1000 } as const;

const actor = (gymId: string): MutationContext => ({ gymId, actor: { kind: 'system' } });
const page = { limit: 100, offset: 0 };

/**
 * A class pack and a discount in the billing catalog, so the owner sees both lists with a record to open. Neither is sold
 * or applied, so it adds no invoice. Repeating it changes nothing.
 */
export function catalogExtrasSeed(options: { scope?: typeof forGym; clock?: Clock } = {}): SeedStep {
  return { id: 'catalogExtras', kind: 'shared', async run(context) {
    const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock, { gymId } = context;
    const { currency } = await createGymSettingsAccessor({ scope, clock }).get(gymId);
    const packs = createPackCatalogService({ scope, clock });
    if (!(await packs.list(gymId, page)).data.some(row => row.name === demoClassPack.name))
      await packs.create(actor(gymId), { ...demoClassPack, currency, active: true, taxRateIds: [] });
    const discounts = createDiscountCatalogService({ scope, clock });
    // A gym can't hold two discounts with one name or one code, whatever their case.
    const same = (a: string | null, b: string) => a?.toLowerCase() === b.toLowerCase();
    if (!(await discounts.list(gymId, page)).data.some(row => same(row.name, demoDiscount.name) || same(row.code, demoDiscount.code)))
      await discounts.create(actor(gymId), { ...demoDiscount, currency, amountCents: null, waivesSignupFee: false,
        duration: 'forever', cycles: null, endsOn: null, maxUses: null, active: true, planIds: [] });
  } };
}
