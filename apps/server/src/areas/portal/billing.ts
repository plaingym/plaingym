// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from 'node:crypto';
import { forHousehold, uuidv7 } from '@plaingym/db';
import { AppError, type Clock, type Translator } from '@plaingym/shared';
import { cardChargeIssue } from '@plaingym/shared/money';
import {
  portalClassCreditsResponseSchema, portalInvoiceDetailSchema, portalInvoiceListQuerySchema, portalInvoiceSchema, portalPaymentMethodsResponseSchema,
  type PortalInvoice, type PortalInvoiceDetail,
} from '@plaingym/shared/contracts';
import type { MemberHouseholdContext, PortalIdentity } from '../../core/interfaces/member-household.js';
import { notFound } from '../../core/interfaces/common.js';
import { clock as defaultClock } from '../../core/clock.js';
import { createContextTranslator, currentFormattingLocale } from '../../core/language.js';
import { formatMoney } from '../../core/money.js';
import type { Uploads } from '../../infra/storage/index.js';
import { renderPdf, type PdfInput } from '../../infra/pdf/index.js';
import { DemoUploads } from '../../demo/uploads.js';
import { formatCount } from '../../infra/pdf/count.js';
import type { CheckoutSession } from '../../infra/payments/index.js';
import type { CheckoutReturn } from '../billing/signed-link-checkout.js';
import { createMemberHouseholdContext } from '../members/household-users.context.js';
import { householdReader, type HouseholdQueries } from './household.js';
import { createSignedLinksService } from '../links/service.js';
import { createSettingsService } from '../settings/settings.js';

type InvoiceRow = Awaited<ReturnType<HouseholdQueries['invoicePage']>>['rows'][number];
type LineRow = Awaited<ReturnType<HouseholdQueries['invoiceLines']>>[number];
/** The signed-link Checkout service (C2.4), shared with `/l/*`: customer creation, card-saving policy and recovery. */
export interface PortalCheckout {
  start(gymId: string, linkId: string, renewed?: boolean, flow?: CheckoutReturn, portal?: boolean): Promise<{ session: CheckoutSession; expiresAt: string }>;
}
export interface PortalBillingOptions {
  households?: MemberHouseholdContext; householdScope?: typeof forHousehold; clock?: Clock;
  links?: Pick<ReturnType<typeof createSignedLinksService>, 'create' | 'createCardLink' | 'revoke' | 'get' | 'unusedBy'>;
  checkout: () => PortalCheckout;
  uploadsFor: () => (gymId: string) => Promise<Uploads>;
  render?: typeof renderPdf;
  t?: Translator;
  /** The gym's display name for receipts; defaults to the gym settings. */
  gymName?: (gymId: string) => Promise<string>;
}
/** A started Checkout and the internal link it belongs to; the token never reaches the browser's page script. */
export interface PortalCheckoutStart { session: CheckoutSession; expiresAt: string; linkId: string; token: string }
const receiptStatuses = new Set(['paid', 'partially_refunded', 'refunded']);
/** Long enough to finish a Checkout; the session itself expires within 23 hours. */
const checkoutLinkLifetimeMs = 24 * 60 * 60 * 1000;
/** Whether `link` is older than `than`, in the order that decides which of two starts is newer: creation time, then ID. */
function mintedBefore(link: { id: string; createdAt: string }, than: { id: string; createdAt: string }) {
  const apart = Date.parse(link.createdAt) - Date.parse(than.createdAt);
  return apart < 0 || (apart === 0 && link.id < than.id);
}

