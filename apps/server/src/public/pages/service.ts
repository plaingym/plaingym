// SPDX-License-Identifier: AGPL-3.0-only
// eslint-disable-next-line database/system-tables -- Reviewed SQL: a parameterized advisory lock key.
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { logoVersion } from '../short-hash.js';
import { hasControlCharacter } from '../../lib/control-characters.js';
import { isDeepStrictEqual } from 'node:util';
import { forGym, type Transaction, members, households, auditEvents, leads, publicRequests, waiverSignatures, waiverTemplates, uuidv7,
  writeAudit } from '@plaingym/db';
import { AppError, type Clock } from '@plaingym/shared';
import * as c from '@plaingym/shared/contracts';
import { localDate } from '@plaingym/shared/time';
import { clock as defaultClock } from '../../core/clock.js';
import { logError } from '../../core/log.js';
import { readGymSettings } from '../../areas/settings/settings.js';
import { readGymAndModuleSettings } from '../../areas/settings/module-settings.js';
import { recordLeadIntake } from '../../areas/leads/intake.js';
import { signedLinkWaiversComplete, type WaiversService } from '../../areas/waivers/waivers.js';
import { needsGuardian, validateSignatureImage } from '../../areas/waivers/snapshot.js';
import { waiverValidation } from '../../areas/waivers/messages.js';
import type { Uploads } from '../../infra/storage/index.js';
import { reservePublicIntake } from '../../core/rate-limit-intake.js';
import { createDropInCleanup, dropInAdmissionWindowMs } from './pages.cleanup.js';
import { publicContact } from './contact.js';
import { publicContactReader } from './contact.read.js';
import { brandCss, brandFontVersion, brandScheme, displayBackgroundVersion, type BrandScreen } from './theme.js';
import { createDisplayBackgrounds, displayBackgroundPrefix } from './brand-images.js';
import { brandFontPrefix } from '../../areas/settings/brand-fonts.js';

export interface PublicPagesOptions {
  scope?: typeof forGym;
  clock?: Clock;
  waivers: Pick<WaiversService, 'listTemplates' | 'uploadSignature' | 'sign' | 'document'>;
  uploadsFor?: (gymId: string) => Promise<Uploads>;
  /** Given the config read's transaction, so the settings and the fee come over one connection. */
  dropInFeeFor?: (gymId: string, tx: Transaction) => Promise<{ amountCents: number; currency: string; plusTax: boolean } | null>;
  /** Called after the intake commits, with identifiers only; the runtime queues the staff notice. */
  notifyStaff: (gymId: string, intake: { kind: 'trial' | 'drop-in'; memberId: string }) => Promise<void>;
  /** The per-gym intake ceiling; the install's shared one by default. */
  reserveIntake?: typeof reservePublicIntake;
}
const received = () => c.publicSubmissionResponseSchema.parse({ data: { status: 'received' } });
const missing = (): never => { throw new AppError('not_found', 'Admission not found'); };
/** The image types gym uploads may serve, and the largest stored file a public image route streams. */
export const servedImageTypes: readonly string[] = ['image/png', 'image/jpeg', 'image/webp'];
export const maxServedImageBytes = 2_000_000;
const imageMissing = (): never => { throw new AppError('not_found', 'Image not found'); };
/** The core public pages share the gym's public contacts without depending on the website module. */
export async function readPublicBranding(tx: Transaction, gymId: string) {
  const { gym, module } = await readGymAndModuleSettings(tx, gymId, 'website');
  const scheme = brandScheme(gym.branding);
  return c.publicBrandingSchema.parse({ name: gym.name, revision: gym.revision, logoKey: gym.branding.logoKey ?? null,
    primaryColor: gym.branding.primaryColor ?? null, address: gym.address, ...(scheme ? { scheme } : {}), ...publicContact(module.value) });
}
/** The same read in its own short transaction, for pages outside the core public routes (signed links). */
export const publicBrandingReader = (scope: typeof forGym = forGym) => (gymId: string) => scope(gymId, tx => readPublicBranding(tx, gymId));
/**
 * One of the gym's own uploads as a public image: not found for a key outside `prefix` (the gym's ID by default), a
 * missing or deleted file, a type that isn't a served image type or a file over the size cap.
 */
