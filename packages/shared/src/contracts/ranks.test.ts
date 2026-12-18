// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { programs, ranks, rankSystems, memberRanks, installedPacks } from '../../../db/src/schema/index.js';
import {
  ranksContracts, promotionCriterionSchema, programSchema, rankSchema, rankSystemSchema, promotionSchema,
  createRankRequestSchema, updateProgramRequestSchema, updateRankRequestSchema, updateRankSystemRequestSchema,
  createPromotionRequestSchema, updatePromotionRequestSchema, bulkPromoteRequestSchema, promotionEligibilitySchema,
  applyContentPackRequestSchema, programListQuerySchema, rankReadSchema,
  type Program, type Rank, type RankSystem, type Promotion, type InstalledPack,
} from './index.js';
import { canStaff, staffRoles } from '../permissions.js';

const id = '019a08bf-1234-7000-8000-000000000001';
const otherId = '019a08bf-1234-7000-8000-000000000002';
const now = '2026-10-21T20:00:00Z';
const base = { id, gymId: id, createdAt: now, revision: 1 };
const program = { ...base, name: 'Adults', rankSystemId: id, active: true };
const rank = { ...base, rankSystemId: id, name: 'Level one', position: 0, color: null, subRanks: [], criteria: [] };
const promotionWithoutRevision = { id, gymId: id, createdAt: now, memberId: id, programId: id, rankId: id, rankSystemId: id,
  subRank: 0, promotedAt: now, promotedBy: null, notes: null, certificateNumber: null };
const promotion = { ...promotionWithoutRevision, revision: 1 };

// Wire instants are strings; every other stored field is assignable to the locked row.
type WireRow<T extends { createdAt: Date }> = Omit<T, 'createdAt'> & { createdAt: string };