export function createPortalBillingService(options: PortalBillingOptions) {
  const households = options.households ?? createMemberHouseholdContext(), scope = options.householdScope ?? forHousehold;
  const clock = options.clock ?? defaultClock, links = options.links ?? createSignedLinksService({ clock });
  const t = options.t ?? createContextTranslator();
  const gymName = options.gymName ?? (async (gymId: string) => (await createSettingsService({ clock }).get(gymId)).name);
  const read = householdReader(scope);
  /** Invoices, cards and payment actions require the payer, with the household grant checked again in every query. */
  const payer = (identity: PortalIdentity) => households.requirePayer(identity, 'billing.manage');
  const invoice = (row: InvoiceRow): PortalInvoice => portalInvoiceSchema.parse({ id: row.id, number: row.number, kind: row.kind, status: row.status,
    dueOn: row.dueOn, amountCents: row.amountCents, currency: row.currency, paidAt: row.paidAt?.toISOString() ?? null,
    ...(row.reversedCents > 0 ? { reversedCents: row.reversedCents } : {}) });
  const line = (row: LineRow) => ({ id: row.id, kind: row.kind, description: row.description, amountCents: row.amountCents,
    currency: row.currency, quantity: row.quantity, taxRateMillionths: row.taxRateMillionths, taxInclusive: row.taxInclusive });
  async function detail(identity: PortalIdentity, invoiceId: string): Promise<PortalInvoiceDetail> {
    await payer(identity);
    return read(identity, async queries => {
      const [row] = await queries.invoice(invoiceId);
      if (!row || row.status === 'draft') notFound();
      return portalInvoiceDetailSchema.parse({ invoice: invoice(row), lines: (await queries.invoiceLines(row.id)).map(line) });
    });
  }
  /**
   * Mints a single-use link for this household, never shown to anyone, and starts the shared Checkout for it. A `flow`
   * gives the Checkout its own return pages; without one, Stripe returns to `/l/return`.
   */
  async function checkout(identity: PortalIdentity, request: { purpose: 'pay_invoice'; invoiceId: string } | { purpose: 'update_card' },
    flow?: CheckoutReturn): Promise<PortalCheckoutStart> {
    const input = { householdId: identity.householdId, expiresAt: new Date(clock.now().getTime() + checkoutLinkLifetimeMs).toISOString() };
    // The cleanup below finds every older link only if older links commit first, so a login's card links are created one at a
    // time. An invoice needs no such order: an older start that comes late finds the newer one's Checkout and is refused.
    const created = request.purpose === 'update_card' ? await links.createCardLink(identity.gymId, identity.userId, { ...input, ...request })
      : await links.create({ gymId: identity.gymId, actor: { kind: 'user', userId: identity.userId } }, { ...input, ...request });
    const system = { gymId: identity.gymId, actor: { kind: 'system' as const } };
    const mine = (inProgress = false) => links.unusedBy(identity.gymId, { householdId: identity.householdId, purpose: request.purpose,
      createdBy: identity.userId, inProgress, ...(request.purpose === 'pay_invoice' ? { invoiceId: request.invoiceId } : {}) });
    let started: Awaited<ReturnType<PortalCheckout['start']>>;
    try { started = await options.checkout().start(identity.gymId, created.link.id, false, flow, true); }
    catch (error) {
      let answer: unknown = error;
      // A newer start by this login revoked this start's link once its own Checkout opened: say so, not 404.
      if (error instanceof AppError && error.code === 'not_found') {
        const own = await links.get(identity.gymId, created.link.id).catch(() => null);
        if (own?.revokedAt) {
          const others = await mine(true).catch(() => null);
          if (others?.some(link => mintedBefore(created.link, link))) {
            answer = new AppError('conflict', 'Another Checkout was started at the same time', { reason: ['checkout_in_progress'] });
          }
        }
      }
      await links.revoke(system, created.link.id).catch(() => undefined);
      throw answer;
    }
    // Only the newest attempt stays usable: earlier unused links from this login for the same purpose are revoked.
    // A newer link is left alone, since its start may still be running; if that start opens its Checkout, it revokes this one.
    // A payment or card from an older Checkout is still recorded by the webhook; only its link page closes.
    for (const link of await mine()) if (mintedBefore(link, created.link)) await links.revoke(system, link.id).catch(() => undefined);
    return { ...started, linkId: created.link.id, token: created.token };
  }
  return {
    async classCredits(identity: PortalIdentity) {
      // Erased members keep their lots, but like every portal member read they're hidden.
      const visible = new Set((await households.resolve(identity)).visibleMemberIds);
      const rows = (await read(identity, queries => queries.classCredits(clock.now()))).filter(row => visible.has(row.memberId));
      return portalClassCreditsResponseSchema.shape.data.parse(rows.map(row => ({ ...row, soonestExpiry: row.soonestExpiry?.toISOString() ?? null })));
    },
    async list(identity: PortalIdentity, input: unknown) {
      const query = portalInvoiceListQuerySchema.parse(input);
      await payer(identity);
      const { rows, total } = await read(identity, queries => queries.invoicePage({ status: query.status }, query));
      return { data: rows.map(invoice), pagination: { limit: query.limit, offset: query.offset, total } };
    },
    get: detail,
    /** A five-minute receipt link, in the request's language and formats; ordinary copies are swept and demo copies are cached. */
    async receipt(identity: PortalIdentity, invoiceId: string, timezone: string) {
      const { invoice: row, lines } = await detail(identity, invoiceId);
      if (!row.paidAt || !receiptStatuses.has(row.status)) throw new AppError('conflict', 'Invoice has no receipt yet');
      const locale = currentFormattingLocale();
      const money = (cents: number) => formatMoney(cents, row.currency, locale);
      const paidAt = new Date(row.paidAt), gym = await gymName(identity.gymId);
      const refundedCents = await read(identity, queries => queries.invoiceRefundedAmount(row.id));
      const input: PdfInput = { title: t('portal/billing:receiptTitle', { number: row.number }), createdAt: paidAt,
        footer: t('portal/billing:receiptFooter', { gym, number: row.number }), blocks: [
          { kind: 'text', text: gym, size: 14 },
          { kind: 'text', text: t('portal/billing:receiptTitle', { number: row.number }), size: 18 },
          { kind: 'text', text: t('portal/billing:receiptPaid', { date: new Intl.DateTimeFormat(locale, { timeZone: timezone, dateStyle: 'medium' }).format(paidAt) }) },
          ...lines.map(item => ({ kind: 'text' as const, text: `${item.description} × ${formatCount(item.quantity, locale)}: ${money(item.amountCents)}` })),
          { kind: 'text', text: t('portal/billing:receiptTotal', { amount: money(row.amountCents) }), size: 14 },
          ...(refundedCents > 0 ? [{ kind: 'text' as const, text: t('portal/billing:receiptRefunded', { amount: money(refundedCents) }) }] : []),
          ...(row.reversedCents ? [{ kind: 'text' as const, text: t('portal/billing:receiptReversed', { amount: money(row.reversedCents) }) }] : []),
          ...(row.status === 'paid' ? [] : [{ kind: 'text' as const, text: t('portal/billing:status_' + row.status) }]),
        ] };
      const uploads = await options.uploadsFor()(identity.gymId), render = () => (options.render ?? renderPdf)(input);
      const freshKey = () => `${identity.gymId}/receipts/${row.id}/${uuidv7(clock.now().getTime())}.pdf`;
      let key: string;
      if (uploads instanceof DemoUploads) {
        // One immutable copy per receipt content, shared by repeated requests and changed after a refund.
        const digest = createHash('sha256').update(JSON.stringify(input)).digest('hex');
        key = await uploads.receiptPdf(`${identity.gymId}/receipts/${row.id}/${digest}.pdf`, render, freshKey);
      } else {
        key = freshKey();
        const bytes = await render();
        try { await uploads.put(key, bytes, 'application/pdf'); }
        catch (error) { if (error instanceof AppError && error.code === 'forbidden') throw new AppError('unavailable', 'Receipts are not available'); throw error; }
        await uploads.markDeleted(key);
      }
      const url = await uploads.signedUrl(key, 300);
      if (!url) throw new AppError('unavailable', 'Receipt is not available');
      return { url, expiresAt: new Date(clock.now().getTime() + 300_000).toISOString() };
    },
    /**
     * Invoice state changes only through the invoice transitions, when the Checkout's payment is recorded. A caller with
     * its own page passes a `flow` naming its return pages.
     */
    async pay(identity: PortalIdentity, invoiceId: string, flow?: CheckoutReturn) {
      const { invoice: row } = await detail(identity, invoiceId);
      if (!['open', 'past_due'].includes(row.status)) throw new AppError('conflict', 'Invoice cannot be paid');
      if (row.amountCents === 0) throw new AppError('conflict', 'No payment is needed');
      const issue = cardChargeIssue(row.amountCents, row.currency);
      if (issue) throw new AppError('conflict', 'Contact the gym to arrange a manual payment; this invoice cannot be paid by card', { reason: [issue] });
      return checkout(identity, { purpose: 'pay_invoice', invoiceId: row.id }, flow);
    },
    async paymentMethods(identity: PortalIdentity) {
      await payer(identity);
      const rows = (await read(identity, queries => queries.paymentMethods()))
        .sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.id.localeCompare(b.id));
      return portalPaymentMethodsResponseSchema.shape.data.parse(rows);
    },
    /** Checkout in setup mode; the shared idempotent card writer records the card from the webhook or a verified return. */
    async updateCard(identity: PortalIdentity) {
      await payer(identity);
      // The card grant comes from the household boundary too, before a link is minted outside it.
      await read(identity, queries => queries.paymentMethods());
      return checkout(identity, { purpose: 'update_card' });
    },
  };
}
export type PortalBillingService = ReturnType<typeof createPortalBillingService>;