export async function serveGymImage(uploads: Uploads, gymId: string, key: string, prefix = gymId + '/') {
  if (!prefix.startsWith(gymId + '/') || !key.startsWith(prefix)) return imageMissing();
  const info = await uploads.head(key);
  if (!info || info.deletedAt || info.size > maxServedImageBytes || !servedImageTypes.includes(info.contentType)) return imageMissing();
  const stream = await uploads.get(key);
  return stream ? { stream, contentType: info.contentType } : imageMissing();
}
/**
 * Each signer's name and a guardian's relationship, with the bounds the join form applies, checked before
 * anything is read or signed. A line break would otherwise be stored in the signature. The native drop-in form
 * runs it before admitting, and admission runs it on the signers the browser drop-in sends with it, so a refused
 * signer leaves no admission behind. Admission also refuses a `self` signer for a visitor who needs a guardian.
 */
export function checkSigners(waivers: readonly { signer: c.WaiverSigner }[]) {
  const bad = (value: string, max: number) => value.trim().length > max || hasControlCharacter(value);
  if (waivers.some(({ signer }) => bad(signer.name, 200) || (signer.kind === 'guardian' && bad(signer.relationship, 100))))
    throw new AppError('invalid_request', 'Invalid signer');
}
/** Whether a household and member hold exactly the contact and person details of a public request. */
export function sameApplicant(home: typeof households.$inferSelect | undefined, m: typeof members.$inferSelect | undefined,
  input: Pick<c.PublicTrialRequest, 'contact' | 'member'>) {
  return !!home && !!m && home.id === m.householdId && home.email === input.contact.email && home.name === input.contact.name
    && home.phone === (input.contact.phone ?? null) && isDeepStrictEqual(c.readHouseholdAddress(home.address), input.contact.address ?? {})
    && m.firstName === input.member.firstName && m.lastName === input.member.lastName && m.dateOfBirth === input.member.dateOfBirth;
}
/**
 * The gym's `public_requests` rows for one intake action and request ID, latest first (by intake time, then by row),
 * read through `public_requests_lookup_idx`; the gym is the transaction's.
 */
export function requestLookup(tx: Transaction, action: string, requestId: string) {
  return tx.select({ id: publicRequests.memberId }).from(publicRequests)
    .where(and(eq(publicRequests.action, action), eq(publicRequests.requestId, requestId)))
    .orderBy(desc(publicRequests.createdAt), desc(publicRequests.id));
}
/**
 * The members earlier public requests with this request ID made, latest first, all of them: there is more than one
 * only after staff erased or changed every earlier one, and an older one may still hold the request's details. An
 * erased or deleted member has no row.
 */
async function madeFor(tx: Transaction, action: string, requestId: string) {
  return (await requestLookup(tx, action, requestId)).map(row => row.id);
}
/**
 * Gives an admission's lead the source of the page that completes it. Only a lead still as its intake made it (the
 * `drop_in` source at its first revision): a lead staff changed keeps what they set.
 */
