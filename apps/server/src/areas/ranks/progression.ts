// SPDX-License-Identifier: AGPL-3.0-only
/** One promotion with its rank's position in the rank-system ordering. */
export interface RankedPromotion {
  readonly rankId: string; readonly subRank: number; readonly position: number;
  readonly promotedAt: Date; readonly createdAt: Date; readonly id: string;
}
export interface RankStep { readonly id: string; readonly position: number; readonly subRanks: readonly unknown[] }

/** Latest first: the order staff eligibility and the portal both use to find a member's current rank. */
export function promotionOrder(a: RankedPromotion, b: RankedPromotion) {
  return b.promotedAt.getTime() - a.promotedAt.getTime() || b.position - a.position || b.subRank - a.subRank
    || b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
}
/**
 * The highest of a member's promotions on one rank system, across every program on it: rank position, then
 * sub-rank, then the earliest promotion time (when they first held it), then ID, so the pick never depends on input order.
 */
export function highestHeld<T extends RankedPromotion>(entries: readonly T[]): T | undefined {
  return [...entries].sort((a, b) => b.position - a.position || b.subRank - a.subRank
    || a.promotedAt.getTime() - b.promotedAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0];
}
/** The higher of a program's own current rank and the highest held on its rank system; the program's own wins a tie. */
export function higherHeld<T extends Pick<RankedPromotion, 'rankId' | 'subRank' | 'position'>>(own: T | undefined, system: T | undefined) {
  if (!own || !system) return own ?? system;
  const above = system.position > own.position || (system.position === own.position && system.rankId === own.rankId && system.subRank > own.subRank);
  return above ? system : own;
}
/** A member can still receive a rank unless they hold a later rank or this rank's last sub-rank. */
export function canReceive(previous: Pick<RankedPromotion, 'rankId' | 'subRank' | 'position'> | undefined, target: RankStep) {
  return !previous || !(previous.position > target.position
    || (previous.rankId === target.id && previous.subRank >= target.subRanks.length));
}
/** The sub-rank a promotion to this rank would award. */
export function nextSubRank(previous: Pick<RankedPromotion, 'rankId' | 'subRank'> | undefined, target: Pick<RankStep, 'id'>) {
  return previous?.rankId === target.id ? previous.subRank + 1 : 0;
}
/** The first step the member can still receive, in rank-system order; the current rank's next sub-rank comes first. */
export function nextPromotion<T extends RankStep>(previous: Pick<RankedPromotion, 'rankId' | 'subRank' | 'position'> | undefined, ranks: readonly T[]) {
  const ordered = [...ranks].sort((a, b) => a.position - b.position
    || Number(b.id === previous?.rankId) - Number(a.id === previous?.rankId) || a.id.localeCompare(b.id));
  const rank = ordered.find(item => canReceive(previous, item));
  return rank ? { rank, subRank: nextSubRank(previous, rank) } : null;
}
