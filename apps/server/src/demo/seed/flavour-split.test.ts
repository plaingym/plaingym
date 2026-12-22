// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import {
  attendances, auditEvents, classBookings, classCoverRequests, classPacks, classSessionPrograms, classSessions, classSessionTags, classTags,
  classTemplatePrograms, classTemplates, classTemplateTags, credentialRecords, credentialSettings, credentialTypeClassTags, credentialTypes, discounts, displayDocuments, displaySettings, gyms, householdUsers, households, installedPacks,
  invoiceLineItems, invoices, kioskDevices, leads, memberRanks, members, memberships, memberTagLinks, memberTags, paymentAttempts, paymentMethods,
  payments, plans, privateAvailabilityWindows, privateBookings, privateCreditEntries, privateInstructorRates, privateInstructors,
  privateLessonPackSales, privateLessonPacks, privateLessonTypes, programs, ranks, rankSystems, roundTimers, smsOutbox, staffProfiles, staffRoles,
  uuidv7, waiverSignatures, waiverTemplates, websiteDesigns, type Transaction,
} from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { TestClock } from '../../core/clock.js';
import { FakeUploads } from '../../infra/storage/index.js';
import { sandboxSettings } from '../config.js';
import { demoServiceFixture } from '../demo-service.test-helper.js';
import { baseEnv, pinKey } from './portal.fixture.test-helper.js';
import { createSeeds, runSeeds, type SeedStep } from './index.js';
import { flavour as bjj } from './flavours/bjj.js';
import { foundationSeed } from './foundation.js';
import { membersSeed } from './members.js';
import { billingSeed } from './billing.js';
import { waiversSeed } from './waivers.js';
import { matSeed } from './mat.js';
import { promotionCertificatesSeed } from './promotion-certificates.js';
import { portalSeed } from './portal.js';
import { attendanceYearSeed } from './attendance-year.js';
import { websiteSeed } from './website.js';
import { brandSeed } from './brand.js';
import { smsSeed } from './sms.js';
import { privatesSeed } from './privates.js';
import { coverSeed } from './cover.js';
import { privateBookingsSeed } from './private-bookings.js';
import { displaysSeed } from './displays.js';
import { credentialsSeed } from './credentials.js';
import { memberNotesSeed } from './member-notes.js';
import { websiteDesignSeed } from './website-design.js';
import { catalogExtrasSeed } from './catalog-extras.js';

const db = useTestDatabase();
const env = { ...baseEnv, DEMO_STRIPE_TEST_KEY: 'rk_test_SYNTHETIC', DEMO_STRIPE_WEBHOOK_SECRET: 'whsec_SYNTHETIC' };
type Fixture = Parameters<typeof demoServiceFixture>[1];
const sandboxes = (options: Pick<Fixture, 'seedPart' | 'seedSteps'> = {}) => demoServiceFixture(db, { env,
  clock: new TestClock('2026-10-26T12:00:00Z'), pinSecret: async () => pinKey, uploads: new Map<string, FakeUploads>(), ...options });
/** The steps in the order they ran before they were split into shared and flavour steps. */
const unsplit: NonNullable<Fixture['seedSteps']> = (options) => [foundationSeed(options), membersSeed(options), memberNotesSeed(options),
  billingSeed({ ...options, paymentsFor: options.billingPaymentsFor! }), waiversSeed(options),
  matSeed(options), promotionCertificatesSeed(options), portalSeed(options), attendanceYearSeed(options), websiteSeed(options), websiteDesignSeed(options), brandSeed(options), smsSeed(options), privatesSeed(options), coverSeed(options),
  privateBookingsSeed(options), credentialsSeed(options), displaysSeed(options), catalogExtrasSeed(options)];

