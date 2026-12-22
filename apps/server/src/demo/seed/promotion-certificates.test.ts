// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { auditEvents, memberRanks, members, ranks } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createAttendanceQueries } from '../../areas/attendance/attendance.js';
import { createPromotionCriteria } from '../../areas/ranks/criteria.js';
import { createRanksService } from '../../areas/ranks/ranks.service.js';
import { TestClock } from '../../core/clock.js';
import { foundationSeed } from './foundation.js';
import { matSeed } from './mat.js';
import { membersSeed } from './members.js';
import { demoCertificateHolder, demoPromotionCertificateNumber, promotionCertificatesSeed } from './promotion-certificates.js';
import { findFlavour } from './flavours/index.js';
import { createFactories } from '@plaingym/db/testing/factories';
import { uuidv7 } from '@plaingym/db';

const db = useTestDatabase(), factory = createFactories(db);

describe('demo promotion certificate number seed', { timeout: 60_000 }, () => {
  it.each(['bjj', 'judo', 'karate', 'taekwondo'] as const)('sets a certificate number on the black belt promotion in %s and stays idempotent on rerun', async (id) => {
    const clock = new TestClock('2026-10-26T12:00:00Z'), gymId = uuidv7();
    await factory('gyms', gymId, { timezone: 'America/New_York' });
    const context = { gymId, timezone: 'America/New_York', enabledModules: new Set<string>(), flavour: findFlavour(id) };
    const options = { scope: db.forGym, clock, pinSecret: null };
    for (const step of [foundationSeed(options), membersSeed(options), matSeed(options), promotionCertificatesSeed(options)]) {
      await step.run(context);
    }
    const rows = await db.forGym(gymId, async (tx) => ({
      members: await tx.select().from(members),
      ranks: await tx.select().from(ranks),
      promotions: await tx.select().from(memberRanks),
    }));
    const holder = rows.members.find((row) => `${row.firstName} ${row.lastName}` === demoCertificateHolder)!;
    const numbered = rows.promotions.filter((row) => row.certificateNumber !== null);
    expect(numbered).toHaveLength(1);
    expect(numbered[0]!.memberId).toBe(holder.id);
    expect(numbered[0]!.certificateNumber).toBe(demoPromotionCertificateNumber);
    expect(rows.ranks.find((row) => row.id === numbered[0]!.rankId)!.name).toMatch(/black belt/i);

    const beforeAudits = await db.forGym(gymId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.action, 'promotion.updated')));
    expect(beforeAudits).toHaveLength(1);

    // Rerunning leaves an already-numbered promotion alone and writes no extra audit.
    await promotionCertificatesSeed(options).run(context);
    const afterAudits = await db.forGym(gymId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.action, 'promotion.updated')));
    expect(afterAudits).toHaveLength(1);

    // A custom number is also kept on rerun.
    const service = createRanksService({ scope: db.forGym, clock, criteria: createPromotionCriteria(createAttendanceQueries({ scope: db.forGym })) });
    await service.updatePromotion({ gymId, actor: { kind: 'system' } }, numbered[0]!.id, { revision: numbered[0]!.revision, certificateNumber: 'CUSTOM-77' });
    await promotionCertificatesSeed(options).run(context);
    const [kept] = await db.forGym(gymId, (tx) => tx.select().from(memberRanks).where(eq(memberRanks.id, numbered[0]!.id)));
    expect(kept!.certificateNumber).toBe('CUSTOM-77');
  });

  it('leaves rankless flavours with no promotions', async () => {
    const clock = new TestClock('2026-10-26T12:00:00Z'), gymId = uuidv7();
    await factory('gyms', gymId, { timezone: 'America/New_York' });
    const context = { gymId, timezone: 'America/New_York', enabledModules: new Set<string>(), flavour: findFlavour('muay-thai') };
    const options = { scope: db.forGym, clock, pinSecret: null };
    for (const step of [foundationSeed(options), membersSeed(options), matSeed(options), promotionCertificatesSeed(options)]) {
      await step.run(context);
    }
    expect(await db.forGym(gymId, (tx) => tx.select().from(memberRanks))).toEqual([]);
  });
});