describe('rank and promotion contracts', () => {
  it.each(['subRanks', 'criteria'] as const)('strips stored %s extensions without relaxing writes', (field) => {
    const entry = field === 'subRanks' ? { id: 'one', name: 'One' } : { providerId: 'minimum-age', config: { target: 16 } };
    const extended = { ...rank, [field]: [{ ...entry, future: true }] };
    expect(rankReadSchema.parse(extended)[field]).toEqual([entry]);
    const { rankSystemId, name, position, color, subRanks, criteria } = extended;
    expect(createRankRequestSchema.safeParse({ rankSystemId, name, position, color, subRanks, criteria }).success).toBe(false);
    expect(updateRankRequestSchema.safeParse({ revision: 1, [field]: extended[field] }).success).toBe(false);
  });
  it('still rejects duplicate sub-rank IDs in stored records', () => {
    expect(rankReadSchema.safeParse({ ...rank, subRanks: [{ id: 'one', name: 'One', future: true }, { id: 'one', name: 'Again' }] }).success).toBe(false);
  });
  it('supports nullable six-digit rank colors in reads, creation and revision-guarded updates', () => {
    for (const color of [null, '#000000', '#aBcDeF']) {
      expect(rankSchema.parse({ ...rank, color }).color).toBe(color);
      expect(createRankRequestSchema.parse({ rankSystemId: id, name: 'Rank', position: 0, subRanks: [], criteria: [], color }).color).toBe(color);
      expect(updateRankRequestSchema.parse({ color, revision: 1 })).toEqual({ color, revision: 1 });
    }
    expect(createRankRequestSchema.safeParse({ rankSystemId: id, name: 'Rank', position: 0, subRanks: [], criteria: [] }).success).toBe(true);
    for (const color of ['red', '#abc', '#12345678', '#gg0000', '123456']) {
      expect(rankSchema.safeParse({ ...rank, color }).success).toBe(false);
      expect(updateRankRequestSchema.safeParse({ color, revision: 1 }).success).toBe(false);
    }
  });
  it('matches the locked schema with revisions on staff-editable records', () => {
    expect(programSchema.parse(program)).toEqual(program);
    expect(rankSchema.parse(rank)).toEqual(rank);
    expect(rankSystemSchema.parse({ ...base, name: 'Ranks', installedPackId: null }).revision).toBe(1);
    expect(promotionSchema.parse(promotion)).toEqual(promotion);
    expect(promotionSchema.safeParse(promotionWithoutRevision).success).toBe(false);
    expect(promotionSchema.safeParse({ ...promotion, revision: 0 }).success).toBe(false);
    expectTypeOf<Program>().toExtend<WireRow<typeof programs.$inferSelect>>();
    expectTypeOf<Rank>().toExtend<WireRow<typeof ranks.$inferSelect>>();
    expectTypeOf<RankSystem>().toExtend<WireRow<typeof rankSystems.$inferSelect>>();
    // The reason a credential requirement was overridden stays in the table.
    expect(promotionSchema.safeParse({ ...promotion, credentialOverrideReason: 'Private reason' }).success).toBe(false);
    expectTypeOf<Promotion>().toExtend<Omit<typeof memberRanks.$inferSelect, 'createdAt' | 'promotedAt' | 'credentialOverrideReason'>
      & { createdAt: string; promotedAt: string }>();
    expectTypeOf<InstalledPack>().toExtend<WireRow<typeof installedPacks.$inferSelect>>();
  });
  it('requires positive revisions for every editable record and forbids changing a rank system on a rank', () => {
    for (const schema of [updateProgramRequestSchema, updateRankRequestSchema, updateRankSystemRequestSchema]) {
      expect(schema.safeParse({ name: 'Renamed' }).success).toBe(false);
      expect(schema.safeParse({ name: 'Renamed', revision: 0 }).success).toBe(false);
      expect(schema.parse({ name: 'Renamed', revision: 2 }).revision).toBe(2);
    }
    expect(updatePromotionRequestSchema.safeParse({ notes: 'Edited' }).success).toBe(false);
    expect(updatePromotionRequestSchema.safeParse({ notes: 'Edited', revision: 0 }).success).toBe(false);
    expect(updatePromotionRequestSchema.parse({ notes: 'Edited', revision: 2 }).revision).toBe(2);
    expect(updatePromotionRequestSchema.safeParse({ revision: 1 }).success).toBe(false);
    expect(updateRankRequestSchema.safeParse({ rankSystemId: otherId, revision: 2 }).success).toBe(false);
    expect(updateProgramRequestSchema.safeParse({ revision: 1 }).success).toBe(false);
  });
  it('supports provider-owned eligibility config and rejects duplicate sub-rank IDs or negative positions', () => {
    expect(rankSchema.parse({ ...rank, criteria: [{ providerId: 'classes_since_promotion', config: { target: 100 } }] })
      .criteria[0]?.config).toEqual({ target: 100 });
    expect(rankSchema.safeParse({ ...rank, position: -1 }).success).toBe(false);
    expect(rankSchema.safeParse({ ...rank, subRanks: [{ id: 'one', name: 'One' }, { id: 'one', name: 'Again' }] }).success).toBe(false);
  });
  it('rejects resolved cross-system promotions and eligibility inconsistent with provider results', () => {
    const eligibility = { memberId: id, rankSystemId: id, program: { id, rankSystemId: id },
      rank: { id: otherId, rankSystemId: id }, subRank: 0, eligible: false,
      criteria: [{ providerId: 'classes_since_promotion', labelKey: 'ranks.classes', current: 84, target: 100, met: false }] };
    expect(promotionEligibilitySchema.parse(eligibility).eligible).toBe(false);
    expect(promotionEligibilitySchema.safeParse({ ...eligibility, rank: { id, rankSystemId: otherId } }).success).toBe(false);
    expect(promotionEligibilitySchema.safeParse({ ...eligibility, program: { id, rankSystemId: otherId } }).success).toBe(false);
    expect(promotionEligibilitySchema.safeParse({ ...eligibility, eligible: true }).success).toBe(false);
  });
  it('rejects an empty or repeated-member bulk promotion', () => {
    const request = { memberIds: [id], programId: id, rankId: id, rankSystemId: id, subRank: 0, promotedAt: now };
    expect(bulkPromoteRequestSchema.parse(request).memberIds).toEqual([id]);
    expect(bulkPromoteRequestSchema.safeParse({ ...request, memberIds: [] }).success).toBe(false);
    expect(bulkPromoteRequestSchema.safeParse({ ...request, memberIds: [id, id] }).success).toBe(false);
    expect(bulkPromoteRequestSchema.safeParse({ ...request, certificateNumber: 'REG-1' }).success).toBe(false);
  });
  it('validates optional certificate numbers on promotions, promote requests and promotion edits', () => {
    const basePromote = { memberId: id, programId: id, rankId: id, rankSystemId: id, subRank: 0, promotedAt: now };
    expect(createPromotionRequestSchema.parse({ ...basePromote, certificateNumber: '  REG-2026-01  ' }).certificateNumber).toBe('REG-2026-01');
    expect(createPromotionRequestSchema.parse({ ...basePromote, certificateNumber: '   ' }).certificateNumber).toBeNull();
    expect(createPromotionRequestSchema.parse({ ...basePromote, certificateNumber: '🥋'.repeat(100) }).certificateNumber).toBe('🥋'.repeat(100));
    expect(createPromotionRequestSchema.safeParse({ ...basePromote, certificateNumber: 'a'.repeat(101) }).success).toBe(false);
    expect(updatePromotionRequestSchema.parse({ revision: 1, certificateNumber: '  CERT-9  ' })).toEqual({ revision: 1, certificateNumber: 'CERT-9' });
    expect(updatePromotionRequestSchema.parse({ revision: 1, certificateNumber: '   ' })).toEqual({ revision: 1, certificateNumber: null });
    expect(updatePromotionRequestSchema.parse({ revision: 1, certificateNumber: null })).toEqual({ revision: 1, certificateNumber: null });
    expect(updatePromotionRequestSchema.parse({ revision: 1, notes: 'Corrected' })).toEqual({ revision: 1, notes: 'Corrected' });
    expect(updatePromotionRequestSchema.safeParse({ revision: 1 }).success).toBe(false);
    expect(updatePromotionRequestSchema.safeParse({ revision: 1, certificateNumber: 'a'.repeat(101) }).success).toBe(false);
    expect(promotionSchema.parse({ ...promotion, certificateNumber: 'REG-2026-01' }).certificateNumber).toBe('REG-2026-01');
  });
  it('uses the existing pack format and rejects broken program references', () => {
    const pack = { version: 1, id: 'general', name: 'General', rankSystems: [], programs: [], classTags: [] };
    expect(applyContentPackRequestSchema.parse({ pack }).pack).toEqual(pack);
    expect(applyContentPackRequestSchema.safeParse({ pack: { ...pack, version: 2 } }).success).toBe(false);
    expect(applyContentPackRequestSchema.safeParse({ pack: { ...pack,
      programs: [{ id: 'adults', name: 'Adults', rankSystemId: 'missing' }] } }).success).toBe(false);
  });
  it('extends the shared strict pagination with unambiguous filters', () => {
    expect(programListQuerySchema.parse({ active: 'false', offset: '10' })).toEqual({ limit: 50, offset: 10, active: false });
    expect(programListQuerySchema.safeParse({ active: '0' }).success).toBe(false);
    expect(programListQuerySchema.safeParse({ limit: 101 }).success).toBe(false);
    expect(programListQuerySchema.safeParse({ unscoped: true }).success).toBe(false);
  });
  it.each(Object.entries(ranksContracts))('%s declares its allowed and denied roles', (operation, contract) => {
    if (contract.permission.kind === 'public') {
      expect(operation).toBe('catalog');
      return;
    }
    const expected = ['promote', 'updatePromotion', 'bulkPromote', 'eligibility'].includes(operation)
      ? ['owner', 'admin', 'coach']
      : ['listPrograms', 'listRankSystems', 'listRanks', 'listPromotions'].includes(operation)
        ? ['owner', 'admin', 'coach', 'front_desk'] : ['owner', 'admin'];
    for (const role of staffRoles) expect(canStaff([role], contract.permission.capability)).toBe(expected.includes(role));
  });
});

describe('ranks response validation', () => {
  it('retains JSON validation under the shared OpenAPI annotation', () => {
    const config = promotionCriterionSchema.shape.config;
    expect(config.parse({ nested: [null, { count: 3, enabled: true }] })).toEqual({ nested: [null, { count: 3, enabled: true }] });
    expect(config.safeParse({ invalid: () => 1 }).success).toBe(false);
    expect(config.meta()).toEqual({ type: 'object', additionalProperties: {} });
  });
});
