// SPDX-License-Identifier: AGPL-3.0-only
import { forHousehold, HouseholdAccessError } from '@plaingym/db';
import { AppError } from '@plaingym/shared';
import { portalSignedLinkDataSchema, type PortalSignedLinkData, type WaiverSignRequest } from '@plaingym/shared/contracts';
import type { RequestContext } from '../../core/context.js';
import { templateDocument, type WaiversService } from '../../areas/waivers/waivers.js';
import type { createSignedLinkCheckout } from '../../areas/billing/signed-link-checkout.js';
import { createAnnouncementUnsubscribeService } from '../../areas/announcements/unsubscribe.js';

export interface LinkPageOptions {
  scope?: typeof forHousehold;
  waivers: Pick<WaiversService, 'uploadSignedLink' | 'signSignedLink' | 'completeSignedLink' | 'document'>;
  checkout: ReturnType<typeof createSignedLinkCheckout>;
}
export function linkPrincipal(context: RequestContext) {
  const p = context.principal;
  if (p.kind !== 'signed_link' || p.gymId !== context.gym.gymId) throw new AppError('not_found', 'Link not found');
  return p;
}
export function createLinkPageService(options: LinkPageOptions) {
  const scope = options.scope ?? forHousehold;
  const announcements = createAnnouncementUnsubscribeService({ scope });
  /**
   * The link's answer returns the newest signature per member and current template, all in one read, so repeated
   * signatures neither hide a signed template nor add reads. Checks before an action omit signatures and cards they do not use.
   */
  async function load(context: RequestContext, withSignatures: boolean): Promise<PortalSignedLinkData> {
    const p = linkPrincipal(context);
    if (p.link.purpose === 'unsubscribe') return { purpose: 'unsubscribe', ...await announcements.read(p.gymId, p.linkId, context.clock) };
    try {
      return await scope({ kind: 'signed_link', gymId: p.gymId, linkId: p.linkId, now: context.clock.now() }, async q => {
        if (p.link.purpose === 'pay_invoice') {
          const [i] = await q.invoice(p.link.invoiceId);
          if (!i || i.status === 'draft') throw new AppError('not_found', 'Invoice not found');
          const lines = await q.invoiceLines(i.id);
          return portalSignedLinkDataSchema.parse({ purpose: 'pay_invoice', invoice: {
            invoice: { id: i.id, number: i.number, kind: i.kind, status: i.status, dueOn: i.dueOn, amountCents: i.amountCents, currency: i.currency, paidAt: i.paidAt?.toISOString() ?? null },
            lines: lines.map(l => ({ id: l.id, kind: l.kind, description: l.description, amountCents: l.amountCents, currency: l.currency, quantity: l.quantity,
              taxRateMillionths: l.taxRateMillionths, taxInclusive: l.taxInclusive })),
          } });
        }
        if (p.link.purpose === 'update_card') return { purpose: 'update_card', paymentMethods: await q.paymentMethods() };
        const people = p.link.purpose === 'sign_waiver' ? await q.member(p.link.memberId) : await q.members();
        if (p.link.purpose === 'sign_waiver' && people.length !== 1) throw new AppError('not_found', 'Member not found');
        const members = people.map(m => ({ id: m.id, firstName: m.firstName, lastName: m.lastName, dateOfBirth: m.dateOfBirth, revision: m.revision }));
        const templates = (await q.waiverTemplates()).map(t => ({ id: t.id, name: t.name, body: t.body, ...templateDocument(t), kind: t.kind, version: t.version, retiredAt: null, createdAt: t.createdAt.toISOString() }));
        const signatures: Extract<PortalSignedLinkData, { purpose: 'sign_waiver' }>['signatures'] = withSignatures
          ? (await q.latestSignatures(members.map(m => m.id), templates.map(t => t.id)))
            .map(row => ({ ...row, signedAt: row.signedAt.toISOString() }))
            .sort((a, b) => b.signedAt.localeCompare(a.signedAt) || b.id.localeCompare(a.id))
          : [];
        return portalSignedLinkDataSchema.parse(p.link.purpose === 'sign_waiver'
          ? { purpose: p.link.purpose, member: members[0], templates, signatures }
          : { purpose: p.link.purpose, members, templates, signatures, paymentMethods: withSignatures ? await q.paymentMethods() : [] });
      });
    } catch (error) {
      if (error instanceof HouseholdAccessError) throw new AppError('not_found', 'Link not found');
      throw error;
    }
  }
  const read = (context: RequestContext) => load(context, true);
  async function member(context: RequestContext, memberId?: string) {
    const data = await load(context, false);
    if (data.purpose === 'sign_waiver' && (!memberId || memberId === data.member.id)) return data.member.id;
    if (data.purpose === 'onboarding' && data.members.some(m => m.id === memberId)) return memberId!;
    throw new AppError('not_found', 'Member not found');
  }
  return {
    read,
    async announcementPreference(context: RequestContext, optedOut: boolean) {
      const p = linkPrincipal(context);
      if (p.link.purpose !== 'unsubscribe') throw new AppError('not_found', 'Link not found');
      return { purpose: 'unsubscribe' as const, ...await announcements.set(p.gymId, p.linkId, optedOut, context.clock) };
    },
    async document(context: RequestContext, templateId: string, pageOrigin?: string) {
      const data = await load(context, false), p = linkPrincipal(context);
      if (!('templates' in data) || !data.templates.some(template => template.id === templateId)) throw new AppError('not_found', 'Document not found');
      return options.waivers.document(p.gymId, templateId, true, pageOrigin);
    },
    async completeWaiverOnOpen(context: RequestContext) {
      const data = await load(context, false), p = linkPrincipal(context);
      if (data.purpose !== 'sign_waiver') return false;
      return options.waivers.completeSignedLink(p.gymId, p.linkId, data.member.id);
    },
    async upload(context: RequestContext, pngBase64: string, memberId?: string) {
      const id = await member(context, memberId), p = linkPrincipal(context);
      return options.waivers.uploadSignedLink(p.gymId, p.linkId, id, Buffer.from(pngBase64, 'base64'));
    },
    async sign(context: RequestContext, input: Omit<WaiverSignRequest, 'memberId'> & { memberId?: string }) {
      const id = await member(context, input.memberId), p = linkPrincipal(context);
      return options.waivers.signSignedLink(p.gymId, p.linkId, { ...input, memberId: id }, { timezone: context.gym.timezone, ipAddress: context.clientIp ?? 'unknown' });
    },
    async checkout(context: RequestContext) {
      const data = await load(context, false), p = linkPrincipal(context);
      if (data.purpose === 'sign_waiver' || data.purpose === 'unsubscribe') throw new AppError('not_found', 'Link not found');
      return options.checkout.start(p.gymId, p.linkId);
    },
    async complete(context: RequestContext, sessionId: string | null, keepCard = false) {
      const data = await load(context, false), p = linkPrincipal(context);
      if (data.purpose === 'sign_waiver' || data.purpose === 'unsubscribe') throw new AppError('not_found', 'Link not found');
      return options.checkout.complete(p.gymId, p.linkId, sessionId, keepCard && data.purpose === 'onboarding');
    },
    /** Whether a payment link's invoice waits for the gym to check a payment the payer already made. */
    async paymentWaiting(context: RequestContext) {
      const p = linkPrincipal(context);
      return p.link.purpose === 'pay_invoice' && await options.checkout.waiting(p.gymId, p.linkId);
    },
    /** The saved default method an onboarding link offers to keep, masked; null for every other link. */
    async keepableCard(context: RequestContext) {
      const p = linkPrincipal(context);
      if (p.link.purpose !== 'onboarding') return null;
      return options.checkout.keepableCard(p.gymId, p.linkId);
    },
  };
}
export type LinkPageService = ReturnType<typeof createLinkPageService>;
