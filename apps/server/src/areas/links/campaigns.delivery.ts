// SPDX-License-Identifier: AGPL-3.0-only
import { createHash, randomBytes } from 'node:crypto';
import { and, eq, like, ne, or } from 'drizzle-orm';
import { invoices, signedLinks, smsDeliveries, type forGym, type Transaction, uuidv7, writeAudit } from '@plaingym/db';
import type { Clock } from '@plaingym/shared';
import { deliveryAcceptance, type Email } from '../../infra/email/index.js';
import { createGymSettingsAccessor } from '../settings/settings.js';
import { householdNoticePhones } from '../members/sms-recipients.js';
import { createSmsDeliveries, DeliveryError, MemberSms, onceResolver, type RecordedSmsResult } from '../../infra/sms/index.js';
import { smsInFlightMs } from '../../infra/sms/deliveries.js';
import { escapeLike } from '../../lib/escape-like.js';
import { checkoutInProgress, credentialDisclosed, deliveryBlocked, deliveryHistory } from './campaigns.attempts.js';
import { campaignRecipient, completeCampaignIn } from './campaigns.model.js';
import { deliverSignedLink, householdBoundSmsResolver, validateSignedLinkDelivery, validateSignedLinkOrigin,
  type SignedLinkDelivery, type SignedLinkSmsDelivery, type PreparedSignedLinkSmsDelivery } from './service.delivery.js';
import { revokeSignedLinkIn } from './service.js';
import { recipientLocale } from './recipient-locale.js';
import { withLocale } from '../../core/context-locale.js';

/** The request is fulfilled when its invoice no longer needs payment, including payment outside this link. */
async function completeClosedInvoiceIn(tx: Transaction, gymId: string, row: typeof signedLinks.$inferSelect, now: Date) {
  if (row.purpose !== 'pay_invoice') return false;
  const [invoice] = await tx.select({ status: invoices.status }).from(invoices).where(and(
    eq(invoices.id, row.invoiceId!), eq(invoices.householdId, row.householdId))).for('update');
  if (!invoice || ['open', 'past_due'].includes(invoice.status)) return false;
  await tx.update(signedLinks).set({ usedAt: now }).where(eq(signedLinks.id, row.id));
  await writeAudit(tx, { gymId, actorKind: 'system', action: 'signed_link.used', targetType: 'signed_link', targetId: row.id,
    after: { reason: 'invoice_closed', status: invoice.status }, occurredAt: now });
  await completeCampaignIn(tx, gymId, row.campaignId, now);
  return true;
}
/** Locks a campaign's link, before its invoice. `no key update` lets through a Checkout start that holds the invoice and
 * writes a row naming this link (its foreign key check), which would otherwise deadlock with the invoice lock. */
async function lockedRecipient(tx: Transaction, campaignId: string, linkId: string) {
  const [row] = await tx.select().from(signedLinks).where(and(eq(signedLinks.id, linkId), eq(signedLinks.campaignId, campaignId)))
    .for('no key update');
  return row;
}
/** Recheck under the link lock before customer matching or any delivery preparation. */
export function completeClosedCampaignInvoice(options: { scope: typeof forGym; clock: Clock }, gymId: string, campaignId: string, linkId: string) {
  return options.scope(gymId, async tx => {
    const row = await lockedRecipient(tx, campaignId, linkId);
    if (!row || campaignRecipient(row, options.clock.now()).state !== 'pending') return true;
    return completeClosedInvoiceIn(tx, gymId, row, options.clock.now());
  });
}

