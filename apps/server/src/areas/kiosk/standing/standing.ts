// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq, inArray } from 'drizzle-orm';
import { forGym, members, waiverSignatures, waiverTemplates } from '@plaingym/db';
import type { KioskStandingCheck, StandingContext } from '../../../core/interfaces/extensions.js';
import { portalMayBook } from '../../bookings/bookings.rules.js';
import { checkinRefusals } from '../../credentials/checkin.js';

/** The portal's booking rule decides check-in too: a bookable status, or a prospect holding a usable class credit.
 * Frozen and cancelled members see the front desk. */
export function inactiveStanding(scope: typeof forGym = forGym): KioskStandingCheck {
  return { id: 'inactive', async check(context) {
    const allowed = await scope(context.gymId, async (tx) => {
      const [row] = await tx.select({ status: members.status, anonymizedAt: members.anonymizedAt })
        .from(members).where(eq(members.id, context.memberId));
      if (!row || row.anonymizedAt) return false;
      return portalMayBook(tx, { id: context.memberId, status: row.status }, context.clock.now());
    });
    return allowed ? { status: 'ok' } : { status: 'front_desk', reasonCode: 'inactive' };
  } };
}
/** Every current waiver (each family's latest version, unless that version is retired) must be signed.
 * Agreements belong to memberships and are checked by billing. */
export function waiverStanding(scope: typeof forGym = forGym): KioskStandingCheck {
  return { id: 'missing_waiver', async check(context) {
    const missing = await scope(context.gymId, async (tx) => {
      const templates = await tx.select({ id: waiverTemplates.id, name: waiverTemplates.name, version: waiverTemplates.version, retiredAt: waiverTemplates.retiredAt })
        .from(waiverTemplates).where(eq(waiverTemplates.kind, 'waiver'));
      const latest = new Map<string, (typeof templates)[number]>();
      for (const template of templates) if ((latest.get(template.name)?.version ?? 0) < template.version) latest.set(template.name, template);
      const required = [...latest.values()].filter((template) => !template.retiredAt).map((template) => template.id);
      if (!required.length) return false;
      const signed = await tx.select({ templateId: waiverSignatures.templateId }).from(waiverSignatures)
        .where(and(eq(waiverSignatures.memberId, context.memberId), inArray(waiverSignatures.templateId, required)));
      return new Set(signed.map((row) => row.templateId)).size < required.length;
    });
    return missing ? { status: 'front_desk', reasonCode: 'missing_waiver' } : { status: 'ok' };
  } };
}
/**
 * Every credential the gym requires to check in must be held, or the member still within its grace period, judged on
 * the gym's day. The reason names no type: the staff standing read adds which (`refusedCredentialNames`).
 */
export function credentialStanding(scope: typeof forGym = forGym): KioskStandingCheck {
  return { id: 'credential', async check(context) {
    const refused = await scope(context.gymId, (tx) => checkinRefusals(tx, { gymId: context.gymId, memberId: context.memberId, at: context.clock.now() }));
    return refused.length ? { status: 'front_desk', reasonCode: 'credential' } : { status: 'ok' };
  } };
}
/** For staff only: the names of the required types refusing the member's check-in now, a restricted one only when
 * `restricted` (the caller holds `credentials.restricted`). */
export async function refusedCredentialNames(scope: typeof forGym, context: StandingContext, restricted: boolean): Promise<string[]> {
  const refused = await scope(context.gymId, (tx) => checkinRefusals(tx, { gymId: context.gymId, memberId: context.memberId, at: context.clock.now() }));
  return refused.filter((item) => restricted || !item.restricted).map((item) => item.typeName);
}

export interface MemberStanding { readonly status: 'ok' | 'front_desk'; readonly reasons: readonly string[]; }
/** Runs every standing check; any failure sends the member to the front desk. Reasons are for staff only. */
export function createStandingChecks(checks: readonly KioskStandingCheck[]) {
  return {
    async evaluate(context: StandingContext): Promise<MemberStanding> {
      // Provider failures must not disclose their messages or allow an unchecked visit.
      const results = await Promise.all(checks.map(async (check) => {
        try { return await check.check(context); }
        catch { return { status: 'front_desk', reasonCode: 'unavailable' } as const; }
      }));
      const reasons = results.flatMap((result) => result.status === 'front_desk' ? [result.reasonCode] : []);
      return { status: reasons.length ? 'front_desk' : 'ok', reasons };
    },
  };
}
export type StandingChecks = ReturnType<typeof createStandingChecks>;
