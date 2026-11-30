// SPDX-License-Identifier: AGPL-3.0-only
import { eq } from 'drizzle-orm';
import { attendances, classBookings, classSessions, gyms, households, invoices, memberRanks, members, memberships, paymentMethods,
  privateLessonPackSales, waiverSignatures } from '@plaingym/db';
import { TestClock } from '../../core/clock.js';
import { FakeUploads } from '../../infra/storage/index.js';
import { demoServiceFixture } from '../demo-service.test-helper.js';
import { demoStudent } from './portal.js';
import { useSeededDatabase, type TestDatabase } from './seeded-database.test-helper.js';

export const pinKey = new Uint8Array(32).fill(7);
export const baseEnv = { DEMO_MODE: 'true', TENANCY: 'multi', DEMO_DOMAIN: 'demo.example.test',
  APP_ENCRYPTION_KEY: 'cd'.repeat(32), AUTH_SECRET: 'demo-portal-seed-secret-with-more-than-32-characters', AUTH_PASSWORD_LOGIN: 'off' };

// Monday noon: the next Competition Training (Tuesday) is cancelled by the mat seed, so Thursday's holds the waitlist.
export function portalFixture(db: TestDatabase, configured: boolean, clock = new TestClock('2026-10-26T12:00:00Z'), uploads = new Map<string, FakeUploads>()) {
  const env = { ...baseEnv, ...(configured ? { DEMO_STRIPE_TEST_KEY: 'rk_test_SYNTHETIC', DEMO_STRIPE_WEBHOOK_SECRET: 'whsec_SYNTHETIC' } : {}) };
  return demoServiceFixture(db, { env, clock, pinSecret: async () => pinKey, uploads });
}
/**
 * One sandbox, created without the shared test account, that every test of the file starts from in its own copy of
 * the database (`useSeededDatabase`). The sandbox's uploads live in memory, so `fixture` shares them (the seeds only
 * write them once, and no test changes them).
 */
export function useUnconfiguredSandbox() {
  const uploads = new Map<string, FakeUploads>();
  const db = useSeededDatabase(async database => {
    const { gymId } = await portalFixture(database, false, undefined, uploads).service.create();
    return { gymId };
  });
  const fixture = (configured: boolean, clock?: Parameters<typeof portalFixture>[2]) => portalFixture(db, configured, clock, uploads);
  return { db, fixture };
}
export async function studentRows(db: TestDatabase, gymId: string) {
  return db.forGym(gymId, async tx => {
    const [home] = await tx.select().from(households).where(eq(households.name, demoStudent.household));
    const [member] = await tx.select().from(members).where(eq(members.householdId, home!.id));
    const bookings = await tx.select({ booking: classBookings, session: classSessions }).from(classBookings)
      .innerJoin(classSessions, eq(classBookings.sessionId, classSessions.id)).where(eq(classBookings.memberId, member!.id));
    return { home: home!, member: member!, bookings,
      visits: await tx.select().from(attendances).where(eq(attendances.memberId, member!.id)),
      promotions: await tx.select().from(memberRanks).where(eq(memberRanks.memberId, member!.id)),
      signatures: await tx.select().from(waiverSignatures).where(eq(waiverSignatures.memberId, member!.id)),
      // The portal seed's own invoices: the private lesson pack the private lesson seed sells the student is left out.
      invoices: (await tx.select({ invoice: invoices, sale: privateLessonPackSales.id }).from(invoices)
        .leftJoin(privateLessonPackSales, eq(privateLessonPackSales.invoiceId, invoices.id))
        .where(eq(invoices.householdId, home!.id))).filter(row => row.sale === null).map(row => row.invoice),
      cards: await tx.select().from(paymentMethods).where(eq(paymentMethods.householdId, home!.id)),
      memberships: await tx.select().from(memberships).where(eq(memberships.householdId, home!.id)),
      gym: (await tx.select().from(gyms))[0]! };
  });
}
