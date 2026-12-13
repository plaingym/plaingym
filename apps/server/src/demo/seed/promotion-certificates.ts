// SPDX-License-Identifier: AGPL-3.0-only
import { forGym } from '@plaingym/db';
import type { Clock } from '@plaingym/shared';
import { clock as defaultClock } from '../../core/clock.js';
import type { MutationContext } from '../../core/interfaces/common.js';
import { createAttendanceQueries } from '../../areas/attendance/attendance.js';
import { createMembersService } from '../../areas/members/members.js';
import { createPromotionCriteria } from '../../areas/ranks/criteria.js';
import { createRanksService } from '../../areas/ranks/ranks.service.js';
import { flavourOf } from './flavours/index.js';
import { findDemoMembers } from './members.js';
import type { SeedStep } from './index.js';

const page = { limit: 100, offset: 0 } as const;
/** Fictional black belt registration number seeded in every demo flavour that has ranks. */
export const demoPromotionCertificateNumber = 'REG-2026-0412';
export const demoCertificateHolder = 'Elena Petrova';

/**
 * Records a sample certificate number on Elena Petrova's black belt promotion in flavours with ranks.
 * Leaves rankless flavours and already-numbered promotions alone so retries are idempotent.
 */
export function promotionCertificatesSeed(options: { scope?: typeof forGym; clock?: Clock } = {}): SeedStep {
  const scope = options.scope ?? forGym;
  return { id: 'promotion-certificates', kind: 'flavour', async run(context) {
    const flavour = flavourOf(context);
    if (!flavour.ranks) return;
    const now = (options.clock ?? defaultClock).now(), fixed = { now: () => new Date(now) }, gymId = context.gymId;
    const actor: MutationContext = { gymId, actor: { kind: 'system' } };
    const ranks = createRanksService({ scope, clock: fixed, criteria: createPromotionCriteria(createAttendanceQueries({ scope })) });
    const members = await findDemoMembers(createMembersService({ scope }), gymId);
    const holder = members.get(demoCertificateHolder);
    if (!holder) return;
    const adult = (await ranks.listPrograms(gymId, page)).data.find((row) => row.name === flavour.programs.adult);
    if (!adult?.rankSystemId) return;
    const rankList = (await ranks.listRanks(gymId, { ...page, rankSystemId: adult.rankSystemId })).data;
    const blackBeltIds = new Set(rankList.filter((row) => /black belt/i.test(row.name)).map((row) => row.id));
    if (!blackBeltIds.size) return;
    const promotions = (await ranks.listPromotions(gymId, { ...page, memberId: holder.id, programId: adult.id })).data;
    const target = promotions.find((row) => blackBeltIds.has(row.rankId));
    if (!target || target.certificateNumber !== null) return;
    await ranks.updatePromotion(actor, target.id, { revision: target.revision, certificateNumber: demoPromotionCertificateNumber });
  } };
}