/** Every gym-owned table the seed writes, read row by row. */
const tables: Readonly<Record<string, (tx: Transaction) => Promise<readonly object[]>>> = {
  households: tx => tx.select().from(households),
  // A member's `householdJoinedAt` is the database's own time of writing; their `createdAt` is the seed's clock.
  members: async tx => (await tx.select().from(members)).map(row => ({ ...row, householdJoinedAt: null })),
  householdUsers: tx => tx.select().from(householdUsers), memberTags: tx => tx.select().from(memberTags),
  memberTagLinks: tx => tx.select().from(memberTagLinks), staffRoles: tx => tx.select().from(staffRoles),
  staffProfiles: tx => tx.select().from(staffProfiles), installedPacks: tx => tx.select().from(installedPacks),
  rankSystems: tx => tx.select().from(rankSystems), programs: tx => tx.select().from(programs), ranks: tx => tx.select().from(ranks),
  memberRanks: tx => tx.select().from(memberRanks), classTags: tx => tx.select().from(classTags),
  classTemplates: tx => tx.select().from(classTemplates), classTemplatePrograms: tx => tx.select().from(classTemplatePrograms),
  classTemplateTags: tx => tx.select().from(classTemplateTags), classSessions: tx => tx.select().from(classSessions),
  classSessionPrograms: tx => tx.select().from(classSessionPrograms), classSessionTags: tx => tx.select().from(classSessionTags),
  classCoverRequests: tx => tx.select().from(classCoverRequests), attendances: tx => tx.select().from(attendances),
  classBookings: tx => tx.select().from(classBookings), plans: tx => tx.select().from(plans), memberships: tx => tx.select().from(memberships),
  invoices: tx => tx.select().from(invoices), invoiceLineItems: tx => tx.select().from(invoiceLineItems),
  paymentMethods: tx => tx.select().from(paymentMethods), paymentAttempts: tx => tx.select().from(paymentAttempts),
  payments: tx => tx.select().from(payments), classPacks: tx => tx.select().from(classPacks), discounts: tx => tx.select().from(discounts),
  privateLessonTypes: tx => tx.select().from(privateLessonTypes), privateInstructors: tx => tx.select().from(privateInstructors),
  privateInstructorRates: tx => tx.select().from(privateInstructorRates), privateAvailabilityWindows: tx => tx.select().from(privateAvailabilityWindows),
  privateBookings: tx => tx.select().from(privateBookings), privateLessonPacks: tx => tx.select().from(privateLessonPacks),
  privateLessonPackSales: tx => tx.select().from(privateLessonPackSales), privateCreditEntries: tx => tx.select().from(privateCreditEntries),
  waiverTemplates: tx => tx.select().from(waiverTemplates), waiverSignatures: tx => tx.select().from(waiverSignatures),
  displaySettings: tx => tx.select().from(displaySettings), displayDocuments: tx => tx.select().from(displayDocuments),
  roundTimers: tx => tx.select().from(roundTimers), smsOutbox: tx => tx.select().from(smsOutbox), kioskDevices: tx => tx.select().from(kioskDevices),
  leads: tx => tx.select().from(leads), websiteDesigns: tx => tx.select().from(websiteDesigns),
  credentialTypes: tx => tx.select().from(credentialTypes), credentialTypeClassTags: tx => tx.select().from(credentialTypeClassTags),
  credentialRecords: tx => tx.select().from(credentialRecords), credentialSettings: tx => tx.select().from(credentialSettings),
  // An audit row's `createdAt` is the database's own time of writing; its `occurredAt` is the seed's clock.
  auditEvents: async tx => (await tx.select().from(auditEvents)).map(row => ({ ...row, createdAt: null })),
};
const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
/** Values that differ between any two gyms whatever they hold: ids, slugs, and hashes and keys made with random salts or bytes. */
const random = /hash|token|secret|^pin|^code|^(qr|public)Key$|^slug$/i;
function normalized(value: unknown): unknown {
  if (typeof value === 'string') return value.replace(uuid, '<id>').replace(/\b(pm|cus|pi|ch|re|seti|evt)_[A-Za-z0-9]+/g, '$1_<id>');
  if (value instanceof Date || value === null || typeof value !== 'object') return value;
  if (value instanceof Uint8Array) return '<bytes>';
  if (Array.isArray(value)) return value.map(normalized);
  return Object.fromEntries(Object.entries(value).filter(([key]) => !random.test(key)).map(([key, item]) => [key, normalized(item)]));
}
/** The gym's seeded rows, each table's sorted so the order rows were written in doesn't matter, but their content does. */
async function snapshot(gymId: string) {
  return db.forGym(gymId, async (tx) => {
    const [gym] = await tx.select().from(gyms).where(eq(gyms.id, gymId));
    // The sandbox's own settings: its kind, expiry and reservation marker.
    const settings = Object.fromEntries(Object.entries(gym!.settings as object).filter(([key]) => key !== 'demo' && key !== 'bootstrapOwnerEmail'));
    const rows = new Map<string, readonly string[]>([['gym', [JSON.stringify(normalized({ ...gym, settings }))]]]);
    for (const [name, read] of Object.entries(tables)) rows.set(name, (await read(tx)).map((row) => JSON.stringify(normalized(row))).sort());
    return rows;
  });
}