async function relabelLead(tx: Transaction, gymId: string, memberId: string, source: c.LeadSource, now: Date) {
  const [lead] = await tx.update(leads).set({ source, revision: 2 })
    .where(and(eq(leads.memberId, memberId), eq(leads.source, 'drop_in'), eq(leads.revision, 1))).returning({ id: leads.id });
  if (lead) await writeAudit(tx, { gymId, actorKind: 'system', action: 'lead.updated', targetType: 'lead', targetId: lead.id,
    before: { source: 'drop_in' }, after: { source }, occurredAt: now });
}
export function createPublicPagesService(options: PublicPagesOptions) {
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock, reserveIntake = options.reserveIntake ?? reservePublicIntake;
  const mutation = (gymId: string) => ({ gymId, actor: { kind: 'system' as const } });
  async function notifyStaff(gymId: string, intake: Parameters<PublicPagesOptions['notifyStaff']>[1], requestId?: string) {
    try { await options.notifyStaff(gymId, intake); }
    catch (error) {
      // Intake is already committed. Transport failure must not invite duplicate submissions.
      logError('public.intake.notification_failed', { gymId, kind: intake.kind, requestId: requestId ?? null }, error);
    }
  }
  function applicant(input: Pick<c.PublicTrialRequest, 'contact' | 'member'>, timezone: string) {
    if (input.member.dateOfBirth > localDate(clock.now(), timezone)
      || [input.member.firstName, input.member.lastName, input.contact.name].some(s => s.length > 200)
      || input.contact.email.length > 254 || (input.contact.phone?.length ?? 0) > 100
      // A line break or other control character would reach the staff notice as its own line.
      || [input.member.firstName, input.member.lastName, input.contact.name, input.contact.phone ?? ''].some(hasControlCharacter))
      throw new AppError('invalid_request', 'Invalid applicant');
  }
  async function audit(tx: Parameters<Parameters<typeof forGym>[1]>[0], gymId: string, action: string, id: string, after?: { requestId: string }) {
    await writeAudit(tx, { gymId, actorKind: 'system', action, targetType: 'member', targetId: id, occurredAt: clock.now(), ...(after ? { after } : {}) });
  }
  /**
   * The member an earlier request with this request ID made, for exactly these details; null when there is none, or
   * when staff since erased or changed every earlier one (the caller makes a new prospect then). An earlier member still
   * as its intake made it (it and its household at their first revision), with other details, is another request's:
   * 409 `request_id_reused`; any update of either row (a staff edit, an SMS STOP reply) counts as a change, also one
   * that keeps the details `sameApplicant` compares. Callers check first that no booking of theirs holds the request ID.
   */
  async function earlier(tx: Transaction, input: Pick<c.PublicTrialRequest, 'contact' | 'member'>, action: string, requestId: string) {
    const ids = await madeFor(tx, action, requestId);
    if (!ids.length) return null;
    const live = (await tx.select({ m: members, home: households }).from(members)
      .innerJoin(households, eq(households.id, members.householdId)).where(inArray(members.id, ids))).filter(row => !row.m.anonymizedAt);
    // The latest matching one, in `madeFor`'s order.
    const same = live.sort((a, b) => ids.indexOf(a.m.id) - ids.indexOf(b.m.id)).find(row => sameApplicant(row.home, row.m, input));
    if (same) return same.m.id;
    if (live.some(row => row.m.revision === 1 && row.home.revision === 1))
      throw new AppError('conflict', 'This request was already used for another booking', { reason: ['request_id_reused'] });
    return null;
  }
  /**
   * Public callers never select an existing household, even when the address matches. With a request ID, requests
   * that share it take turns on one lock, and a later one gets the member the first made (`made` false). The new member
   * and lead keep `language`, the one the visitor chose; without one they follow the gym's.
   */
  async function intake(gymId: string, input: Pick<c.PublicTrialRequest, 'contact' | 'member'>, action: string, source: c.LeadSource,
    requestId?: string, language: string | null = null): Promise<{ id: string; made: boolean }> {
    return scope(gymId, async tx => {
      if (requestId) {
        // The ID is a uuid in public_requests, so its letter case names the same request: the lock key ignores it too.
        // eslint-disable-next-line database/system-tables -- Transaction-scoped advisory lock only, with the gym and request ID bound as data.
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`public-intake:${gymId}:${action}:${requestId.toLowerCase()}`}, 0))`);
        const found = await earlier(tx, input, action, requestId);
        if (found) return { id: found, made: false };
      }
      const now = clock.now(), householdId = uuidv7(now.getTime()), id = uuidv7(now.getTime());
      await tx.insert(households).values({ id: householdId, gymId, name: input.contact.name, email: input.contact.email,
        phone: input.contact.phone ?? null, address: input.contact.address ?? {}, createdAt: now });
      await tx.insert(members).values({ id, gymId, householdId, ...input.member, email: input.contact.email, status: 'prospect', language, createdAt: now });
      await writeAudit(tx, { gymId, actorKind: 'system', action: 'household.created', targetType: 'household', targetId: householdId, occurredAt: now });
      await audit(tx, gymId, action, id, requestId ? { requestId } : undefined);
      if (requestId) await tx.insert(publicRequests).values({ gymId, action, requestId, memberId: id, createdAt: now });
      await recordLeadIntake(tx, { gymId, memberId: id, source, now, language });
      return { id, made: true };
    });
  }
  async function templates(gymId: string, query: c.Pagination = { limit: 50, offset: 0 }) {
    return options.waivers.listTemplates(gymId, query);
  }
  async function required(gymId: string) {
    const page = await templates(gymId, { limit: 100, offset: 0 });
    if (!page.data.length || page.pagination.total > 8) throw new AppError('unavailable', 'Contact the gym to arrange your visit');
    return page.data;
  }
  async function current(gymId: string, accepted: { templateId: string; templateVersion: number }[]) {
    const active = await required(gymId);
    if (accepted.some(a => !active.some(t => t.id === a.templateId))) {
      const ids = [...new Set(accepted.map(a => a.templateId))];
      const known = await scope(gymId, tx => tx.select({ id: waiverTemplates.id }).from(waiverTemplates).where(inArray(waiverTemplates.id, ids)));
      if (known.length !== ids.length) return missing();
    }
    if (new Set(accepted.map(a => a.templateId)).size !== active.length || accepted.length !== active.length
      || active.some(t => !accepted.some(a => a.templateId === t.id && a.templateVersion === t.version)))
      throw new AppError('conflict', 'Review all current waivers before submitting');
  }
  /**
   * A new prospect household, member and lead from a public request, after one participant of the intake ceiling. With
   * `requestId`, a request that repeats it gets the prospect the first made (after the first commits, when both run at
   * once), for exactly the same details, and spends nothing of the ceiling: one that reserved while the first was still
   * running gives its participant back. A request ID whose earlier prospects staff erased or changed makes a new one.
   */
  async function prospect(gymId: string, input: Pick<c.PublicTrialRequest, 'contact' | 'member'>, timezone: string,
    record: { action: string; source: c.LeadSource; requestId?: string; language?: string | undefined }) {
    applicant(input, timezone);
    const { requestId } = record;
    const found = requestId ? await scope(gymId, tx => earlier(tx, input, record.action, requestId)) : null;
    if (found) return found;
    // The ceiling's store is outside the gym's transaction, so the lock can't cover the reservation: give it back instead.
    const release = await reserveIntake({ gymId, timezone, now: clock.now().getTime(), participants: 1, signatureBytes: 0 });
    let result;
    try { result = await intake(gymId, input, record.action, record.source, requestId, record.language); }
    catch (error) {
      // A refusal under the lock rolled back and made nothing.
      if (error instanceof AppError) await release();
      throw error;
    }
    if (!result.made) await release();
    return result.id;
  }
  /**
   * Finishes a public admission from `POST /drop-in/signatures`: checks the applicant and signers, that every current
   * template is accepted, and that the images are this admission's own for exactly these details; signs each waiver and
   * makes the prospect a visitor once, audited `action`. The drop-in staff notice follows unless `notice` is false.
   * With `source`, the admission's `drop_in` lead takes that source as it becomes a visitor, unless staff changed the lead.
   * A replay reuses the signatures and visitor. Returns the member's ID.
   */
  async function completeAdmission(gymId: string, input: Pick<c.PublicDropInRequest, 'contact' | 'member' | 'waivers'>,
    request: { timezone: string; ipAddress: string; requestId?: string | undefined; action?: string; notice?: boolean; source?: c.LeadSource }) {
    const { timezone, ipAddress } = request;
    applicant(input, timezone);
    checkSigners(input.waivers);
    await current(gymId, input.waivers);
    const id = input.waivers[0]!.signatureImageKey.split('/')[2];
    if (!id || !c.idSchema.safeParse(id).success
      || input.waivers.some(w => !w.signatureImageKey.startsWith(`${gymId}/waivers/${id}/signatures/`))) return missing();
    // A leaked staff image key cannot enroll, edit, or sign for an existing member.
    await scope(gymId, async tx => {
      const [m] = await tx.select().from(members).where(eq(members.id, id));
      const [admission] = await tx.select({ id: auditEvents.id, occurredAt: auditEvents.occurredAt }).from(auditEvents)
        .where(and(eq(auditEvents.targetId, id), eq(auditEvents.action, 'public.drop_in.admitted'))).limit(1);
      if (!m || !admission || m.anonymizedAt || !['prospect', 'visitor'].includes(m.status)) return missing();
      if (m.status === 'prospect' && admission.occurredAt.getTime() + dropInAdmissionWindowMs <= clock.now().getTime()) {
        // Only the same partly signed admission may continue after expiry, using one of its already signed
        // images. An unrelated staff image or another prospect's key cannot extend the admission window.
        const signed = await tx.select({ key: waiverSignatures.signatureImageKey, hash: waiverSignatures.signatureImageHash })
          .from(waiverSignatures).where(eq(waiverSignatures.memberId, id));
        if (!signed.some(s => input.waivers.some(w => w.signatureImageKey === s.key && w.signatureImageHash === s.hash))) return missing();
      }
      const [home] = await tx.select().from(households).where(eq(households.id, m.householdId));
      if (!sameApplicant(home, m, input)) return missing();
    });
    for (const acceptance of input.waivers) {
      await options.waivers.sign(mutation(gymId), { ...acceptance, memberId: id }, { timezone, ipAddress });
    }
    const changed = await scope(gymId, async tx => {
      const [m] = await tx.select().from(members).where(eq(members.id, id)).for('update');
      if (!m || m.anonymizedAt || !['prospect', 'visitor'].includes(m.status)) return missing();
      if (!await signedLinkWaiversComplete(tx, [id])) throw new AppError('conflict', 'Review all current waivers before submitting');
      if (m.status === 'visitor') return false;
      await tx.update(members).set({ status: 'visitor', revision: m.revision + 1 }).where(eq(members.id, id));
      await audit(tx, gymId, request.action ?? 'public.drop_in.received', id);
      if (request.source && request.source !== 'drop_in') await relabelLead(tx, gymId, id, request.source, clock.now());
      return true;
    });
    // The member is this admission's own new prospect, so it normally holds no portal waitlist entry; the recovery job
    // promotes any it gained while a partly signed admission waited.
    if (changed && request.notice !== false) await notifyStaff(gymId, { kind: 'drop-in', memberId: id }, request.requestId);
    return id;
  }
  return {
    templates, required, prospect, completeAdmission,
    /** The applicant bounds every public intake applies (dates, lengths, no line breaks), before anything is read. */
    checkApplicant: applicant,
    cleanup: options.uploadsFor ? createDropInCleanup({ scope, clock, uploadsFor: options.uploadsFor }) : undefined,
    document: (gymId: string, templateId: string, pageOrigin?: string) => options.waivers.document(gymId, templateId, true, pageOrigin),
    async config(gymId: string) {
      // One short transaction on one connection; a missing gym fails on the settings read before the fee is read.
      const { gym, dropInFee } = await scope(gymId, async tx => {
        const gym = await readPublicBranding(tx, gymId);
        return { gym, dropInFee: await options.dropInFeeFor?.(gymId, tx) ?? null };
      });
      return c.publicPageConfigResponseSchema.parse({ data: { gym, dropInFee } });
    },
    contact: publicContactReader(scope),
    /** Only the hash of the current immutable logo key identifies the image. */
    async logo(gymId: string, version: string) {
      const gym = await scope(gymId, tx => readGymSettings(tx, gymId)), key = gym.branding.logoKey;
      if (!key || !options.uploadsFor || version !== logoVersion(key)) return missing();
      return serveGymImage(await options.uploadsFor(gymId), gymId, key);
    },
    /** The gym's brand stylesheet for one kind of screen. */
    async brandCss(gymId: string, screen: BrandScreen) {
      return brandCss((await scope(gymId, tx => readGymSettings(tx, gymId))).branding, screen);
    },
    /** Only the current display background is served, and only from the gym's own brand folder. */
    async displayBackground(gymId: string, version: string) {
      const key = (await scope(gymId, tx => readGymSettings(tx, gymId))).branding.displayBackgroundKey;
      if (!key || !options.uploadsFor || displayBackgroundVersion(key) !== version) return missing();
      return serveGymImage(await options.uploadsFor(gymId), gymId, key, displayBackgroundPrefix(gymId));
    },
    /** Only a font the brand keeps (those it chooses; in a demo sandbox, earlier ones too) is served, from the gym's own brand folder. */
    async brandFont(gymId: string, version: string) {
      const { uploadedFonts } = (await scope(gymId, tx => readGymSettings(tx, gymId))).branding;
      const key = uploadedFonts?.find(font => brandFontVersion(font.key) === version)?.key;
      if (!key?.startsWith(brandFontPrefix(gymId)) || !options.uploadsFor) throw new AppError('not_found', 'Font not found');
      const uploads = await options.uploadsFor(gymId), info = await uploads.head(key);
      const stream = info && !info.deletedAt && info.size <= c.maxWebsiteDesignAssetBytes ? await uploads.get(key) : null;
      if (!stream) throw new AppError('not_found', 'Font not found');
      return stream;
    },
    displayBackgrounds: createDisplayBackgrounds({ scope, clock, ...(options.uploadsFor ? { uploadsFor: options.uploadsFor } : {}) }),
    /** `language`: the one the visitor chose with the switcher, kept on the new member and lead. */
    async trial(gymId: string, body: unknown, timezone: string, requestId?: string, language?: string) {
      const id = await prospect(gymId, c.publicTrialRequestSchema.parse(body), timezone, { action: 'public.trial.received', source: 'trial_form', language });
      await notifyStaff(gymId, { kind: 'trial', memberId: id }, requestId);
      return received();
    },
    async admit(gymId: string, body: unknown, timezone: string, language?: string) {
      const input = c.publicAdmissionSchema.parse(body); applicant(input, timezone);
      // Signers sent with the admission, and the guardian rule for them, are refused here, before anything is
      // reserved or written.
      if (input.signers) checkSigners(input.signers.map(signer => ({ signer })));
      if (input.signers && needsGuardian(input.member.dateOfBirth, clock.now(), timezone) && input.signers.some(signer => signer.kind !== 'guardian'))
        throw new AppError('invalid_request', waiverValidation('guardian'));
      await current(gymId, input.signatures);
      const images = input.signatures.map(s => Buffer.from(s.pngBase64, 'base64'));
      images.forEach(validateSignatureImage);
      await reserveIntake({ gymId, timezone, now: clock.now().getTime(), participants: 1, signatureBytes: images.reduce((total, image) => total + image.length, 0) });
      const { id } = await intake(gymId, input, 'public.drop_in.admitted', 'drop_in', undefined, language);
      const data = [];
      for (const [i, accepted] of input.signatures.entries()) {
        const image = await options.waivers.uploadSignature(mutation(gymId), id, images[i]!);
        data.push({ templateId: accepted.templateId, templateVersion: accepted.templateVersion, ...image });
      }
      return { data };
    },
    async dropIn(gymId: string, body: unknown, timezone: string, ipAddress: string, requestId?: string) {
      await completeAdmission(gymId, c.publicDropInRequestSchema.parse(body), { timezone, ipAddress, requestId });
      return received();
    },
  };
}
export type PublicPagesService = ReturnType<typeof createPublicPagesService>;
