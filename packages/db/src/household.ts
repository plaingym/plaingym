// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, count, desc, eq, gt, gte, inArray, isNotNull, isNull, lt, min, ne, or, sql, sum, type SQL } from 'drizzle-orm';
import { alias, type AnyPgColumn, type PgTable } from 'drizzle-orm/pg-core';
import type { Transaction } from './client.js';
import { writeAudit } from './audit.js';
import {
  attendances, auditEvents, classBookings, classSessions, classSessionPrograms, classSessionTags, householdUsers, households, invoiceLineItems, invoices,
  announcementOptOuts, classCreditEntries, invoicePaymentIntents, leads, memberRanks, members, memberships, paymentMethods, payments, refunds, signedLinks, smsOptedOutNumbers, waiverSignatures, waiverTemplates,
  privateBookings, privateCreditEntries, privateInstructors, privateLessonPackSales, privateLessonTypes, programs, staffProfiles,
  credentialRecords, credentialTypes,
} from './schema/index.js';

/** A credential type as a household submission checks it. */
export type HouseholdCredentialType = typeof credentialTypes.$inferSelect;
/** A household's own submission: one granted member, one type, the fields the holder typed and the stored file's key. */
export interface HouseholdCredentialSubmission {
  readonly id: string; readonly memberId: string; readonly typeId: string; readonly number: string | null;
  readonly issuedOn: string | null; readonly expiresOn: string | null; readonly proofKey: string | null; readonly now: Date;
  /** The gym's calendar day, to tell whether a linked staff profile holds the type. */
  readonly today: string;
}

/** User identity or a verified link ID comes from request context. now is supplied by the request clock. */
export type HouseholdScope =
  | { kind: 'user'; gymId: string; householdId: string; userId: string }
  | { kind: 'signed_link'; gymId: string; linkId: string; now: Date };

type Resources = { kind: 'all' } | { kind: 'one'; id: string } | { kind: 'none' };
interface HouseholdGrant {
  gymId: string;
  householdId: string;
  members: Resources;
  invoices: Resources;
  cards: boolean;
  householdProfile: boolean;
  memberActivity: boolean;
  waiverTemplates: boolean;
  /** Emergency contacts and the lead's language: logged-in household users only, never signed links. */
  contacts: boolean;
  announcementMemberId: string | null;
}
const all = { kind: 'all' } as const;
const none = { kind: 'none' } as const;

const denialMessages = { household_access_denied: 'Household access denied', payer_access_required: 'Payer access required' } as const;
export type HouseholdDenialCode = keyof typeof denialMessages;
/** A refused household read. Callers map `code` to a status; the message is for logs and may change. */
export class HouseholdAccessError extends Error {
  constructor(readonly code: HouseholdDenialCode, message: string = denialMessages[code]) {
    super(message);
    this.name = 'HouseholdAccessError';
  }
}
/** One page of a household list: the rows it shows and the total of the whole list. */
export interface HouseholdPage { readonly limit: number; readonly offset: number }
/** The attendance filters the gym's and a household's reads share. */
export interface AttendanceRowFilter {
  memberId?: string | undefined; programId?: string | undefined; tagId?: string | undefined;
  /** Inclusive lower bound, exclusive upper bound. */
  since?: Date | undefined; until?: Date | undefined;
}
export type HouseholdAttendanceFilter = AttendanceRowFilter;
/**
 * One gym's attendance rows matching these filters. The gym's lists and totals and a household's reads both use it,
 * so their totals agree; each caller adds its own scope (a household adds its visible members).
 * Only session metadata is read for the program and tag filters, never other attendance rows.
 */
export function attendanceFilterPredicate(tx: Transaction, gymId: string, filter: AttendanceRowFilter) {
  return and(
    eq(attendances.gymId, gymId),
    filter.memberId ? eq(attendances.memberId, filter.memberId) : undefined,
    filter.since ? gte(attendances.occurredAt, filter.since) : undefined,
    filter.until ? lt(attendances.occurredAt, filter.until) : undefined,
    filter.programId ? or(eq(attendances.programId, filter.programId), inArray(attendances.sessionId,
      tx.select({ id: classSessionPrograms.sessionId }).from(classSessionPrograms).where(and(
        eq(classSessionPrograms.gymId, gymId), eq(classSessionPrograms.programId, filter.programId),
      )))) : undefined,
    filter.tagId ? inArray(attendances.sessionId,
      tx.select({ id: classSessionTags.sessionId }).from(classSessionTags).where(and(
        eq(classSessionTags.gymId, gymId), eq(classSessionTags.tagId, filter.tagId),
      ))) : undefined,
  );
}

/**
 * Whether the private lesson pack sale `saleId` stands refunded in full, in SQL: the rule of `refundedInFull`
 * (apps/server/src/areas/billing/sale-invoices.ts), which packages/db can't import. While no invoice collects the sale's
 * money again (void ones aside), the status of the sale's own invoice says so. With one, refunds must have returned the
 * whole price and the gym must hold nothing of any payment of the sale's invoices. A payment staff recorded from a Checkout
 * that didn't match counts as `unrefundable` and `chargedAmounts` there count it.
 */
function packSaleRefundedInFull(gymId: string, saleId: AnyPgColumn) {
  return sql`exists (select 1 from ${privateLessonPackSales} s
    inner join ${invoices} sold on sold.gym_id = s.gym_id and sold.id = s.invoice_id
    where s.gym_id = ${gymId} and s.id = ${saleId} and (
      select case when count(*) = 1 then sold.status = 'refunded'
        else sum(held.returned) >= sold.amount_cents - sum(held.not_charged)
          and sum(held.charged) - sum(held.returned) - sum(sale.reversed_cents) <= 0 end
      from (select sold.id, sold.reversed_cents
        union all select again.id, again.reversed_cents from ${invoices} again
          where again.gym_id = sold.gym_id and again.collects_invoice_id = sold.id and again.status <> 'void') sale
      cross join lateral (
        select coalesce(sum(back.cents), 0) as returned,
          coalesce(sum(case when v.reported_currency = p.currency then greatest(0, p.amount_cents - v.reported_amount_cents) else 0 end), 0)
            as not_charged,
          coalesce(sum(case when v.id is null then p.amount_cents
            when v.reported_currency = p.currency then least(p.amount_cents, v.reported_amount_cents)
            when v.refund_reported_at is null then p.amount_cents else 0 end), 0) as charged
        from ${payments} p
        left join ${invoicePaymentIntents} v on v.gym_id = p.gym_id and v.invoice_id = p.invoice_id
          and v.payment_intent_id = p.payment_intent_id and v.review_reason = 'checkout_refused' and v.resolved_code = 'recorded'
        cross join lateral (select coalesce(sum(r.amount_cents), 0) as cents from ${refunds} r
          where r.gym_id = p.gym_id and r.payment_id = p.id and r.status = 'succeeded') back
        where p.gym_id = ${gymId} and p.invoice_id = sale.id and p.accepted
      ) held
    ))`;
}