describe('seeding the shared steps, then the flavour steps', { timeout: 180_000 }, () => {
  it('writes the same gym as one run and as the steps in their old order, and a sandbox with no flavour setting seeds as the default', async () => {
    const whole = sandboxes(), split = sandboxes({ seedPart: 'shared' }), old = sandboxes({ seedSteps: unsplit });
    const one = await whole.service.create(), two = await split.service.create(), three = await old.service.create();
    const shared = await snapshot(two.gymId);
    expect(shared.get('programs')).toEqual([]);
    expect(shared.get('staffProfiles')).toEqual([]);
    expect(shared.get('members')!.length).toBeGreaterThan(0);
    await split.seed({ gymId: two.gymId, timezone: 'UTC', enabledModules: new Set() }, undefined, { part: 'flavour' });

    const [first, second, third] = [await snapshot(one.gymId), await snapshot(two.gymId), await snapshot(three.gymId)];
    // In the old order the website step changed the gym's country and details before the texts step turned member texts
    // on, so the whole-gym snapshots those changes' audit rows hold differ (texts off, a lower revision); every row else is the same.
    const wholeGym = ['settings.language.updated', 'settings.general.updated', 'settings.display_background.updated'];
    const unsnapshotted = (rows: readonly string[] | undefined) => rows?.map((row) => {
      const event = JSON.parse(row) as { action: string };
      return wholeGym.includes(event.action) ? JSON.stringify({ ...event, before: null, after: null }) : row;
    }).sort();
    for (const [name, rows] of first) {
      expect(second.get(name), name).toEqual(rows);
      if (name === 'auditEvents') expect(unsnapshotted(third.get(name)), name).toEqual(unsnapshotted(rows));
      else expect(third.get(name), name).toEqual(rows);
    }
    // Nothing named a flavour: the sandbox is the default, today's academy.
    const [gym] = await db.forGym(one.gymId, (tx) => tx.select().from(gyms));
    expect(sandboxSettings(gym!.settings)?.flavour).toBeUndefined();
    expect(gym!.name).toBe(bjj.gymName);
    expect(first.get('programs')!.some((row) => row.includes(`"name":"${bjj.programs.adult}"`))).toBe(true);
    // Each half logged its own steps.
    const steps = (seedPart: 'shared' | 'flavour') => createSeeds({ uploadsFor: async () => { throw new Error('unused'); } })
      .filter((step) => step.kind === seedPart).map((step) => step.id);
    const logged = split.log.mock.calls.map(([line]) => JSON.parse(line as string) as { event: string; gymId: string; step?: string })
      .filter((entry) => entry.event === 'demo.seed_completed' && entry.gymId === two.gymId).map((entry) => entry.step);
    expect(logged).toEqual([...steps('shared'), ...steps('flavour')]);
  });

  it('records a named flavour, refuses an unknown one, and a replacement keeps the flavour of the gym it replaces', async () => {
    const f = sandboxes();
    const named = await f.service.reserve('pool', undefined, 'bjj');
    const [row] = await db.forGym(named.gymId, (tx) => tx.select().from(gyms));
    expect(sandboxSettings(row!.settings)).toMatchObject({ kind: 'pool', flavour: 'bjj' });
    expect(row!.name).toBe(bjj.gymName);
    await expect(f.service.reserve('pool', undefined, 'curling')).rejects.toMatchObject({ code: 'invalid_request' });
    const replacement = await f.service.reserve('pool', { gymId: named.gymId, demo: sandboxSettings(row!.settings)! });
    const [copy] = await db.forGym(replacement.gymId, (tx) => tx.select().from(gyms));
    expect(sandboxSettings(copy!.settings)).toMatchObject({ flavour: 'bjj', replacementFor: named.gymId });
    // A gym whose settings name a flavour no longer known isn't seeded.
    await db.forGym(named.gymId, (tx) => tx.update(gyms).set({ settings: { ...(row!.settings as object),
      demo: { ...sandboxSettings(row!.settings), flavour: 'curling' } } }).where(eq(gyms.id, named.gymId)));
    await expect(f.service.prepare(named.gymId)).rejects.toMatchObject({ code: 'invalid_request' });
  });

  it('refuses to split a run that holds a step that is neither shared nor flavour', async () => {
    const step: SeedStep = { id: 'unmarked', async run() { throw new Error('must not run'); } };
    for (const part of ['shared', 'flavour'] as const)
      await expect(runSeeds({ gymId: uuidv7(), timezone: 'UTC', enabledModules: new Set() }, [step], { part, log: () => {} }))
        .rejects.toThrow('Seed step unmarked is neither shared nor flavour');
  });
});