/** Reissue the existing recipient credential; reminders never add recipients or extend their expiry. */
export async function deliverCampaignLink(options: { scope: typeof forGym; clock: Clock; delivery: SignedLinkDelivery;
  smsDelivery?: SignedLinkSmsDelivery; smsPhoneDigest?: (phone: string) => string },
  gymId: string, campaignId: string, linkId: string, occurrence: string) {
  const { scope, clock, delivery } = options;
  const [candidate] = await scope(gymId, tx => tx.select({ purpose: signedLinks.purpose }).from(signedLinks)
    .where(and(eq(signedLinks.id, linkId), eq(signedLinks.campaignId, campaignId))));
  if (candidate?.purpose === 'unsubscribe') return;
  const gym = await createGymSettingsAccessor({ scope }).get(gymId);
  let prepared;
  if (gym.memberEmailsEnabled) try {
    prepared = await delivery.prepare(gymId);
    validateSignedLinkDelivery(prepared, gymId);
  } catch (error) {
    prepared = undefined;
    await scope(gymId, tx => writeAudit(tx, { gymId, actorKind: 'system', action: 'link_campaign.delivery_cancelled',
      targetType: 'signed_link', targetId: linkId, after: { campaignId, occurrence }, occurredAt: clock.now() }));
    // With member email enabled, missing or temporarily broken SMTP must retain the email job's retries.
    throw error;
  }
  let preparedSms: PreparedSignedLinkSmsDelivery | undefined;
  if (candidate?.purpose === 'update_card' && options.smsDelivery && options.smsPhoneDigest && gym.memberSmsEnabled) try {
    preparedSms = await options.smsDelivery.prepare(gymId);
    validateSignedLinkOrigin(preparedSms, gymId);
  } catch (error) {
    preparedSms = undefined;
    await scope(gymId, tx => writeAudit(tx, { gymId, actorKind: 'system', action: 'link_campaign.sms_prepare_failed',
      targetType: 'signed_link', targetId: linkId, after: { campaignId, occurrence }, occurredAt: clock.now() }));
    if (!prepared) throw error;
  }
  if (!prepared && !preparedSms) {
    // Member email was switched off after the send handler's check, and no text applies: record the skip.
    await scope(gymId, tx => writeAudit(tx, { gymId, actorKind: 'system', action: 'link_campaign.delivery_skipped',
      targetType: 'signed_link', targetId: linkId, after: { campaignId, occurrence, reason: 'member_emails_disabled' }, occurredAt: clock.now() }));
    return;
  }
  // A public format marker permits replacement guidance without retaining old secrets or their hashes.
  // It grants no authority: resolution still requires the complete token's current stored hash.
  const token = 'campaign_' + randomBytes(32).toString('base64url');
  const tokenHash = createHash('sha256').update(token).digest('hex');
  const reservationId = uuidv7(clock.now().getTime());
  const reserve = (mode: 'link' | 'manual' | 'skip') => scope(gymId, async tx => {
    const row = await lockedRecipient(tx, campaignId, linkId);
    if (!row || row.purpose === 'unsubscribe' || campaignRecipient(row, clock.now()).state !== 'pending') return;
    if (await completeClosedInvoiceIn(tx, gymId, row, clock.now())) return;
    const history = await deliveryHistory(tx, gymId, [linkId]);
    if (checkoutInProgress(history, linkId, clock.now())) {
      await writeAudit(tx, { gymId, actorKind: 'system', action: 'link_campaign.delivery_deferred',
        targetType: 'signed_link', targetId: linkId, after: { campaignId, occurrence }, occurredAt: clock.now() });
      return;
    }
    if (deliveryBlocked(history, linkId, occurrence, clock.now(), gym.timezone)) return;
    let revokeUndisclosed = false;
    if (mode === 'link') await tx.update(signedLinks).set({ tokenHash }).where(eq(signedLinks.id, linkId));
    else {
      const disclosed = credentialDisclosed(history, linkId);
      if (!disclosed && mode === 'skip') await revokeSignedLinkIn(tx, { gymId, actor: { kind: 'system' } }, linkId, clock.now());
      revokeUndisclosed = !disclosed && mode === 'manual';
    }
    await writeAudit(tx, { gymId, actorKind: 'system', action: 'link_campaign.delivery_reserved',
      targetType: 'signed_link', targetId: linkId, after: { campaignId, occurrence, reservation: reservationId, mode }, occurredAt: clock.now() });
    return { previousHash: row.tokenHash, mode, revokeUndisclosed };
  });
  let reservation: Awaited<ReturnType<typeof reserve>>;
  let outcome = 'sent', transportEntered = false, transportSuppressed = false, failure: unknown;
  // Observe the shared delivery's existing transport boundary. All sending and its last-moment
  // switch/recipient checks still live in service.delivery; no second outbound call site is added.
  const observed: Email | undefined = prepared && { sendEmail: new Proxy(prepared.email.sendEmail, {
    apply(send, _receiver, args) {
      transportEntered = true;
      return (Reflect.apply(send, prepared.email, args) as ReturnType<Email['sendEmail']>).then(result => {
        transportSuppressed = result.status !== 'sent';
        return result;
      });
    },
  }) };
  try {
    // A completion or revoke committed during preparation stops the queued send before anything is reserved.
    const [current] = await scope(gymId, tx => tx.select().from(signedLinks).where(eq(signedLinks.id, linkId)));
    if (current && current.purpose !== 'unsubscribe' && current.campaignId === campaignId && campaignRecipient(current, clock.now()).state === 'pending') {
      const disclosed = prepared && observed ? await deliverSignedLink({ scope, context: { gymId, actor: { kind: 'system' } }, link: campaignRecipient(current, clock.now()).link, token,
        prepareSelected: async mode => { reservation = await reserve(mode); return !!reservation; },
        delivery: { ...prepared, email: observed }, noticeKey: 'links/campaigns:replacementNotice' })
        : (reservation = await reserve('link'), false);
      if (reservation && !disclosed) outcome = !prepared ? 'suppressed' : reservation.mode === 'skip' ? 'skipped' : 'manual';
    }
  } catch (error) {
    if (!reservation) throw error;
    if (!transportEntered || transportSuppressed) outcome = 'suppressed';
    // Only proof that no recipient got it permits a retry; SMTP can accept a message and lose the reply.
    else if (deliveryAcceptance(error) === 'not_accepted') { outcome = 'not_accepted'; failure = error; }
    else outcome = 'uncertain';
  }
  if (!reservation) return;
  let keepCredential = outcome === 'sent' || outcome === 'uncertain';
  // The token exists only in this send step. Text the same credential before it is discarded;
  // recording another link would split the campaign's completion tracking.
  if (preparedSms && reservation.mode === 'link') {
    const [row] = await scope(gymId, tx => tx.select().from(signedLinks).where(and(eq(signedLinks.id, linkId), eq(signedLinks.campaignId, campaignId))));
    if (row && campaignRecipient(row, clock.now()).state === 'pending') {
      const groups = await scope(gymId, tx => householdNoticePhones(tx, gymId, [row.householdId]));
      const deliveries = createSmsDeliveries({ scope, clock }), settings = createGymSettingsAccessor({ scope });
      const prefix = `links.campaign.sms:${campaignId}:${row.householdId}:${occurrence}:`;
      // The household's texts share one provider resolution; each still binds its own consent holders.
      const resolver = onceResolver(preparedSms.resolver, gymId);
      for (const group of groups) {
        let smsOutcome: 'sent' | 'unknown' | 'not_accepted' = 'not_accepted';
        try {
          const legacyKey = prefix + options.smsPhoneDigest!(group.phoneE164);
          const previous = await scope(gymId, tx => tx.select({ state: smsDeliveries.state, updatedAt: smsDeliveries.updatedAt })
            .from(smsDeliveries).where(and(eq(smsDeliveries.gymId, gymId), ne(smsDeliveries.state, 'not_accepted'),
              or(eq(smsDeliveries.key, legacyKey), like(smsDeliveries.key, escapeLike(prefix) + 'erased:%')))))
            .catch(() => { throw new DeliveryError('not_accepted', 'Campaign text history could not be read'); });
          // Erasure leaves only the legacy occurrence's IDs. An accepted or uncertain attempt still bars replay.
          if (previous.some(text => text.state === 'sending' && text.updatedAt.getTime() > clock.now().getTime() - smsInFlightMs))
            throw new DeliveryError('not_accepted', 'Campaign text is in flight');
          const recipientId = group.consentMemberIds[0] ?? row.householdId;
          const reader = await scope(gymId, tx => recipientLocale(tx, gymId, row.householdId, group.consentMemberIds[0]))
            .catch(() => { throw new DeliveryError('not_accepted', 'Campaign text recipient could not be read'); });
          const body = withLocale(reader, () => `${preparedSms.t('links/service:update_card.subject')}: ${new URL(`/l/${token}`, preparedSms.origin).href} ${preparedSms.t('links/campaigns:smsReplacementNotice')}`);
          const result: RecordedSmsResult = previous.length
            ? { status: 'skipped', state: previous.some(text => text.state === 'accepted') ? 'accepted' : 'unknown' }
            : await deliveries.send(gymId, prefix + recipientId,
              new MemberSms({ gymId, memberIds: group.consentMemberIds, householdIds: group.consentHouseholdIds,
                kind: 'notices', resolver: householdBoundSmsResolver(resolver, scope, gymId, row.householdId, group.consentMemberIds, 'update_card'), settings, scope, clock }),
              { to: group.phoneE164, body });
          if (result.status === 'sent') keepCredential = true;
          smsOutcome = result.status === 'sent' ? 'sent' : result.status === 'skipped' ? result.state === 'accepted' ? 'sent' : 'unknown' : 'not_accepted';
        } catch (error) {
          smsOutcome = deliveryAcceptance(error) === 'not_accepted' ? 'not_accepted' : 'unknown';
          if (smsOutcome === 'unknown') keepCredential = true;
          if (smsOutcome === 'not_accepted' && outcome !== 'sent' && outcome !== 'uncertain') {
            outcome = 'not_accepted'; failure = error;
          }
        }
        if (smsOutcome !== 'not_accepted') { outcome = smsOutcome === 'sent' ? 'sent' : outcome === 'sent' ? 'sent' : 'uncertain'; failure = undefined; }
        await scope(gymId, tx => writeAudit(tx, { gymId, actorKind: 'system', action: `link_campaign.sms_${smsOutcome}`,
          targetType: 'signed_link', targetId: linkId, after: { campaignId, occurrence }, occurredAt: clock.now() }));
      }
    }
  }
  const { previousHash, revokeUndisclosed, mode } = reservation;
  await scope(gymId, async tx => {
    // Only a notice that reached SMTP closes the credential; a suppressed one stays pending for the next reminder.
    if (revokeUndisclosed && (outcome === 'manual' || outcome === 'uncertain'))
      await revokeSignedLinkIn(tx, { gymId, actor: { kind: 'system' } }, linkId, clock.now());
    if (!keepCredential) {
      // A replay or definite non-send preserves the old credential. Never overwrite a newer attempt.
      await tx.update(signedLinks).set({ tokenHash: previousHash })
        .where(and(eq(signedLinks.id, linkId), eq(signedLinks.tokenHash, tokenHash)));
    }
    await writeAudit(tx, { gymId, actorKind: 'system', action: `link_campaign.delivery_${outcome}`,
      targetType: 'signed_link', targetId: linkId, after: { campaignId, occurrence }, occurredAt: clock.now() });
    // Release undisclosed link credentials too; the suppression outcome still consumes the occurrence and day.
    if (outcome === 'not_accepted' || (outcome === 'suppressed' && mode === 'link')) await writeAudit(tx, { gymId, actorKind: 'system', action: 'link_campaign.delivery_released',
      targetType: 'signed_link', targetId: linkId, after: { campaignId, occurrence, reservation: reservationId }, occurredAt: clock.now() });
  });
  if (failure !== undefined) throw failure;
}