function requireAccess(allowed: boolean, code: HouseholdDenialCode = 'household_access_denied'): asserts allowed {
  if (!allowed) throw new HouseholdAccessError(code);
}
async function countRows(tx: Transaction, table: PgTable, where: SQL | undefined) {
  const [total] = await tx.select({ value: count() }).from(table).where(where);
  return total!.value;
}
function resourcePredicate(column: AnyPgColumn, resources: Resources) {
  switch (resources.kind) {
    case 'all': return undefined;
    case 'one': return eq(column, resources.id);
    case 'none': return sql`false`;
  }
}
async function resolveGrant(tx: Transaction, scope: HouseholdScope): Promise<HouseholdGrant> {
  if (scope.kind === 'user') {
    const [link] = await tx.select().from(householdUsers).where(and(
      eq(householdUsers.gymId, scope.gymId), eq(householdUsers.householdId, scope.householdId),
      eq(householdUsers.userId, scope.userId),
    ));
    requireAccess(!!link);
    const payer = link.scope === 'payer';
    requireAccess(payer || (link.scope === 'member' && link.memberId !== null));
    return {
      gymId: scope.gymId, householdId: link.householdId,
      members: payer ? all : { kind: 'one', id: link.memberId! },
      invoices: payer ? all : none, cards: payer, householdProfile: payer,
      memberActivity: true, waiverTemplates: true, contacts: true, announcementMemberId: null,
    };
  }

  const [link] = await tx.select().from(signedLinks).where(and(
    eq(signedLinks.gymId, scope.gymId), eq(signedLinks.id, scope.linkId),
  ));
  requireAccess(!!link && link.revokedAt === null && link.usedAt === null && link.expiresAt > scope.now);
  const grant: HouseholdGrant = {
    gymId: link.gymId, householdId: link.householdId,
    members: none, invoices: none, cards: false, householdProfile: false,
    memberActivity: false, waiverTemplates: false, contacts: false, announcementMemberId: null,
  };
  switch (link.purpose) {
    case 'unsubscribe':
      requireAccess(link.memberId !== null);
      return { ...grant, announcementMemberId: link.memberId };
    case 'pay_invoice':
      requireAccess(link.invoiceId !== null);
      return { ...grant, invoices: { kind: 'one', id: link.invoiceId } };
    case 'update_card':
      return { ...grant, cards: true };
    case 'sign_waiver':
      requireAccess(link.memberId !== null);
      return { ...grant, members: { kind: 'one', id: link.memberId }, waiverTemplates: true };
    case 'onboarding':
      return { ...grant, members: all, cards: true, waiverTemplates: true };
    default:
      throw new HouseholdAccessError('household_access_denied');
  }
}

export async function householdQueries(tx: Transaction, scope: HouseholdScope) {
  const grant = await resolveGrant(tx, scope);
  const memberPredicate = and(
    eq(members.gymId, grant.gymId), eq(members.householdId, grant.householdId),
    resourcePredicate(members.id, grant.members),
  );
  const invoicePredicate = and(
    eq(invoices.gymId, grant.gymId), eq(invoices.householdId, grant.householdId),
    resourcePredicate(invoices.id, grant.invoices),
  );
  const memberIds = tx.select({ id: members.id }).from(members).where(memberPredicate);
  // One projection for list and detail; medical notes and the check-in hash stay staff-only.
  const memberFields = {
    id: members.id, firstName: members.firstName, lastName: members.lastName,
    dateOfBirth: members.dateOfBirth, status: members.status, photoKey: members.photoKey,
    email: members.email, phone: members.phone, checkinCodeVersion: members.checkinCodeVersion,
    phoneE164: members.phoneE164, smsNoticesConsentAt: members.smsNoticesConsentAt, smsNoticesConsentSource: members.smsNoticesConsentSource,
    smsAnnouncementsConsentAt: members.smsAnnouncementsConsentAt, smsAnnouncementsConsentSource: members.smsAnnouncementsConsentSource,
    leaderboardHidden: members.leaderboardHidden, leaderboardPhoto: members.leaderboardPhoto, language: members.language,
    revision: members.revision, createdAt: members.createdAt,
    ...(grant.contacts ? { emergencyContacts: members.emergencyContacts, leadLanguage: leads.language } : {}),
  };
  /** Each member's own lead (at most one), for the language it chose on a public form; none once the member is erased. */
  const ownLead = and(eq(leads.gymId, members.gymId), eq(leads.memberId, members.id), isNull(members.anonymizedAt));
  const waiverFields = {
    id: waiverSignatures.id, memberId: waiverSignatures.memberId, templateId: waiverSignatures.templateId,
    snapshot: waiverSignatures.snapshot, snapshotHash: waiverSignatures.snapshotHash,
    signatureImageKey: waiverSignatures.signatureImageKey, signatureImageHash: waiverSignatures.signatureImageHash,
    signedAt: waiverSignatures.signedAt,
  };
  const bookingPredicate = (...rest: (SQL | undefined)[]) => and(eq(classBookings.gymId, grant.gymId), inArray(classBookings.memberId, memberIds), ...rest);
  const attendancePredicate = (filter: AttendanceRowFilter) => and(
    attendanceFilterPredicate(tx, grant.gymId, filter), inArray(attendances.memberId, memberIds),
  );
  const membershipPredicate = (memberId: string) => and(eq(memberships.gymId, grant.gymId),
    inArray(memberships.memberId, memberIds), eq(memberships.memberId, memberId));
  const signaturePredicate = (requested: readonly string[], templateIds?: readonly string[]) => and(eq(waiverSignatures.gymId, grant.gymId),
    inArray(waiverSignatures.memberId, memberIds), inArray(waiverSignatures.memberId, [...requested]),
    templateIds ? inArray(waiverSignatures.templateId, [...templateIds]) : undefined);
  const privateBookingPredicate = (requested: readonly string[], ...rest: (SQL | undefined)[]) => and(eq(privateBookings.gymId, grant.gymId),
    inArray(privateBookings.memberId, memberIds), inArray(privateBookings.memberId, [...requested]), ...rest);
  /** Whether a pending record of the type waits on this granted member or on a staff profile linked to it. */
  const credentialWaitingFor = async (memberId: string, typeId: string) => {
    const linkedProfiles = tx.select({ id: staffProfiles.id }).from(staffProfiles).where(and(eq(staffProfiles.gymId, grant.gymId),
      eq(staffProfiles.memberId, memberId), inArray(staffProfiles.memberId, memberIds)));
    const [waiting] = await tx.select({ id: credentialRecords.id }).from(credentialRecords).where(and(eq(credentialRecords.gymId, grant.gymId),
      eq(credentialRecords.typeId, typeId), eq(credentialRecords.status, 'pending'),
      or(and(eq(credentialRecords.memberId, memberId), inArray(credentialRecords.memberId, memberIds)),
        inArray(credentialRecords.staffProfileId, linkedProfiles)))).limit(1);
    return !!waiting;
  };
  const credentialTypeRows = () => tx.select({ id: credentialTypes.id, name: credentialTypes.name, holders: credentialTypes.holders,
    hasNumber: credentialTypes.hasNumber, expires: credentialTypes.expires, validityMonths: credentialTypes.validityMonths,
    allowsProof: credentialTypes.allowsProof, allowsSelfSubmission: credentialTypes.allowsSelfSubmission,
    reminderDays: credentialTypes.reminderDays, archivedAt: credentialTypes.archivedAt }).from(credentialTypes)
    .where(and(eq(credentialTypes.gymId, grant.gymId), eq(credentialTypes.restricted, false)))
    .orderBy(asc(credentialTypes.name), asc(credentialTypes.id));
  /**
   * Which granted member and non-restricted type pairs a linked staff profile holds today: an approved record that hasn't
   * expired on `today` (a type that doesn't expire ignores a kept date). Each pair says only whether every such record
   * is expiring (its date within the type's window of `today`, the longest reminder day or 30, as the credentials
   * area judges it); a pair with one record outside the window, or without a date, is not. Never the record, its dates
   * or the profile; `only` narrows them to one member and type.
   */
  const credentialsHeldOnLinkedProfile = async (today: string, only?: { memberId: string; typeId: string }) => {
    const expiring = sql<boolean>`(${credentialTypes.expires} and ${credentialRecords.expiresOn} is not null
      and ${credentialRecords.expiresOn} <= ${today}::date + coalesce((select max(day) from unnest(${credentialTypes.reminderDays}) as day), 30))`;
    const rows = await tx.selectDistinct({ memberId: staffProfiles.memberId, typeId: credentialRecords.typeId, expiring }).from(credentialRecords)
      .innerJoin(staffProfiles, and(eq(staffProfiles.gymId, credentialRecords.gymId), eq(staffProfiles.id, credentialRecords.staffProfileId)))
      .innerJoin(credentialTypes, and(eq(credentialTypes.gymId, credentialRecords.gymId), eq(credentialTypes.id, credentialRecords.typeId)))
      .where(and(eq(credentialRecords.gymId, grant.gymId), eq(credentialRecords.status, 'current'), eq(credentialTypes.restricted, false),
        or(eq(credentialTypes.expires, false), isNull(credentialRecords.expiresOn), gte(credentialRecords.expiresOn, today)),
        inArray(staffProfiles.memberId, memberIds),
        ...(only ? [eq(staffProfiles.memberId, only.memberId), eq(credentialRecords.typeId, only.typeId)] : [])))
      .orderBy(asc(staffProfiles.memberId), asc(credentialRecords.typeId));
    const pairs = new Map<string, { memberId: string; typeId: string; expiring: boolean }>();
    for (const row of rows) {
      if (!row.memberId) continue;
      const key = `${row.memberId}/${row.typeId}`, known = pairs.get(key);
      pairs.set(key, { memberId: row.memberId, typeId: row.typeId, expiring: row.expiring && (known?.expiring ?? true) });
    }
    return [...pairs.values()];
  };
  /**
   * A household's private lesson rows: the price and how it was paid only for the household that paid, and the invoice,
   * the payer's, only for a payer login of that household. `paidHere` says whether this household paid. `creditExpiresAt`
   * is when the pack lot of the credit the booking spent expires, only for the household that paid (null otherwise, and
   * for a lot that never expires or a booking that spent no credit). `creditReturnWithheld` and `creditSaleRefunded` are
   * false unless this household paid: whether a cancellation kept the credit because the lot's sale stood refunded (a
   * `privates.credits.return_withheld` audit names the booking), and whether that sale stands refunded now for a booking
   * not cancelled (more `reverse` than `reinstate` entries, or refunded in full: `packSaleRefundedInFull`).
   */
  function privateBookingRows(where: SQL | undefined) {
    const paidHere = sql`${privateBookings.householdId} = ${grant.householdId}`;
    const invoiceId = grant.invoices.kind === 'all'
      ? sql<string | null>`case when ${paidHere} then ${privateBookings.invoiceId} end`
      : sql<string | null>`null::uuid`;
    const creditUse = alias(privateCreditEntries, 'private_credit_use'), creditLot = alias(privateCreditEntries, 'private_credit_lot');
    // The audit action privateCreditReturnWithheld (apps/server/src/areas/privates/credits.ts) writes; packages/db can't import the server.
    const returnWithheld = 'privates.credits.return_withheld';
    const creditReturnWithheld = sql<boolean>`coalesce(${paidHere} and ${privateBookings.status} = 'cancelled'
      and ${privateBookings.cancelReturned} = false and exists (select 1 from ${auditEvents} where ${auditEvents.gymId} = ${grant.gymId}
        and ${auditEvents.action} = ${returnWithheld} and ${auditEvents.targetId} = ${privateBookings.id}), false)`;
    const creditSaleRefunded = sql<boolean>`coalesce(${paidHere} and ${privateBookings.payment} = 'credit'
      and ${privateBookings.status} <> 'cancelled' and ${creditLot.saleId} is not null and (
        (select count(*) filter (where ${privateCreditEntries.kind} = 'reverse') > count(*) filter (where ${privateCreditEntries.kind} = 'reinstate')
          from ${privateCreditEntries} where ${privateCreditEntries.gymId} = ${grant.gymId} and ${privateCreditEntries.saleId} = ${creditLot.saleId}
            and ${privateCreditEntries.kind} in ('reverse', 'reinstate'))
        or ${packSaleRefundedInFull(grant.gymId, creditLot.saleId)}), false)`;
    return tx.select({
      id: privateBookings.id, memberId: privateBookings.memberId, memberFirstName: members.firstName, memberLastName: members.lastName,
      instructorId: privateBookings.instructorId, instructorDisplayName: staffProfiles.displayName,
      lessonTypeId: privateBookings.lessonTypeId, lessonTypeName: privateLessonTypes.name,
      startsAt: privateBookings.startsAt, endsAt: privateBookings.endsAt, status: privateBookings.status,
      payment: sql<string | null>`case when ${paidHere} then ${privateBookings.payment} end`.as('payment'),
      amountCents: sql<number | null>`case when ${paidHere} then ${privateBookings.amountCents} end`.mapWith(Number).as('amount_cents'),
      currency: sql<string | null>`case when ${paidHere} then ${privateBookings.currency} end`.as('currency'),
      invoiceId: invoiceId.as('invoice_id'),
      holdExpiresAt: privateBookings.holdExpiresAt, ruleCutoffHours: privateBookings.ruleCutoffHours,
      ruleLateCancelKeeps: privateBookings.ruleLateCancelKeeps, cancelledByKind: privateBookings.cancelledByKind,
      cancelReturned: privateBookings.cancelReturned, revision: privateBookings.revision, cancelledAt: privateBookings.cancelledAt,
      paidHere: sql<boolean>`${paidHere}`.as('paid_here'),
      creditExpiresAt: sql<Date | null>`case when ${paidHere} then ${creditLot.expiresAt} end`
        .mapWith(privateCreditEntries.expiresAt).as('credit_expires_at'),
      creditReturnWithheld: creditReturnWithheld.as('credit_return_withheld'),
      creditSaleRefunded: creditSaleRefunded.as('credit_sale_refunded'),
    }).from(privateBookings)
      .innerJoin(members, and(eq(members.gymId, privateBookings.gymId), eq(members.id, privateBookings.memberId)))
      .innerJoin(privateInstructors, and(eq(privateInstructors.gymId, privateBookings.gymId), eq(privateInstructors.id, privateBookings.instructorId)))
      .innerJoin(staffProfiles, and(eq(staffProfiles.gymId, privateInstructors.gymId), eq(staffProfiles.id, privateInstructors.staffProfileId)))
      .innerJoin(privateLessonTypes, and(eq(privateLessonTypes.gymId, privateBookings.gymId), eq(privateLessonTypes.id, privateBookings.lessonTypeId)))
      .leftJoin(creditUse, and(eq(creditUse.gymId, privateBookings.gymId), eq(creditUse.memberId, privateBookings.memberId),
        eq(creditUse.bookingId, privateBookings.id), eq(creditUse.kind, 'use')))
      .leftJoin(creditLot, and(eq(creditLot.gymId, creditUse.gymId), eq(creditLot.memberId, creditUse.memberId),
        eq(creditLot.id, creditUse.lotId), isNull(creditLot.lotId)))
      .where(where);
  }
  const withPrivateCutoff = <Row extends { startsAt: Date; ruleCutoffHours: number }>(row: Row) =>
    ({ ...row, cutoffAt: new Date(row.startsAt.getTime() - row.ruleCutoffHours * 3_600_000) });
  async function announcementMember(lock: boolean, now: () => Date) {
    requireAccess(scope.kind === 'signed_link' && grant.announcementMemberId !== null);
    // Lock the member before the link, as member erasure does (it revokes the member's links last), so the two can't deadlock.
    const memberQuery = tx.select({ id: members.id, firstName: members.firstName, lastName: members.lastName })
      .from(members).where(and(eq(members.gymId, grant.gymId), eq(members.id, grant.announcementMemberId!),
        eq(members.householdId, grant.householdId), isNull(members.anonymizedAt)));
    const [member] = await (lock ? memberQuery.for('update') : memberQuery);
    const linkQuery = tx.select().from(signedLinks).where(and(
      eq(signedLinks.gymId, scope.gymId), eq(signedLinks.id, scope.linkId),
    ));
    const [link] = await (lock ? linkQuery.for('update') : linkQuery);
    requireAccess(!!link && link.purpose === 'unsubscribe' && link.householdId === grant.householdId
      && link.memberId === grant.announcementMemberId);
    // Read the clock after both locks: revocation, moves and expiry cannot authorize a waiting writer.
    const at = now();
    requireAccess(!!member && link.revokedAt === null && link.usedAt === null && link.expiresAt > at);
    return { member, at, linkId: link.id };
  }
  const optOutPredicate = () => and(eq(announcementOptOuts.gymId, grant.gymId),
    eq(announcementOptOuts.memberId, grant.announcementMemberId!));
  // No raw transaction, arbitrary predicate or unscoped relation loader escapes this API.
  // History is read only through bounded pages, lookups and one member's visit times over a given range, never whole collections.
  return {
    announcementPreference: async () => {
      requireAccess(scope.kind === 'signed_link');
      const { member } = await announcementMember(false, () => scope.now);
      const [row] = await tx.select({ id: announcementOptOuts.id }).from(announcementOptOuts).where(optOutPredicate());
      return { member: { firstName: member.firstName, lastName: member.lastName }, optedOut: !!row };
    },
    setAnnouncementOptOut: async (optedOut: boolean, now: () => Date) => {
      const { member, at, linkId } = await announcementMember(true, now);
      const changed = optedOut
        ? await tx.insert(announcementOptOuts).values({ gymId: grant.gymId, memberId: member.id, createdAt: at })
          .onConflictDoNothing({ target: [announcementOptOuts.gymId, announcementOptOuts.memberId] }).returning({ id: announcementOptOuts.id })
        : await tx.delete(announcementOptOuts).where(optOutPredicate()).returning({ id: announcementOptOuts.id });
      if (changed.length) await writeAudit(tx, { gymId: grant.gymId, actorKind: 'system',
        action: optedOut ? 'announcement.unsubscribed' : 'announcement.resubscribed', targetType: 'member', targetId: member.id,
        before: { optedOut: !optedOut }, after: { optedOut, linkId }, occurredAt: at });
      return { member: { firstName: member.firstName, lastName: member.lastName }, optedOut };
    },
    members: async () => {
      requireAccess(grant.members.kind !== 'none');
      return tx.select(memberFields).from(members).leftJoin(leads, ownLead).where(memberPredicate);
    },
    member: async (id: string) => {
      requireAccess(grant.members.kind !== 'none');
      return tx.select(memberFields).from(members).leftJoin(leads, ownLead).where(and(memberPredicate, eq(members.id, id)));
    },
    /**
     * When each granted record's number last replied STOP, in two statements. First the newest opt-out, consent-change
     * or number-change audit of each record (latest `occurred_at`, then the larger ID), kept only when it is the opt-out.
     * Then, for records the audits left without a date, the gym's opted-out-numbers row for the record's stored number.
     * The audit's date wins; the list only fills records with no audit answer. Members are limited to the grant's
     * members; the household needs household-profile access and only the grant's own household counts. IDs outside
     * the grant are left out. Only the date leaves either table. At most 100 IDs.
     */
    smsOptedOut: async (type: 'member' | 'household', ids: readonly string[]): Promise<ReadonlyMap<string, string>> => {
      if (ids.length > 100) throw new RangeError('At most 100 records per opt-out read');
      const dates = new Map<string, string>();
      if (!ids.length || (type === 'household' && !grant.householdProfile)) return dates;
      const allowed = type === 'member'
        ? inArray(auditEvents.targetId, tx.select({ id: members.id }).from(members).where(and(memberPredicate, inArray(members.id, [...ids]))))
        : and(eq(auditEvents.targetId, grant.householdId), inArray(auditEvents.targetId, [...ids]));
      const optedOut = type + '.sms_opted_out';
      const rows = await tx.selectDistinctOn([auditEvents.targetId], {
        targetId: auditEvents.targetId, action: auditEvents.action, occurredAt: auditEvents.occurredAt,
      }).from(auditEvents).where(and(eq(auditEvents.gymId, grant.gymId), eq(auditEvents.targetType, type), allowed,
        inArray(auditEvents.action, [optedOut, type + '.sms_consent_changed', type + '.sms_number_changed'])))
        .orderBy(auditEvents.targetId, desc(auditEvents.occurredAt), desc(auditEvents.id));
      for (const row of rows) if (row.action === optedOut) dates.set(row.targetId, row.occurredAt.toISOString());
      const missing = [...new Set(ids)].filter((id) => !dates.has(id));
      if (!missing.length) return dates;
      const listed = type === 'member'
        ? await tx.select({ id: members.id, optedOutAt: smsOptedOutNumbers.optedOutAt }).from(members)
          .innerJoin(smsOptedOutNumbers, and(eq(smsOptedOutNumbers.gymId, members.gymId), eq(smsOptedOutNumbers.phoneE164, members.phoneE164)))
          .where(and(memberPredicate, inArray(members.id, missing), isNull(members.smsNoticesConsentAt), isNull(members.smsAnnouncementsConsentAt)))
        : await tx.select({ id: households.id, optedOutAt: smsOptedOutNumbers.optedOutAt }).from(households)
          .innerJoin(smsOptedOutNumbers, and(eq(smsOptedOutNumbers.gymId, households.gymId), eq(smsOptedOutNumbers.phoneE164, households.phoneE164)))
          .where(and(eq(households.gymId, grant.gymId), eq(households.id, grant.householdId), inArray(households.id, missing), isNull(households.smsNoticesConsentAt)));
      for (const row of listed) dates.set(row.id, row.optedOutAt.toISOString());
      return dates;
    },
    household: async () => {
      requireAccess(grant.householdProfile, 'payer_access_required');
      return tx.select({
        id: households.id, name: households.name, email: households.email, phone: households.phone,
        phoneE164: households.phoneE164, smsNoticesConsentAt: households.smsNoticesConsentAt, smsNoticesConsentSource: households.smsNoticesConsentSource,
        address: households.address, billingDay: households.billingDay, revision: households.revision,
      }).from(households).where(and(eq(households.gymId, grant.gymId), eq(households.id, grant.householdId)));
    },
    /** One member's bookings, newest first. */
    bookingPage: async (filter: { memberId: string; sessionId?: string | undefined; status?: string | undefined }, page: HouseholdPage) => {
      requireAccess(grant.memberActivity);
      const where = bookingPredicate(eq(classBookings.memberId, filter.memberId),
        filter.sessionId ? eq(classBookings.sessionId, filter.sessionId) : undefined,
        filter.status ? eq(classBookings.status, filter.status) : undefined);
      const rows = await tx.select().from(classBookings).where(where)
        .orderBy(desc(classBookings.createdAt), desc(classBookings.id)).limit(page.limit).offset(page.offset);
      return { rows, total: await countRows(tx, classBookings, where) };
    },
    /** Whether this member holds this booking; an ID outside the grant finds nothing. */
    booking: async (id: string, memberId: string) => {
      requireAccess(grant.memberActivity);
      return tx.select({ id: classBookings.id }).from(classBookings)
        .where(bookingPredicate(eq(classBookings.id, id), eq(classBookings.memberId, memberId)));
    },
    /** The active places these members hold in these sessions, earliest first. */
    sessionBookings: async (sessionIds: readonly string[], requested: readonly string[]) => {
      requireAccess(grant.memberActivity);
      if (!sessionIds.length || !requested.length) return [];
      return tx.select().from(classBookings).where(bookingPredicate(inArray(classBookings.sessionId, [...sessionIds]),
        inArray(classBookings.memberId, [...requested]), ne(classBookings.status, 'cancelled')))
        .orderBy(asc(classBookings.createdAt), asc(classBookings.id));
    },
    /** Newest first, then ID ascending, like the gym's attendance list. */
    attendancePage: async (filter: HouseholdAttendanceFilter, page: HouseholdPage) => {
      requireAccess(grant.memberActivity);
      const where = attendancePredicate(filter);
      const rows = await tx.select({ id: attendances.id, memberId: attendances.memberId, sessionId: attendances.sessionId,
        programId: attendances.programId, programName: programs.name, sessionName: classSessions.name,
        occurredAt: attendances.occurredAt, source: attendances.source })
        .from(attendances).leftJoin(classSessions, and(eq(classSessions.gymId, grant.gymId), eq(classSessions.id, attendances.sessionId)))
        .leftJoin(programs, and(eq(programs.gymId, grant.gymId), eq(programs.id, attendances.programId)))
        .where(where).orderBy(desc(attendances.occurredAt), asc(attendances.id)).limit(page.limit).offset(page.offset);
      return { rows, total: await countRows(tx, attendances, where) };
    },
    attendanceCount: async (filter: HouseholdAttendanceFilter) => {
      requireAccess(grant.memberActivity);
      return countRows(tx, attendances, attendancePredicate(filter));
    },
    /**
     * When one member's visits happened, from `since` up to but not including `until`: one time for each visit, in no
     * particular order, and no other column.
     */
    visitTimes: async (memberId: string, range: { since: Date; until: Date }) => {
      requireAccess(grant.memberActivity);
      const rows = await tx.select({ occurredAt: attendances.occurredAt }).from(attendances)
        .where(and(attendancePredicate({ since: range.since, until: range.until }), eq(attendances.memberId, memberId)));
      return rows.map(row => row.occurredAt);
    },
    /**
     * The programs one member has any attendance in, through the attendance's program or its session's programs,
     * as the program filter counts them. At most one row per program of the gym.
     */
    attendedPrograms: async (memberId: string) => {
      requireAccess(grant.memberActivity);
      const own = and(eq(attendances.gymId, grant.gymId), inArray(attendances.memberId, memberIds), eq(attendances.memberId, memberId));
      // Match attendanceFilterPredicate's direct-or-session program rule in one read.
      const direct = tx.selectDistinct({ programId: attendances.programId }).from(attendances)
        .where(and(own, isNotNull(attendances.programId)));
      const linked = tx.selectDistinct({ programId: classSessionPrograms.programId }).from(attendances)
        .innerJoin(classSessionPrograms, and(eq(classSessionPrograms.gymId, grant.gymId), eq(classSessionPrograms.sessionId, attendances.sessionId)))
        .where(own);
      return (await direct.union(linked)).map(row => row.programId!);
    },
    /** One member's promotions and their certificate numbers. Promotion notes and the promoting coach are never selected. */
    rankHistory: async (memberId: string) => {
      requireAccess(grant.memberActivity);
      return tx.select({ id: memberRanks.id, memberId: memberRanks.memberId, programId: memberRanks.programId, rankId: memberRanks.rankId,
        rankSystemId: memberRanks.rankSystemId, subRank: memberRanks.subRank, promotedAt: memberRanks.promotedAt, createdAt: memberRanks.createdAt,
        certificateNumber: memberRanks.certificateNumber })
        .from(memberRanks).where(and(eq(memberRanks.gymId, grant.gymId), inArray(memberRanks.memberId, memberIds), eq(memberRanks.memberId, memberId)));
    },
    /** Only logged-in users' visible members; no ledger, sale or invoice fields leave this read. */
    classCredits: async (now: Date) => {
      requireAccess(scope.kind === 'user' && grant.memberActivity);
      const movements = alias(classCreditEntries, 'credit_movements');
      const remaining = sql<number>`${classCreditEntries.credits} + coalesce(sum(${movements.credits}), 0)`.mapWith(Number);
      // One statement sees each lot and all of its movements in the same snapshot, even during a draw or expiry.
      const lots = tx.select({
        memberId: members.id, firstName: members.firstName, lastName: members.lastName,
        expiresAt: classCreditEntries.expiresAt, remaining: remaining.as('remaining'),
      }).from(classCreditEntries).innerJoin(members, and(eq(members.id, classCreditEntries.memberId), eq(members.gymId, classCreditEntries.gymId)))
        .leftJoin(movements, and(eq(movements.gymId, grant.gymId), eq(movements.memberId, members.id), eq(movements.lotId, classCreditEntries.id)))
        .where(and(memberPredicate, eq(classCreditEntries.gymId, grant.gymId), isNull(classCreditEntries.lotId),
          or(isNull(classCreditEntries.expiresAt), gt(classCreditEntries.expiresAt, now))))
        .groupBy(members.id, members.firstName, members.lastName, classCreditEntries.id, classCreditEntries.credits, classCreditEntries.expiresAt)
        .having(gt(remaining, 0)).as('usable_credit_lots');
      return tx.select({ memberId: lots.memberId, firstName: lots.firstName, lastName: lots.lastName,
        balance: sql<number>`sum(${lots.remaining})`.mapWith(Number), soonestExpiry: min(lots.expiresAt),
      }).from(lots).groupBy(lots.memberId, lots.firstName, lots.lastName).orderBy(lots.lastName, lots.firstName, lots.memberId);
    },
    /**
     * The private lessons of these members, latest start first, with the total. Only the grant's members are read: a
     * member outside it finds nothing. The invoice is the payer's, so its ID is shown only to a payer login of the
     * household that paid; the price and how it was paid (`payment`, `amountCents`, `currency`) only to the household
     * that paid, so a member who moved households doesn't show the new one what the old one paid. `cutoffAt` is the
     * start less the cutoff the booking kept.
     */
    privateBookingPage: async (filter: { memberIds: readonly string[]; from?: Date | undefined; status?: string | undefined }, page: HouseholdPage) => {
      requireAccess(grant.memberActivity);
      if (!filter.memberIds.length) return { rows: [], total: 0 };
      const where = privateBookingPredicate(filter.memberIds,
        filter.from ? gte(privateBookings.startsAt, filter.from) : undefined,
        filter.status ? eq(privateBookings.status, filter.status) : undefined);
      const rows = await privateBookingRows(where).orderBy(desc(privateBookings.startsAt), desc(privateBookings.id))
        .limit(page.limit).offset(page.offset);
      return { rows: rows.map(withPrivateCutoff), total: await countRows(tx, privateBookings, where) };
    },
    /**
     * One of these members' private lessons by its ID, as `privateBookingPage` shows it, or null when it isn't theirs or
     * the grant's.
     */
    privateBooking: async (id: string, filter: readonly string[]) => {
      requireAccess(grant.memberActivity);
      if (!filter.length) return null;
      const [row] = await privateBookingRows(privateBookingPredicate(filter, eq(privateBookings.id, id)));
      return row ? withPrivateCutoff(row) : null;
    },
    /**
     * One member's private lesson credits left, by lesson type: logged-in users' visible members only. A lot counts
     * until its exact expiry instant. No ledger, sale or invoice fields leave this read, and class credits are not read.
     */
    privateCreditLots: async (memberId: string, now: Date) => {
      requireAccess(scope.kind === 'user' && grant.memberActivity);
      const movements = alias(privateCreditEntries, 'private_credit_movements');
      const remaining = sql<number>`${privateCreditEntries.credits} + coalesce(sum(${movements.credits}), 0)`.mapWith(Number);
      // One statement sees each lot and all of its movements in the same snapshot, even during a spend or expiry.
      const lots = tx.select({
        lessonTypeId: privateCreditEntries.lessonTypeId, expiresAt: privateCreditEntries.expiresAt, remaining: remaining.as('remaining'),
      }).from(privateCreditEntries)
        .innerJoin(members, and(eq(members.id, privateCreditEntries.memberId), eq(members.gymId, privateCreditEntries.gymId)))
        .leftJoin(movements, and(eq(movements.gymId, grant.gymId), eq(movements.memberId, members.id), eq(movements.lotId, privateCreditEntries.id)))
        .where(and(memberPredicate, eq(members.id, memberId), eq(privateCreditEntries.gymId, grant.gymId), isNull(privateCreditEntries.lotId),
          or(isNull(privateCreditEntries.expiresAt), gt(privateCreditEntries.expiresAt, now))))
        .groupBy(privateCreditEntries.id, privateCreditEntries.lessonTypeId, privateCreditEntries.credits, privateCreditEntries.expiresAt)
        .having(gt(remaining, 0)).as('usable_private_credit_lots');
      return tx.select({ lessonTypeId: lots.lessonTypeId, lessonTypeName: privateLessonTypes.name,
        balance: sql<number>`sum(${lots.remaining})`.mapWith(Number), soonestExpiry: min(lots.expiresAt),
      }).from(lots).innerJoin(privateLessonTypes, and(eq(privateLessonTypes.gymId, grant.gymId), eq(privateLessonTypes.id, lots.lessonTypeId)))
        .groupBy(lots.lessonTypeId, privateLessonTypes.name).orderBy(privateLessonTypes.name, lots.lessonTypeId);
    },
    /** One member's memberships, latest start first. Amounts and billing state are not selected. */
    membershipPage: async (memberId: string, page: HouseholdPage) => {
      requireAccess(grant.memberActivity);
      const where = membershipPredicate(memberId);
      const rows = await tx.select({ id: memberships.id, memberId: memberships.memberId, planId: memberships.planId, status: memberships.status,
        interval: memberships.interval, startsOn: memberships.startsOn, nextDueOn: memberships.nextDueOn, trialEndsOn: memberships.trialEndsOn,
        commitmentEndsOn: memberships.commitmentEndsOn, revision: memberships.revision })
        .from(memberships).where(where).orderBy(desc(memberships.startsOn), desc(memberships.id)).limit(page.limit).offset(page.offset);
      return { rows, total: await countRows(tx, memberships, where) };
    },
    /** These members' signatures, newest first; given template IDs, only signatures of those templates. */
    signaturePage: async (requested: readonly string[], page: HouseholdPage, templateIds?: readonly string[]) => {
      requireAccess(grant.members.kind !== 'none');
      if (!requested.length || templateIds?.length === 0) return { rows: [], total: 0 };
      const where = signaturePredicate(requested, templateIds);
      const rows = await tx.select(waiverFields).from(waiverSignatures).where(where)
        .orderBy(desc(waiverSignatures.signedAt), desc(waiverSignatures.id)).limit(page.limit).offset(page.offset);
      return { rows, total: await countRows(tx, waiverSignatures, where) };
    },
    /** Whether one of these members signed this signature; an ID outside the grant finds nothing. */
    signature: async (id: string, requested: readonly string[]) => {
      requireAccess(grant.members.kind !== 'none');
      if (!requested.length) return [];
      return tx.select({ id: waiverSignatures.id }).from(waiverSignatures).where(and(signaturePredicate(requested), eq(waiverSignatures.id, id)));
    },
    /** Which of these members signed which of these templates; snapshots are not read. */
    signedTemplates: async (requested: readonly string[], templateIds: readonly string[]) => {
      requireAccess(grant.members.kind !== 'none');
      if (!requested.length || !templateIds.length) return [];
      return tx.selectDistinct({ memberId: waiverSignatures.memberId, templateId: waiverSignatures.templateId }).from(waiverSignatures)
        .where(and(signaturePredicate(requested), inArray(waiverSignatures.templateId, [...templateIds])));
    },
    /** The newest signature of each (member, template) pair among these members and templates, in one read and without a count. */
    latestSignatures: async (requested: readonly string[], templateIds: readonly string[]) => {
      requireAccess(grant.members.kind !== 'none');
      if (!requested.length || !templateIds.length) return [];
      return tx.selectDistinctOn([waiverSignatures.memberId, waiverSignatures.templateId], waiverFields).from(waiverSignatures)
        .where(signaturePredicate(requested, templateIds))
        .orderBy(waiverSignatures.memberId, waiverSignatures.templateId, desc(waiverSignatures.signedAt), desc(waiverSignatures.id));
    },
    /**
     * The gym's credential types that aren't restricted, the granted members' records of them newest first, and which
     * granted member and non-restricted type pairs have a pending submission on a linked staff profile. Restricted
     * types and their records never leave here, nor any staff profile record, date, file or identifier, nor a record's
     * provider, reference, checker or file key (only whether it has a file). `linkedHeld` is only a yes for a granted
     * member and non-restricted type pair a linked staff profile holds on `today` (a gym-zone date), with whether every
     * record it holds is expiring (a second yes or no; never a date).
     */
    credentials: async (today: string) => {
      requireAccess(grant.members.kind !== 'none');
      const types = await credentialTypeRows();
      const records = await tx.select({ id: credentialRecords.id, typeId: credentialRecords.typeId, memberId: credentialRecords.memberId,
        number: credentialRecords.number, issuedOn: credentialRecords.issuedOn, expiresOn: credentialRecords.expiresOn,
        status: credentialRecords.status, hasProof: sql<boolean>`${credentialRecords.proofKey} is not null`.as('has_proof'),
        rejectionReason: credentialRecords.rejectionReason, verifiedAt: credentialRecords.verifiedAt, createdAt: credentialRecords.createdAt })
        .from(credentialRecords)
        .innerJoin(credentialTypes, and(eq(credentialTypes.gymId, credentialRecords.gymId), eq(credentialTypes.id, credentialRecords.typeId)))
        .where(and(eq(credentialRecords.gymId, grant.gymId), eq(credentialTypes.restricted, false), inArray(credentialRecords.memberId, memberIds)))
        .orderBy(desc(credentialRecords.createdAt), desc(credentialRecords.id));
      const linkedWaiting = (await tx.selectDistinct({ memberId: staffProfiles.memberId, typeId: credentialRecords.typeId })
        .from(credentialRecords)
        .innerJoin(staffProfiles, and(eq(staffProfiles.gymId, credentialRecords.gymId), eq(staffProfiles.id, credentialRecords.staffProfileId)))
        .innerJoin(credentialTypes, and(eq(credentialTypes.gymId, credentialRecords.gymId), eq(credentialTypes.id, credentialRecords.typeId)))
        .where(and(eq(credentialRecords.gymId, grant.gymId), eq(credentialRecords.status, 'pending'),
          eq(credentialTypes.restricted, false), inArray(staffProfiles.memberId, memberIds)))
        .orderBy(asc(staffProfiles.memberId), asc(credentialRecords.typeId)))
        .flatMap(row => row.memberId ? [{ memberId: row.memberId, typeId: row.typeId }] : []);
      return { types, records, linkedWaiting, linkedHeld: await credentialsHeldOnLinkedProfile(today) };
    },
    /** The gym's credential types that aren't restricted, as `credentials` reads them and nothing else: no record is read. */
    credentialTypes: async () => {
      requireAccess(grant.members.kind !== 'none');
      return credentialTypeRows();
    },
    /**
     * Whether a linked staff profile of this granted member holds this type on `today`: `null` when it doesn't,
     * `expiring` when every record it holds is within the type's window, else `current`. Only that answer leaves here.
     */
    credentialHeldOnProfile: async (memberId: string, typeId: string, today: string) => {
      requireAccess(grant.members.kind !== 'none');
      const [pair] = await credentialsHeldOnLinkedProfile(today, { memberId, typeId });
      return pair ? (pair.expiring ? 'expiring' as const : 'current' as const) : null;
    },
    /**
     * Whether the gym keeps credentials for members: one type members hold that is neither archived nor restricted.
     * No record is read.
     */
    keepsMemberCredentials: async () => {
      requireAccess(grant.members.kind !== 'none');
      const [type] = await tx.select({ id: credentialTypes.id }).from(credentialTypes).where(and(eq(credentialTypes.gymId, grant.gymId),
        eq(credentialTypes.restricted, false), isNull(credentialTypes.archivedAt), ne(credentialTypes.holders, 'staff'))).limit(1);
      return !!type;
    },
    /**
     * Whether a submission of this type already waits for this granted member, on the member or on a staff profile linked
     * to it: the holder has one waiting at a time. Only the answer leaves here; a member outside the grant has none.
     */
    credentialWaiting: async (memberId: string, typeId: string) => {
      requireAccess(grant.members.kind !== 'none');
      return credentialWaitingFor(memberId, typeId);
    },
    /**
     * A logged-in household user's submission for one granted member: inserted `pending`, sent by this login, and
     * audited. The type is locked and read here (a restricted or another gym's type is not found) and handed to `check`,
     * with whether a submission of it already waits for the member (on it or a staff profile linked to it) and whether a linked staff profile holds it outside the expiring window (a hold that is expiring doesn't block a renewal), so the caller refuses what the type doesn't take
     * in the same transaction. The member is locked, so erasure waits and two submissions don't pass the check together.
     */
    submitCredential: async (input: HouseholdCredentialSubmission, check: (type: HouseholdCredentialType, waiting: boolean, held: boolean) => void) => {
      requireAccess(scope.kind === 'user' && grant.members.kind !== 'none');
      const [type] = await tx.select().from(credentialTypes).where(and(eq(credentialTypes.gymId, grant.gymId),
        eq(credentialTypes.id, input.typeId), eq(credentialTypes.restricted, false))).for('share');
      requireAccess(!!type);
      const [member] = await tx.select({ id: members.id, anonymizedAt: members.anonymizedAt }).from(members)
        .where(and(memberPredicate, eq(members.id, input.memberId))).for('update');
      requireAccess(!!member && member.anonymizedAt === null);
      check(type!, await credentialWaitingFor(input.memberId, input.typeId),
        (await credentialsHeldOnLinkedProfile(input.today, { memberId: input.memberId, typeId: input.typeId })).some(pair => !pair.expiring));
      const [row] = await tx.insert(credentialRecords).values({ id: input.id, gymId: grant.gymId, createdAt: input.now, typeId: input.typeId,
        memberId: input.memberId, number: input.number, issuedOn: input.issuedOn, expiresOn: input.expiresOn, status: 'pending',
        proofKey: input.proofKey, submittedBy: scope.kind === 'user' ? scope.userId : null }).returning();
      await writeAudit(tx, { gymId: grant.gymId, actorKind: 'user', actorUserId: row!.submittedBy!, action: 'credential.record.submitted',
        targetType: 'credential_record', targetId: row!.id, before: null, occurredAt: input.now, createdAt: input.now,
        after: { typeId: row!.typeId, memberId: row!.memberId, staffProfileId: null, status: row!.status, issuedOn: row!.issuedOn,
          expiresOn: row!.expiresOn, hasProof: row!.proofKey !== null, revision: row!.revision, via: 'portal' } });
      return { id: row!.id, typeId: row!.typeId, memberId: input.memberId, number: row!.number, issuedOn: row!.issuedOn,
        expiresOn: row!.expiresOn, status: row!.status, hasProof: row!.proofKey !== null, rejectionReason: row!.rejectionReason,
        verifiedAt: row!.verifiedAt, createdAt: row!.createdAt };
    },
    waiverTemplates: async () => {
      requireAccess(grant.waiverTemplates);
      // Pick each family's latest version first, then drop retired families, so retiring never resurfaces an older version.
      const latest = tx.selectDistinctOn([waiverTemplates.name]).from(waiverTemplates)
        .where(eq(waiverTemplates.gymId, grant.gymId)).orderBy(waiverTemplates.name, desc(waiverTemplates.version)).as('latest');
      return tx.select().from(latest).where(isNull(latest.retiredAt));
    },
    /** Issued invoices, latest due date first; drafts are never listed. */
    invoicePage: async (filter: { status?: string | undefined }, page: HouseholdPage) => {
      requireAccess(grant.invoices.kind !== 'none', 'payer_access_required');
      const where = and(invoicePredicate, ne(invoices.status, 'draft'), filter.status ? eq(invoices.status, filter.status) : undefined);
      const rows = await tx.select({ id: invoices.id, number: invoices.number, kind: invoices.kind, status: invoices.status, dueOn: invoices.dueOn,
        amountCents: invoices.amountCents, currency: invoices.currency, paidAt: invoices.paidAt, reversedCents: invoices.reversedCents })
        .from(invoices).where(where).orderBy(desc(invoices.dueOn), desc(invoices.number), desc(invoices.id)).limit(page.limit).offset(page.offset);
      return { rows, total: await countRows(tx, invoices, where) };
    },
    invoice: async (id: string) => {
      requireAccess(grant.invoices.kind !== 'none', 'payer_access_required');
      return tx.select().from(invoices).where(and(invoicePredicate, eq(invoices.id, id)));
    },
    invoiceLines: async (invoiceId: string) => {
      requireAccess(grant.invoices.kind !== 'none', 'payer_access_required');
      return tx.select().from(invoiceLineItems).where(and(
        eq(invoiceLineItems.gymId, grant.gymId), eq(invoiceLineItems.householdId, grant.householdId),
        resourcePredicate(invoiceLineItems.invoiceId, grant.invoices), eq(invoiceLineItems.invoiceId, invoiceId),
      ));
    },
    /** Only completed refunds of this grant's invoice; processor IDs and reasons stay private. */
    invoiceRefundedAmount: async (invoiceId: string) => {
      requireAccess(grant.invoices.kind !== 'none', 'payer_access_required');
      const [row] = await tx.select({ amountCents: sum(refunds.amountCents).mapWith(Number) }).from(refunds)
        .innerJoin(payments, and(eq(payments.gymId, refunds.gymId), eq(payments.id, refunds.paymentId)))
        .innerJoin(invoices, and(eq(invoices.gymId, payments.gymId), eq(invoices.id, payments.invoiceId)))
        .where(and(invoicePredicate, eq(invoices.id, invoiceId), eq(refunds.status, 'succeeded')));
      return row?.amountCents ?? 0;
    },
    paymentMethods: async () => {
      requireAccess(grant.cards, 'payer_access_required');
      return tx.select({
        id: paymentMethods.id, type: paymentMethods.type, bankName: paymentMethods.bankName,
        brand: paymentMethods.brand, last4: paymentMethods.last4,
        expiryMonth: paymentMethods.expiryMonth, expiryYear: paymentMethods.expiryYear, isDefault: paymentMethods.isDefault,
      }).from(paymentMethods).where(and(eq(paymentMethods.gymId, grant.gymId), eq(paymentMethods.householdId, grant.householdId),
        isNull(paymentMethods.revokedAt)));
    },
  };
}
