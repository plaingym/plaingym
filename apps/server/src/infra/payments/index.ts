// SPDX-License-Identifier: AGPL-3.0-only
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Clock } from '@plaingym/shared';
import { assertNoTransaction } from '@plaingym/shared/transaction';
import { clock as systemClock } from '../../core/clock.js';
import { matchesBillingEmail, matchesContactName, matchesContactPhone, type ClearCustomerEmail } from './email-erasure.js';
import { logWarn } from '../../core/log.js';
export { billingEmailDigest, billingEmailKeyId, contactNameDigest, contactPhoneDigests, matchesBillingEmail, type ClearCustomerEmail } from './email-erasure.js';

export type ChargeReference = { kind: 'charge' | 'checkout'; id: string };
export interface PaymentMetadata {
  readonly gymId: string;
  readonly linkId?: string;
  readonly invoiceId?: string;
  readonly attemptId?: string;
}
export interface ChargeIdentity {
  readonly paymentMethodType?: PaymentMethodType;
  readonly id: string;
  readonly amount: number;
  readonly currency: string;
  readonly customerId: string;
  readonly paymentMethodId?: string;
  /** The processor's charge for the latest confirmation (Stripe `latest_charge`), once one was attempted. */
  readonly latestChargeId?: string;
  readonly metadata: PaymentMetadata;
}
export type ChargeOutcome =
  /** `succeededAt`: when Stripe created the Charge that succeeded, so for a bank debit when it was started, not settled. */
  | (ChargeIdentity & { status: 'succeeded'; succeededAt?: Date })
  | (ChargeIdentity & { status: 'processing' })
  | (ChargeIdentity & { status: 'failed'; code: 'declined' | 'canceled' | 'provider_error' | 'insufficient_funds' | 'payment_method_unusable' })
  | (ChargeIdentity & { status: 'action_required'; code: 'authentication_required' })
  | (ChargeIdentity & { status: 'pending' })
  // `notForGym` is set when the processor holds the object for another gym or with no gym tag, never for a missing one.
  | { status: 'unknown'; reference: ChargeReference; notForGym?: true };
export interface CreateCharge {
  readonly amount: number;
  readonly currency: string;
  readonly customerId: string;
  readonly paymentMethodId: string;
  readonly mandateId?: string;
  readonly invoiceId: string;
  readonly attemptId: string;
  readonly idempotencyKey: string;
}
export interface CreateCustomer {
  readonly email: string;
  readonly name: string;
  readonly householdId: string;
  readonly idempotencyKey: string;
}
/** A customer found by email. A customer this app created names its household; an imported or dashboard one may not. */
export interface CustomerMatch {
  readonly id: string;
  readonly email: string;
  readonly householdId?: string;
}
/** Only an in-flight request using the same key can be retried automatically. */
export class CustomerCreationInProgress extends Error {
  constructor(options?: ErrorOptions) {
    super('Customer creation is in progress', options);
    this.name = 'CustomerCreationInProgress';
  }
}
/** The provider holds the customer ID, but the customer was deleted there: nothing can be charged or checked out with it. */
export class CustomerDeleted extends Error {
  constructor(options?: ErrorOptions) {
    super('Customer was deleted', options);
    this.name = 'CustomerDeleted';
  }
}
/**
 * The saved payment method is gone at the processor, or attached to no customer or to another one than the payer:
 * charging it again can never work. Raised before anything is created at the processor.
 */
export class PaymentMethodUnusable extends Error {
  constructor(options?: ErrorOptions) {
    super('Payment method is not attached to payer', options);
    this.name = 'PaymentMethodUnusable';
  }
}
export class BankDebitUnavailable extends Error {}
/** The provider refused an object, or its customer, as not this gym's. */
export class PaymentObjectNotForGym extends Error {}
/** The object, or its customer, carries no gym tag: a people import linked it untagged, and adoption tags it. */
export class PaymentObjectUntagged extends PaymentObjectNotForGym {
  constructor(options?: ErrorOptions) {
    super('Payment object has no gym metadata', options);
  }
}
/**
 * A customer whose ownership was checked (a payment method's own, or a Checkout's) was deleted at the provider. For a
 * payment method's own customer, nothing can charge the method for it any more.
 */
export class PaymentMethodCustomerDeleted extends PaymentObjectNotForGym {
  constructor(options?: ErrorOptions) {
    super('Customer was deleted', options);
  }
}
interface CheckoutOptions {
  readonly mode: 'payment' | 'setup';
  readonly bankDebit?: { type: 'us_bank_account' } | { type: 'acss_debit'; intervalDescription: string };
  readonly linkId?: string;
  readonly amount?: number;
  readonly currency?: string;
  readonly invoiceId?: string;
  readonly successUrl: string;
  readonly cancelUrl: string;
  readonly saveForOffSession: boolean;
  readonly idempotencyKey: string;
  /** When an open session stops accepting payment (30 minutes to 24 hours after creation). Omitted: the provider default. */
  readonly expiresAt?: Date;
}
export type CheckoutRequest = CheckoutOptions & { readonly customerId: string };
export interface CheckoutSession {
  readonly id: string;
  readonly mode: 'payment' | 'setup';
  readonly savesCard: boolean;
  readonly url: string;
  readonly status: 'open' | 'complete' | 'expired';
  readonly paymentStatus: 'paid' | 'unpaid' | 'no_payment_required';
  readonly mandateId?: string;
  readonly chargeId?: string;
  readonly setupId?: string;
  readonly paymentMethodId?: string;
  readonly customerId: string;
  readonly metadata: PaymentMetadata;
}
export type CheckoutExpiry =
  { status: 'expired' } | { status: 'already_completed'; session: CheckoutSession } | { status: 'uncertain' };
export interface Refund {
  readonly id: string;
  readonly chargeId: string;
  readonly amount: number;
  readonly currency: string;
  /** canceled: someone cancelled it at the processor before it completed (never after success); failed: it was
   * attempted and did not reach the payer. Neither returns money, and neither moves again. */
  readonly status: 'succeeded' | 'pending' | 'failed' | 'canceled';
  readonly metadata: PaymentMetadata;
  /** The local reservation this refund's own request named. A refund made outside the app, such as in the processor's
   * dashboard, has none. */
  readonly reservationId?: string;
}
/** reservationId is part of the idempotent request: a retry repeats it, or its absence, exactly. */
export interface RefundRequest {
  chargeId: string;
  amount: number;
  idempotencyKey: string;
  reservationId?: string;
}
export interface Dispute {
  readonly id: string;
  readonly chargeId: string;
  readonly amount: number;
  /** The currency of `amount`, when the processor names one: it may differ from the charge's. */
  readonly currency?: string;
  readonly status: 'open' | 'won' | 'lost' | 'closed';
}
export type PaymentMethodType = 'card' | 'us_bank_account' | 'acss_debit';
interface MethodIdentity {
  readonly id: string;
  readonly createdAt: Date;
  readonly customerId: string;
  readonly last4: string;
}
export interface CardPaymentMethod extends MethodIdentity {
  readonly type: 'card';
  readonly brand?: string;
  readonly expiresMonth: number;
  readonly expiresYear: number;
}
export interface BankPaymentMethod extends MethodIdentity {
  readonly type: 'us_bank_account' | 'acss_debit';
  readonly bankName?: string;
  readonly mandateId?: string;
}
export interface BankPaymentMethodForImport extends BankPaymentMethod {
  /** Stripe denied the read of this Canadian account's mandate. */
  readonly mandateReadDenied?: true;
}
/** Staff-supplied IDs can also refer to legacy cards. A known bank account that fails verification is unavailable. */
export type BankAccountImportRead = { status: 'found'; method: BankPaymentMethodForImport; householdId?: string }
  | { status: 'unavailable' } | null;
export type PaymentMethod = CardPaymentMethod | BankPaymentMethod;
export function hasBankLast4(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}$/.test(value);
}
export interface SetupOutcome {
  readonly id: string;
  readonly customerId: string;
  readonly status: 'succeeded' | 'pending' | 'action_required' | 'failed';
  readonly paymentMethodId?: string;
  readonly mandateId?: string;
  readonly metadata: PaymentMetadata;
}
export type PaymentObjectReference = {
  kind: 'charge' | 'checkout' | 'setup' | 'payment_method' | 'refund' | 'dispute';
  id: string;
};
export type PaymentObject =
  | { kind: 'charge'; object: ChargeOutcome }
  | { kind: 'checkout'; object: CheckoutSession }
  | { kind: 'setup'; object: SetupOutcome }
  | { kind: 'payment_method'; object: PaymentMethod }
  | { kind: 'refund'; object: Refund }
  | { kind: 'dispute'; object: Dispute };
export type PaymentObjectResult =
  | { status: 'found'; value: PaymentObject }
  // An incomplete bank method is identified only after the provider verifies its gym ownership.
  // missing: the processor answered that the object itself doesn't exist (never a parent, ownership or uncertain read).
  // Providers set it on refund reads.
  // refused: the one object the processor refuses to a key that may read every kind (only with `passRefused`), by its path.
  // It is this one or another behind it, such as a refund's charge, so objects refused for the same reason name the same one.
  | { status: 'unknown'; reference: PaymentObjectReference; incompleteBankMethod?: { customerId: string }; missing?: true; refused?: string };
export type PaymentChange =
  | { kind: 'charge'; changedAt: Date; object: ChargeOutcome }
  | { kind: 'checkout'; changedAt: Date; object: CheckoutSession }
  | { kind: 'refund'; changedAt: Date; object: Refund }
  | { kind: 'dispute'; changedAt: Date; object: Dispute }
  | { kind: 'setup'; changedAt: Date; object: SetupOutcome }
  | { kind: 'payment_method'; changedAt: Date; object: PaymentMethod };
export interface PaymentEvent {
  readonly id: string;
  readonly type: string;
  readonly gymId: string;
  readonly objectId: string;
  readonly objectKind: PaymentObjectReference['kind'];
}
/**
 * One event of the account's own history, in the key's mode. Its gym isn't checked: read the object with
 * `readPaymentObject` before taking the event in. It never carries the object, whose shape may be another API version's.
 */
export type ListedPaymentEvent = Omit<PaymentEvent, 'gymId'> & {
  readonly createdAt: Date;
  /** The path of the charge that names the event's payment and that the processor refuses, so `objectId` is that charge's. Only with `passRefused`. */
  readonly refused?: string;
};
export interface RefusedObjects {
  /**
   * Answer `refused` for an object the processor refuses by itself (400 or 403), instead of raising the refusal. Raised all
   * the same: an outage, a rate limit, a rejected key, and any refusal while the key can't list every kind of payment object.
   */
  readonly passRefused?: boolean;
}
export interface PaymentEventQuery extends RefusedObjects {
  readonly cursor?: string;
  /** At most 100, the default. */
  readonly limit?: number;
  /** Only these event types. */
  readonly types?: readonly string[];
}
export interface DetachOptions { readonly redactBillingDetails?: boolean }
/** Result of `clearCustomerEmail`: whether any email, name or phone matched, and the methods left holding the placeholder email. */
export interface ClearedCustomerEmail { matched: boolean; placeholderMethods: readonly string[]; failedMethods: readonly string[] }
export class CardImportRefused extends Error {}
/** The continuation card no longer exists in the customer's attached-card list. */
export class CardCursorRefused extends Error {}
export interface CustomerCardPage {
  readonly cards: readonly (CardPaymentMethod | BankPaymentMethodForImport)[];
  readonly nextCursor: string | null;
  /** Listed methods tagged for another gym or household; not imported. */
  readonly skippedForeign?: readonly { readonly id: string; readonly type: PaymentMethodType }[];
}
export interface CustomerCardQuery {
  readonly householdId?: string;
  readonly cursor?: string;
  readonly limit?: number;
  readonly types?: readonly PaymentMethodType[];
  readonly includeMandates?: boolean;
}
export interface Payments {
  /**
   * The key's mode, where the provider knows it. A test key can't see live-mode objects, so a live customer it reads
   * looks missing, exactly as one from another account does.
   */
  readonly keyMode?: 'test' | 'live' | undefined;
  /** Creates a customer owned by this gym and household; callers persist the key before calling. */
  createCustomer(request: CreateCustomer): Promise<{ id: string; email: string }>;
  createCharge(request: CreateCharge): Promise<{ id: string }>;
  confirmCharge(id: string, options: { idempotencyKey: string }): Promise<ChargeOutcome>;
  cancelCharge(id: string): Promise<ChargeOutcome>;
  /** includeSuccessTime requires the latest Charge's creation time for payment accounting, read with the intent where it can be. */
  findCharge(reference: ChargeReference, options?: { includeSuccessTime?: boolean }): Promise<ChargeOutcome>;
  /** All refunds of this PaymentIntent, including dashboard refunds; no event-history scan. */
  listRefunds(chargeId: string): Promise<readonly Refund[]>;
  /** Re-fetches the referenced object at the adapter's pinned API version. */
  readPaymentObject(reference: PaymentObjectReference, options?: RefusedObjects): Promise<PaymentObjectResult>;
  /** Read a bank account for staff import, allowing an untagged customer. The importer verifies its household. */
  readBankAccountForImport(processorId: string, includeMandate: boolean): Promise<BankAccountImportRead>;
  listChangesSince(
    since: Date,
    options?: { cursor?: string; limit?: number },
  ): Promise<{
    changes: readonly PaymentChange[];
    nextCursor: string | null;
  }>;
  /**
   * The account's events created at or after `since`, newest first, with the IDs a webhook delivers them under. The
   * provider keeps events for 30 days. A page can be empty while `nextCursor` isn't null.
   */
  listEventsSince(since: Date, options?: PaymentEventQuery): Promise<{ events: readonly ListedPaymentEvent[]; nextCursor: string | null }>;
  refund(request: RefundRequest): Promise<Refund>;
  createCheckout(request: CheckoutRequest): Promise<CheckoutSession>;
  expireCheckout(id: string): Promise<CheckoutExpiry>;
  /** The gym's customers with this email; `householdId` is the household a customer's metadata names, when it names one. */
  findCustomerByEmail(email: string): Promise<readonly CustomerMatch[]>;
  /**
   * Tags a customer created outside this app (an imported Stripe customer ID) with this gym, so charges and
   * Checkout accept it. Idempotent; refuses a customer tagged for another gym, and raises `CustomerDeleted` for a deleted one.
   * `adopted` is true only when this call wrote the gym tag.
   * Call it only on staff-provided IDs, never on IDs taken from untrusted input.
   */
  adoptCustomer(customerId: string): Promise<{ id: string; email: string | null; adopted: boolean }>;
  /** One bounded page of attached cards. Requires this gym's tag and refuses another household's metadata. */
  listCustomerCards(customerId: string, options?: CustomerCardQuery): Promise<CustomerCardPage>;
  /**
   * Detach a gym-owned card; missing and already detached methods succeed. With `redactBillingDetails` (erasure only, never a
   * staff removal) the card's billing name, email, phone and address are cleared first: the provider updates only an attached
   * card, so an already detached one keeps what it holds.
   */
  detachPaymentMethod(processorId: string, options?: DetachOptions): Promise<void>;
  /**
   * Erasure: renames the gym's customer (tagged for this gym or untagged) to "Erased member" and clears its email, phone, address,
   * shipping details, description, individual and business names and invoice custom fields, and deletes its tax IDs. The customer,
   * its metadata and its payment history stay. Clears billing details on every attached payment method, including those without local rows,
   * without detaching them. Idempotent; missing and deleted customers succeed; refuses another gym's customer.
   */
  redactCustomer(customerId: string): Promise<void>;
  /**
   * Clears only matching erased emails on this household's customer and specified cards, and the customer's name and phone
   * where they are the contact name and phone the erasure cleared (never a card's). `matched` says whether any was cleared;
   * `placeholderMethods` lists the specified bank accounts (`acss_debit` or `us_bank_account`) that hold the fixed placeholder email when the call ends
   * (a method that must keep an email), whether this call or an earlier one wrote it. `failedMethods` lists the specified
   * methods whose email write failed, plus all remaining methods after a 401 or 403 stops writes.
   * A bank account already observed holding the placeholder can appear in both lists. A failed customer write throws.
   */
  clearCustomerEmail(customerId: string, options: ClearCustomerEmail): Promise<ClearedCustomerEmail>;
  parseWebhook(body: Uint8Array, signature: string): Promise<PaymentEvent>;
}

export interface ProviderChargeState extends ChargeIdentity {
  status: string;
  succeededAt?: Date;
  last_payment_error?: { code?: string } | null;
}

function needsAuthentication(error: unknown, depth = 0): boolean {
  if (depth > 4 || typeof error !== 'object' || error === null) return false;
  const value = error as Record<string, unknown>;
  return (
    value.code === 'authentication_required' ||
    ['raw', 'error', 'payment_intent', 'last_payment_error'].some((key) =>
      needsAuthentication(value[key], depth + 1),
    )
  );
}

const outageTypes = new Set(['StripeConnectionError', 'StripeAPIError', 'StripeRateLimitError', 'StripeAuthenticationError']);
/**
 * True when the provider couldn't serve the request at all: unreachable or timed out, rate limited, a server
 * error, or the gym's key rejected. Every other request would fail the same way. A decline, a missing or
 * foreign object, an invalid request, or a permission the key lacks (other requests can still succeed)
 * concerns that request only.
 */
export function isProviderOutage(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { type, statusCode } = error as { type?: unknown; statusCode?: unknown };
  return (typeof type === 'string' && outageTypes.has(type))
    || (typeof statusCode === 'number' && (statusCode === 429 || statusCode >= 500));
}

export function normalizeChargeOutcome(charge: ProviderChargeState, error?: unknown): ChargeOutcome {
  const identity: ChargeIdentity = {
    id: charge.id,
    amount: charge.amount,
    currency: charge.currency,
    customerId: charge.customerId,
    ...(charge.paymentMethodType ? { paymentMethodType: charge.paymentMethodType } : {}),
    ...(charge.paymentMethodId ? { paymentMethodId: charge.paymentMethodId } : {}),
    ...(charge.latestChargeId ? { latestChargeId: charge.latestChargeId } : {}),
    metadata: { ...charge.metadata },
  };
  if (charge.status === 'succeeded') return { ...identity, status: 'succeeded', ...(charge.succeededAt ? { succeededAt: charge.succeededAt } : {}) };
  if (charge.status === 'canceled') return { ...identity, status: 'failed', code: 'canceled' };
  if (charge.status === 'processing') return { ...identity, status: 'processing' };
  if (charge.status === 'requires_payment_method' && charge.last_payment_error && charge.paymentMethodType && charge.paymentMethodType !== 'card') {
    return { ...identity, status: 'failed', code: charge.last_payment_error.code === 'insufficient_funds' ? 'insufficient_funds' : 'payment_method_unusable' };
  }
  if (
    charge.status === 'requires_action' ||
    needsAuthentication(charge.last_payment_error) ||
    needsAuthentication(error)
  ) {
    return { ...identity, status: 'action_required', code: 'authentication_required' };
  }
  if (charge.status === 'requires_payment_method' && charge.last_payment_error) {
    return {
      ...identity,
      status: 'failed',
      code: charge.last_payment_error.code === 'card_declined' ? 'declined' : 'provider_error',
    };
  }
  return { ...identity, status: 'pending' };
}

type StoredCharge = Exclude<ChargeOutcome, { status: 'unknown' }>;
type Confirmation = 'succeeded' | 'declined' | 'authentication_required' | 'pending';
type ChangeRecord = { kind: PaymentChange['kind']; id: string; changedAt: Date };
type IdempotentRecord = { fingerprint: string; result: unknown; expiresAt: number };

function money(amount: number, currency: string): void {
  if (!Number.isSafeInteger(amount) || amount <= 0 || !/^[a-z]{3}$/.test(currency)) {
    throw new Error('Expected positive integer cents and a lowercase ISO currency');
  }
}

// The API contract's refundReleased; the payments module stays independent of the API contracts.
const released = (refund: Refund) => refund.status === 'failed' || refund.status === 'canceled';

/** The name an erased household's customer keeps at the provider. */
export const ERASED_CUSTOMER_NAME = 'Erased member';

/** The personal details a dashboard-made customer may hold besides its name and email; erasure clears all of them. */
export interface CustomerDetails {
  phone?: string | null;
  address?: Record<string, string> | null;
  shipping?: Record<string, unknown> | null;
  description?: string | null;
  individualName?: string | null;
  businessName?: string | null;
  /** The invoice custom fields (name and value pairs) a dashboard customer may carry. */
  customFields?: { name: string; value: string }[] | null;
  /** The customer's tax ID values (such as a VAT number). */
  taxIds?: string[];
}
/** What a card holds about its owner: erasure clears it before the card is detached. */
export interface BillingDetails {
  name?: string | null;
  email?: string | null;
  phone?: string | null;
  address?: Record<string, string> | null;
}

export class FakePayments implements Payments {
  /** Unset by default, as for a provider that doesn't know its mode; tests set it. */
  keyMode: 'test' | 'live' | undefined;
  readonly #charges = new Map<string, StoredCharge>();
  /** When each bank debit was started, which is its success time once it settles: Stripe creates the Charge then. */
  readonly #debitStarted = new Map<string, Date>();
  readonly #checkouts = new Map<string, CheckoutSession>();
  readonly #checkoutRequests = new Map<string, CheckoutRequest>();
  readonly #refunds = new Map<string, Refund>();
  readonly #methods = new Map<string, { method: PaymentMethod; gymId?: string; householdId?: string }>();
  readonly #detached = new Set<string>();
  readonly #setups = new Map<string, SetupOutcome>();
  readonly #disputes = new Map<string, Dispute>();
  readonly #customers: ({ id: string; email: string | null; gymId: string | null; name?: string; householdId?: string; deleted?: boolean } & CustomerDetails)[] = [];
  readonly #billing = new Map<string, BillingDetails>();
  readonly #changes: ChangeRecord[] = [];
  readonly #events: ListedPaymentEvent[] = [];
  readonly #idempotency = new Map<string, IdempotentRecord>();
  readonly #uncertain = new Set<string>();
  #confirmation: Confirmation | { error: unknown } = 'succeeded';
  #nextRefund: Refund['status'] = 'succeeded';
  #loseResponse: 'createCustomer' | 'createCharge' | 'confirmCharge' | 'createCheckout' | 'refund' | undefined;
  #nextId = 0;
  readonly #customerCreationsInFlight = new Set<string>();
  #nextCustomerCreation: Promise<void> | undefined;
  constructor(
    readonly gymId: string,
    readonly clock: Clock = systemClock,
    readonly webhookSecret = 'fake-webhook-secret',
    readonly idempotencyWindowMs = 86_400_000,
  ) {}
  /** Continue numbering new objects from `last`, so a second fake in one gym doesn't repeat IDs the first one issued. */
  startIdsAfter(last: number): void { this.#nextId = last; }
  respondNextConfirmation(result: Confirmation | { error: unknown }): void {
    this.#confirmation = result;
  }
  /** The status the next new refund gets instead of succeeded, such as pending for one awaiting action. */
  respondNextRefund(status: Refund['status']): void { this.#nextRefund = status; }
  /** Hold one create request so simultaneous uses of its key see the provider's conflict. */
  holdNextCustomerCreation(until: Promise<void>): void { this.#nextCustomerCreation = until; }
  loseNextResponse(operation: 'createCustomer' | 'createCharge' | 'confirmCharge' | 'createCheckout' | 'refund'): void {
    this.#loseResponse = operation;
  }
  setUncertain(id: string, uncertain = true): void {
    if (uncertain) this.#uncertain.add(id);
    else this.#uncertain.delete(id);
  }
  /** `deleted` seeds a customer the provider has deleted: reads of it raise `CustomerDeleted`. */
  seedCustomer(customer: { id: string; email: string; name?: string; gymId?: string | null; householdId?: string; deleted?: boolean } & CustomerDetails): void {
    this.#customers.push({ ...customer, gymId: customer.gymId === undefined ? this.gymId : customer.gymId });
  }
  /** Sets what an attached card holds about its owner (its billing details), as a dashboard or Checkout would. */
  setBillingDetails(processorId: string, details: BillingDetails): void { this.#billing.set(processorId, structuredClone(details)); }
  /** The card's billing details; absent once erasure cleared them. */
  billingDetails(processorId: string): BillingDetails | undefined { return structuredClone(this.#billing.get(processorId)); }
  recordPaymentMethod(input: (Omit<CardPaymentMethod, 'createdAt' | 'type'> & { type?: 'card' }
    | Omit<BankPaymentMethod, 'createdAt' | 'type'> & { type?: BankPaymentMethod['type'] }) & { createdAt?: Date; gymId?: string; householdId?: string }): void {
    const { id, customerId, last4, gymId, householdId } = input;
    const previous = this.#methods.get(id)?.method;
    const type = input.type ?? previous?.type ?? 'card';
    const identity = { id, customerId, last4, createdAt: input.createdAt ?? previous?.createdAt ?? this.clock.now() };
    let method: PaymentMethod;
    if (type === 'card') {
      if (!('expiresMonth' in input)) throw new Error('Card expiry is required');
      const { expiresMonth, expiresYear, brand } = input;
      method = { ...identity, type, expiresMonth, expiresYear, ...(brand === undefined ? {} : { brand }) };
    } else {
      method = { ...identity, type, ...('bankName' in input ? { bankName: input.bankName } : {}) };
    }
    this.#methods.set(id, structuredClone({ method, ...(gymId === undefined ? {} : { gymId }),
      ...(householdId === undefined ? {} : { householdId }) }));
    this.#record('payment_method', id);
  }
  recordSetup(setup: SetupOutcome): void {
    if (setup.metadata.gymId !== this.gymId) throw new Error('Setup belongs to another gym');
    this.#setups.set(setup.id, structuredClone(setup));
    this.#record('setup', setup.id);
  }
  #id(prefix: string): string {
    return `${prefix}_${++this.#nextId}`;
  }
  #record(kind: ChangeRecord['kind'], id: string): void {
    const first = !this.#changes.some(change => change.kind === kind && change.id === id);
    this.#changes.push({ kind, id, changedAt: this.clock.now() });
    const type = this.#eventType(kind, id, first);
    if (type) this.recordEvent({ id: 'evt_' + this.gymId + '_' + (this.#events.length + 1), type, objectId: id, objectKind: kind });
  }
  /** The event a change sends, or undefined for one the provider reports none for (a Checkout page opened). */
  #eventType(kind: ChangeRecord['kind'], id: string, first: boolean): string | undefined {
    switch (kind) {
      case 'charge': {
        const charge = this.#charges.get(id)!;
        return 'payment_intent.' + (first && charge.status === 'pending' ? 'created' : charge.status === 'succeeded' ? 'succeeded'
          : charge.status === 'processing' ? 'processing' : charge.status === 'action_required' ? 'requires_action'
            : charge.status === 'failed' && charge.code === 'canceled' ? 'canceled' : 'payment_failed');
      }
      case 'checkout': {
        const { status } = this.#checkouts.get(id)!;
        return status === 'open' ? undefined : status === 'expired' ? 'checkout.session.expired' : 'checkout.session.completed';
      }
      case 'refund': return first ? 'refund.created' : this.#refunds.get(id)!.status === 'failed' ? 'refund.failed' : 'refund.updated';
      case 'dispute': return 'charge.dispute.' + (first ? 'created' : this.#disputes.get(id)!.status === 'open' ? 'updated' : 'closed');
      case 'setup': {
        const { status } = this.#setups.get(id)!;
        return status === 'succeeded' ? 'setup_intent.succeeded' : status === 'failed' ? 'setup_intent.setup_failed' : undefined;
      }
      case 'payment_method': return first ? 'payment_method.attached' : 'payment_method.updated';
    }
  }
  /** Adds an event to the account's history as it stands, such as one about another gym's object. */
  recordEvent(event: Omit<ListedPaymentEvent, 'createdAt'>): void { this.#events.push({ ...event, createdAt: this.clock.now() }); }
  /** An open session past its requested expiry reads as expired, as the provider reports it. */
  #lapse(id: string): void {
    const session = this.#checkouts.get(id), expiresAt = this.#checkoutRequests.get(id)?.expiresAt;
    if (session?.status !== 'open' || !expiresAt || expiresAt > this.clock.now()) return;
    this.#checkouts.set(id, { ...session, status: 'expired' });
    this.#record('checkout', id);
  }
  #once<T>(operation: string, key: string, fingerprint: string, run: () => T): T {
    if (!key) throw new Error('An idempotency key is required');
    // Provider idempotency keys share one namespace across endpoints.
    const existing = this.#idempotency.get(key);
    const input = operation + ':' + fingerprint;
    if (existing && existing.expiresAt > this.clock.now().getTime()) {
      if (existing.fingerprint !== input) throw new Error('Idempotency key reused with different parameters');
      return structuredClone(existing.result) as T;
    }
    const result = run();
    this.#idempotency.set(key, {
      fingerprint: input,
      result: structuredClone(result),
      expiresAt: this.clock.now().getTime() + this.idempotencyWindowMs,
    });
    return structuredClone(result);
  }
  #reply<T>(operation: 'createCustomer' | 'createCharge' | 'confirmCharge' | 'createCheckout' | 'refund', result: T): T {
    if (this.#loseResponse === operation) {
      this.#loseResponse = undefined;
      throw new Error('Provider response lost; reconcile by ID');
    }
    return result;
  }
  async createCustomer(request: CreateCustomer): Promise<{ id: string; email: string }> {
    assertNoTransaction('payments.createCustomer');
    if (!request.email?.trim() || !request.name.trim() || !request.householdId) throw new Error('Customer details are required');
    if (this.#customerCreationsInFlight.has(request.idempotencyKey)) throw new CustomerCreationInProgress();
    const until = this.#nextCustomerCreation;
    this.#nextCustomerCreation = undefined;
    this.#customerCreationsInFlight.add(request.idempotencyKey);
    try {
      if (until) await until;
      const result = this.#once('customer', request.idempotencyKey,
        JSON.stringify([request.email, request.name, request.householdId]), () => {
          const customer = { id: this.#id('cus'), email: request.email, name: request.name,
            gymId: this.gymId, householdId: request.householdId };
          this.#customers.push(customer);
          return { id: customer.id, email: customer.email };
        });
      return this.#reply('createCustomer', result);
    } finally { this.#customerCreationsInFlight.delete(request.idempotencyKey); }
  }
  async createCharge(request: CreateCharge): Promise<{ id: string }> {
    assertNoTransaction('payments.createCharge');
    if (this.#detached.has(request.paymentMethodId)) throw new PaymentMethodUnusable();
    const type = this.#methods.get(request.paymentMethodId)?.method.type ?? 'card';
    if (type === 'acss_debit' && !request.mandateId) throw new Error('A saved PAD mandate is required');
    money(request.amount, request.currency);
    const result = this.#once(
      'create',
      request.idempotencyKey,
      JSON.stringify([
        request.amount,
        request.currency,
        request.customerId,
        request.paymentMethodId,
        request.invoiceId,
        request.attemptId,
        ...(type !== 'card' && request.mandateId ? [request.mandateId] : []),
      ]),
      () => {
        const id = this.#id('pi');
        this.#charges.set(id, {
          id,
          amount: request.amount,
          currency: request.currency,
          customerId: request.customerId,
          paymentMethodId: request.paymentMethodId,
          ...(type !== 'card' ? { paymentMethodType: type } : {}),
          metadata: { gymId: this.gymId, invoiceId: request.invoiceId, attemptId: request.attemptId },
          status: 'pending',
        });
        this.#record('charge', id);
        return { id };
      },
    );
    return this.#reply('createCharge', result);
  }
  async confirmCharge(id: string, options: { idempotencyKey: string }): Promise<ChargeOutcome> {
    assertNoTransaction('payments.confirmCharge');
    const result = this.#once<ChargeOutcome>('confirm', options.idempotencyKey, id, () => {
      const charge = this.#charges.get(id);
      if (!charge || this.#uncertain.has(id)) return { status: 'unknown', reference: { kind: 'charge', id } };
      if (charge.status === 'succeeded' || charge.status === 'processing' || (charge.status === 'failed' && charge.code === 'canceled'))
        return charge;
      const method = charge.paymentMethodId && this.#methods.get(charge.paymentMethodId)?.method;
      const response = this.#confirmation === 'succeeded' && method && method.type !== 'card' ? 'processing' : this.#confirmation;
      this.#confirmation = 'succeeded';
      if (typeof response === 'object' && response !== null && 'error' in response) {
        if (!needsAuthentication(response.error)) throw response.error;
      }
      const status =
        response === 'succeeded'
          ? 'succeeded'
          : response === 'declined'
            ? 'failed'
            : response === 'pending' || response === 'processing'
              ? response
              : 'action_required';
      const identity: ChargeIdentity = {
        id: charge.id,
        amount: charge.amount,
        currency: charge.currency,
        customerId: charge.customerId,
        ...(charge.paymentMethodType ? { paymentMethodType: charge.paymentMethodType } : {}),
        ...(charge.paymentMethodId ? { paymentMethodId: charge.paymentMethodId } : {}),
        // As at Stripe, a confirmation that reached the card network created a charge.
        ...(status === 'succeeded' || status === 'failed' || status === 'processing' ? { latestChargeId: this.#id('ch') } : {}),
        metadata: charge.metadata,
      };
      const next: StoredCharge =
        status === 'failed'
          ? { ...identity, status, code: 'declined' }
          : status === 'action_required'
            ? { ...identity, status, code: 'authentication_required' }
            : status === 'succeeded'
              ? { ...identity, status: 'succeeded', succeededAt: this.clock.now() }
              : { ...identity, status };
      this.#charges.set(id, next);
      if (status === 'processing') this.#debitStarted.set(id, this.clock.now());
      this.#record('charge', id);
      return next;
    });
    return this.#reply('confirmCharge', result);
  }
  async cancelCharge(id: string): Promise<ChargeOutcome> {
    assertNoTransaction('payments.cancelCharge');
    const charge = this.#charges.get(id);
    if (!charge || this.#uncertain.has(id)) return { status: 'unknown', reference: { kind: 'charge', id } };
    if (charge.status === 'succeeded' || charge.status === 'processing') return structuredClone(charge);
    const result: StoredCharge = { ...charge, status: 'failed', code: 'canceled' };
    this.#charges.set(id, result);
    this.#record('charge', id);
    return structuredClone(result);
  }
  async findCharge(reference: ChargeReference, _options?: { includeSuccessTime?: boolean }): Promise<ChargeOutcome> {
    assertNoTransaction('payments.findCharge');
    const id = reference.kind === 'checkout' ? this.#checkouts.get(reference.id)?.chargeId : reference.id;
    if (!id || this.#uncertain.has(reference.id) || this.#uncertain.has(id)) {
      return { status: 'unknown', reference: { ...reference } };
    }
    return structuredClone(this.#charges.get(id) ?? { status: 'unknown', reference });
  }
  settleCharge(id: string, outcome: 'succeeded' | 'insufficient_funds' | 'payment_method_unusable'): void {
    const charge = this.#charges.get(id);
    if (charge?.status !== 'processing') throw new Error('Expected a processing charge');
    this.#charges.set(id, outcome === 'succeeded' ? { ...charge, status: 'succeeded', succeededAt: this.#debitStarted.get(id)! }
      : { ...charge, status: 'failed', code: outcome });
    this.#record('charge', id);
  }
  async listRefunds(chargeId: string): Promise<readonly Refund[]> {
    assertNoTransaction('payments.listRefunds');
    if (!this.#charges.has(chargeId) || this.#uncertain.has(chargeId)) throw new Error('Refund payment is unresolved');
    return structuredClone([...this.#refunds.values()].filter(refund => refund.chargeId === chargeId));
  }
  async readPaymentObject(reference: PaymentObjectReference): Promise<PaymentObjectResult> {
    assertNoTransaction('payments.readPaymentObject');
    if (this.#uncertain.has(reference.id)) return { status: 'unknown', reference: { ...reference } };
    let value: PaymentObject | undefined;
    const id = reference.id;
    switch (reference.kind) {
      case 'charge':
        if (this.#charges.has(id)) value = { kind: 'charge', object: this.#charges.get(id)! };
        break;
      case 'checkout':
        this.#lapse(id);
        if (this.#checkouts.has(id)) value = { kind: 'checkout', object: this.#checkouts.get(id)! };
        break;
      case 'setup':
        if (this.#setups.has(id)) value = { kind: 'setup', object: this.#setups.get(id)! };
        break;
      case 'payment_method': {
        const record = this.#methods.get(id);
        if (!record || this.#detached.has(id) || (record.gymId !== undefined && record.gymId !== this.gymId)) break;
        const { method } = record;
        const customer = this.#customers.find(item => item.id === method.customerId);
        if (customer?.gymId !== this.gymId || customer.deleted) break;
        if (method.type !== 'card' && !hasBankLast4(method.last4)) {
          return { status: 'unknown', reference: { ...reference }, incompleteBankMethod: { customerId: method.customerId } };
        }
        value = { kind: 'payment_method', object: method };
        break;
      }
      case 'refund':
        // A refund the fake holds nowhere is the processor's not-found answer for the object itself.
        if (!this.#refunds.has(id)) return { status: 'unknown', reference: { ...reference }, missing: true };
        value = { kind: 'refund', object: this.#refunds.get(id)! };
        break;
      case 'dispute':
        if (this.#disputes.has(id)) value = { kind: 'dispute', object: this.#disputes.get(id)! };
        break;
    }
    return structuredClone(value ? { status: 'found', value } : { status: 'unknown', reference });
  }
  #bankWithMandate(method: BankPaymentMethod): BankPaymentMethod {
    const setup = [...this.#setups.values()].reverse().find(item => item.status === 'succeeded' && item.mandateId
      && item.customerId === method.customerId && item.paymentMethodId === method.id && item.metadata.gymId === this.gymId);
    return setup?.mandateId ? { ...method, mandateId: setup.mandateId } : method;
  }
  async readBankAccountForImport(processorId: string, includeMandate: boolean): Promise<BankAccountImportRead> {
    assertNoTransaction('payments.readBankAccountForImport');
    if (!/^[A-Za-z0-9_]+$/.test(processorId)) throw new Error('Invalid processor ID');
    const record = this.#methods.get(processorId);
    if (!record || record.method.type === 'card' || this.#uncertain.has(processorId)) return null;
    const { method, gymId: owner } = record;
    const customer = this.#customers.find(item => item.id === method.customerId);
    if (!customer || customer.deleted || customer.gymId !== null && customer.gymId !== this.gymId
      || owner !== undefined && owner !== this.gymId || this.#detached.has(processorId) || !hasBankLast4(method.last4))
      return { status: 'unavailable' };
    return structuredClone({ status: 'found',
      method: includeMandate && method.type === 'acss_debit' ? this.#bankWithMandate(method) : method,
      ...(customer.householdId !== undefined ? { householdId: customer.householdId } : {}) });
  }
  async createCheckout(request: CheckoutRequest): Promise<CheckoutSession> {
    assertNoTransaction('payments.createCheckout');
    if (request.mode === 'payment') money(request.amount ?? 0, request.currency ?? '');
    if (!request.customerId) throw new Error('Customer ID is required');
    const result = this.#once(
      'checkout',
      request.idempotencyKey,
      JSON.stringify([
        request.mode,
        request.customerId,
        request.amount,
        request.currency,
        request.invoiceId,
        request.successUrl,
        request.cancelUrl,
        request.saveForOffSession,
        request.linkId,
        request.expiresAt?.toISOString(),
        ...(request.bankDebit ? [request.bankDebit.type, request.bankDebit.type === 'acss_debit' ? request.bankDebit.intervalDescription : null] : []),
      ]),
      () => {
        const id = this.#id('cs');
        const customerId = request.customerId;
        const session: CheckoutSession = {
          id,
          customerId,
          mode: request.mode,
          savesCard: request.mode === 'setup' || request.saveForOffSession,
          url: `https://checkout.invalid/${id}`,
          status: 'open',
          paymentStatus: request.mode === 'setup' ? 'no_payment_required' : 'unpaid',
          metadata: { gymId: this.gymId, ...(request.invoiceId ? { invoiceId: request.invoiceId } : {}),
            ...(request.linkId ? { linkId: request.linkId } : {}) },
        };
        this.#checkouts.set(id, session);
        this.#checkoutRequests.set(id, structuredClone(request));
        this.#record('checkout', id);
        return session;
      },
    );
    return this.#reply('createCheckout', result);
  }
  completeCheckout(id: string, { method = 'card' }: { method?: PaymentMethodType } = {}): CheckoutSession {
    this.#lapse(id);
    const session = this.#checkouts.get(id);
    const request = this.#checkoutRequests.get(id);
    if (!session || !request) throw new Error('Unknown Checkout session');
    if (session.status === 'expired') throw new Error('Checkout has expired');
    if (session.status === 'complete') return structuredClone(session);
    if (method !== 'card' && request.bankDebit?.type !== method) throw new Error('Payment method is not offered by Checkout');
    const chargeId = session.mode === 'payment' ? this.#id('pi') : undefined;
    const paymentMethodId = this.#id('pm');
    const mandateId = method !== 'card' ? this.#id('mandate') : undefined;
    if (session.savesCard) this.recordPaymentMethod(method === 'card' ? {
      id: paymentMethodId,
      customerId: session.customerId,
      last4: '4242',
      brand: 'visa',
      expiresMonth: 12,
      expiresYear: this.clock.now().getUTCFullYear() + 3,
    } : { id: paymentMethodId, customerId: session.customerId, type: method, last4: '6789', bankName: 'STRIPE TEST BANK' });
    const setupId = session.mode === 'setup' ? this.#id('seti') : undefined;
    if (setupId)
      this.recordSetup({
        id: setupId,
        customerId: session.customerId,
        status: 'succeeded',
        paymentMethodId,
        ...(mandateId ? { mandateId } : {}),
        metadata: session.metadata,
      });
    if (chargeId) {
      this.#charges.set(chargeId, {
        id: chargeId,
        amount: request.amount!,
        currency: request.currency!,
        customerId: session.customerId,
        paymentMethodId,
        latestChargeId: this.#id('ch'),
        metadata: session.metadata,
        ...(method === 'card' ? { status: 'succeeded', succeededAt: this.clock.now() } : { status: 'processing', paymentMethodType: method }),
      });
      if (method !== 'card') this.#debitStarted.set(chargeId, this.clock.now());
      this.#record('charge', chargeId);
    }
    const completed: CheckoutSession = {
      ...session,
      status: 'complete',
      paymentStatus: session.mode === 'setup' ? 'no_payment_required' : method === 'card' ? 'paid' : 'unpaid',
      ...(chargeId && mandateId ? { mandateId } : {}),
      paymentMethodId,
      ...(setupId ? { setupId } : {}),
      ...(chargeId ? { chargeId } : {}),
    };
    this.#checkouts.set(id, completed);
    this.#record('checkout', id);
    return structuredClone(completed);
  }
  async expireCheckout(id: string): Promise<CheckoutExpiry> {
    assertNoTransaction('payments.expireCheckout');
    this.#lapse(id);
    const session = this.#checkouts.get(id);
    if (!session || this.#uncertain.has(id)) return { status: 'uncertain' };
    if (session.status === 'complete')
      return { status: 'already_completed', session: structuredClone(session) };
    this.#checkouts.set(id, { ...session, status: 'expired' });
    this.#record('checkout', id);
    return { status: 'expired' };
  }
  async refund(request: RefundRequest): Promise<Refund> {
    assertNoTransaction('payments.refund');
    const result = this.#once(
      'refund',
      request.idempotencyKey,
      JSON.stringify([request.chargeId, request.amount, ...(request.reservationId === undefined ? [] : [request.reservationId])]),
      () => {
        const charge = this.#charges.get(request.chargeId);
        if (!charge || charge.status !== 'succeeded')
          throw new Error('Only successful charges can be refunded');
        money(request.amount, charge.currency);
        const refunded = [...this.#refunds.values()]
          .filter((refund) => refund.chargeId === charge.id && !released(refund))
          .reduce((sum, refund) => sum + refund.amount, 0);
        if (refunded + request.amount > charge.amount) throw new Error('Refund exceeds charge');
        const refund: Refund = {
          id: this.#id('re'),
          chargeId: charge.id,
          amount: request.amount,
          currency: charge.currency,
          metadata: charge.metadata,
          status: this.#nextRefund,
          ...(request.reservationId === undefined ? {} : { reservationId: request.reservationId }),
        };
        this.#nextRefund = 'succeeded';
        this.#refunds.set(refund.id, refund);
        this.#record('refund', refund.id);
        return refund;
      },
    );
    return this.#reply('refund', result);
  }
  /** Moves a stored refund as the processor can later: a pending one to any status (a dashboard cancel), a successful
   * one to failed. Failed and canceled are final. */
  setRefundStatus(id: string, status: Refund['status']): Refund {
    const refund = this.#refunds.get(id);
    if (!refund) throw new Error('Unknown refund');
    if (released(refund) || refund.status === 'succeeded' && status !== 'failed') throw new Error('Refund status cannot move');
    const next = { ...refund, status };
    this.#refunds.set(id, next);
    this.#record('refund', id);
    return structuredClone(next);
  }
  recordDispute(dispute: Dispute): void {
    if (!this.#charges.has(dispute.chargeId)) throw new Error('Unknown disputed charge');
    this.#disputes.set(dispute.id, structuredClone(dispute));
    this.#record('dispute', dispute.id);
  }
  async listChangesSince(since: Date, options: { cursor?: string; limit?: number } = {}) {
    assertNoTransaction('payments.listChangesSince');
    const start = Number(options.cursor ?? '0');
    const limit = options.limit ?? 100;
    if (
      !Number.isFinite(since.getTime()) ||
      !Number.isSafeInteger(start) ||
      start < 0 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 1000
    )
      throw new Error('Invalid change page');
    const records = this.#changes.filter((change) => change.changedAt >= since).filter((change) => {
      if (change.kind !== 'payment_method') return true;
      const { method } = this.#methods.get(change.id)!;
      return method.type === 'card' || hasBankLast4(method.last4);
    });
    const page = records.slice(start, start + limit);
    const changes: PaymentChange[] = page.map((record) => {
      switch (record.kind) {
        case 'charge':
          return {
            ...record,
            kind: 'charge',
            object: this.#uncertain.has(record.id)
              ? { status: 'unknown', reference: { kind: 'charge', id: record.id } }
              : this.#charges.get(record.id)!,
          };
        case 'checkout':
          return { ...record, kind: 'checkout', object: this.#checkouts.get(record.id)! };
        case 'refund':
          return { ...record, kind: 'refund', object: this.#refunds.get(record.id)! };
        case 'dispute':
          return { ...record, kind: 'dispute', object: this.#disputes.get(record.id)! };
        case 'setup':
          return { ...record, kind: 'setup', object: this.#setups.get(record.id)! };
        case 'payment_method':
          return { ...record, kind: 'payment_method', object: this.#methods.get(record.id)!.method };
      }
    });
    return structuredClone({
      changes,
      nextCursor: start + limit < records.length ? String(start + limit) : null,
    });
  }
  async listEventsSince(since: Date, options: PaymentEventQuery = {}) {
    assertNoTransaction('payments.listEventsSince');
    const limit = options.limit ?? 100;
    if (!Number.isFinite(since.getTime()) || !Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('Invalid event page');
    const listed = this.#events.filter(event => event.createdAt >= since && (!options.types || options.types.includes(event.type))).reverse();
    // As at Stripe, the cursor names the last event read, so events added meanwhile shift nothing.
    const after = options.cursor === undefined ? 0 : listed.findIndex(event => event.id === options.cursor) + 1;
    if (options.cursor !== undefined && !after) return { events: [], nextCursor: null };
    const events = structuredClone(listed.slice(after, after + limit));
    return { events, nextCursor: after + limit < listed.length ? events.at(-1)!.id : null };
  }
  async findCustomerByEmail(email: string): Promise<readonly CustomerMatch[]> {
    assertNoTransaction('payments.findCustomerByEmail');
    return structuredClone(
      // Stripe's customer list leaves out deleted customers.
      this.#customers.filter((customer) => customer.gymId === this.gymId && !customer.deleted
        && customer.email?.toLowerCase() === email.toLowerCase())
        .map(({ id, email, householdId }) => ({ id, email: email!, ...(householdId ? { householdId } : {}) })),
    );
  }
  async adoptCustomer(customerId: string): Promise<{ id: string; email: string | null; adopted: boolean }> {
    assertNoTransaction('payments.adoptCustomer');
    const customer = this.#customers.find((item) => item.id === customerId);
    if (!customer) throw new Error('No such customer');
    if (customer.deleted) throw new CustomerDeleted();
    if (customer.gymId !== null && customer.gymId !== this.gymId) throw new Error('Customer belongs to another gym');
    const adopted = customer.gymId === null;
    customer.gymId = this.gymId;
    return { id: customer.id, email: customer.email, adopted };
  }
  async detachPaymentMethod(processorId: string, options: DetachOptions = {}): Promise<void> {
    assertNoTransaction('payments.detachPaymentMethod');
    if (!/^[A-Za-z0-9_]+$/.test(processorId)) throw new Error('Invalid processor ID');
    const method = this.#methods.get(processorId)?.method;
    if (!method || this.#detached.has(processorId)) return;
    // As the Stripe adapter: a method whose own customer was deleted refuses before the customer's ownership check.
    if (this.#customers.find((customer) => customer.id === method.customerId)?.deleted) throw new PaymentMethodCustomerDeleted();
    await this.adoptCustomer(method.customerId);
    // Only an attached card can be updated, so its details go before it is detached.
    if (options.redactBillingDetails) this.#billing.delete(processorId);
    this.#detached.add(processorId);
  }
  async listCustomerCards(customerId: string, options: CustomerCardQuery = {}): Promise<CustomerCardPage> {
    assertNoTransaction('payments.listCustomerCards');
    const limit = options.limit ?? 100;
    if (!/^[A-Za-z0-9_]+$/.test(customerId) || options.cursor !== undefined && !/^[A-Za-z0-9_]+$/.test(options.cursor))
      throw new Error('Invalid processor ID');
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('Invalid card page size');
    const customer = this.#customers.find(item => item.id === customerId);
    if (!customer || customer.deleted || customer.gymId !== this.gymId
      || customer.householdId !== undefined && customer.householdId !== options.householdId)
      throw new CardImportRefused('Customer is not owned by this gym and household');
    const types = new Set<PaymentMethodType>(options.types ?? ['card']);
    if (!types.size) return { cards: [], nextCursor: null };
    const methods = [...this.#methods.values()].filter(({ method }) => method.customerId === customerId && !this.#detached.has(method.id)
      && (types.size > 1 || types.has(method.type)))
      .sort(({ method: a }, { method: b }) => b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id));
    const start = options.cursor ? methods.findIndex(({ method }) => method.id === options.cursor) + 1 : 0;
    if (options.cursor && !start) throw new CardCursorRefused('Invalid card cursor');
    const page = methods.slice(start, start + limit);
    const foreign = ({ gymId, householdId }: { gymId?: string; householdId?: string }) =>
      gymId !== undefined && gymId !== this.gymId
      || householdId !== undefined && householdId !== options.householdId;
    const skippedForeign = page.filter(entry => foreign(entry) && types.has(entry.method.type))
      .map(({ method }) => ({ id: method.id, type: method.type }));
    const cards = page.filter(entry => !foreign(entry)).map(({ method }) => method)
      .filter(method => types.has(method.type) && (method.type === 'card' || hasBankLast4(method.last4)))
      .map(method => options.includeMandates && method.type === 'acss_debit' ? this.#bankWithMandate(method) : method);
    return structuredClone({ cards, nextCursor: start + limit < methods.length ? page.at(-1)!.method.id : null,
      ...(skippedForeign.length ? { skippedForeign } : {}) });
  }
  /** The stored name, email and personal details, as the provider would show them. */
  customer(customerId: string): ({ name: string | null; email: string | null } & Required<CustomerDetails>) | undefined {
    const customer = this.#customers.find((item) => item.id === customerId);
    return customer && { name: customer.name ?? null, email: customer.email, phone: customer.phone ?? null,
      address: customer.address ?? null, shipping: customer.shipping ?? null, description: customer.description ?? null,
      individualName: customer.individualName ?? null, businessName: customer.businessName ?? null,
      customFields: customer.customFields ?? null, taxIds: customer.taxIds ?? [] };
  }
  async clearCustomerEmail(customerId: string, options: ClearCustomerEmail): Promise<ClearedCustomerEmail> {
    assertNoTransaction('payments.clearCustomerEmail');
    const methodIds = [...new Set([...(options.paymentMethodIds ?? []), ...(options.paymentMethodId ? [options.paymentMethodId] : [])])];
    if (!/^[A-Za-z0-9_]+$/.test(customerId)
      || methodIds.some(methodId => !/^[A-Za-z0-9_]+$/.test(methodId))) throw new Error('Invalid processor ID');
    const customer = this.#customers.find(item => item.id === customerId);
    if (!customer || customer.deleted) return { matched: false, placeholderMethods: [], failedMethods: [] };
    if (customer.gymId !== this.gymId) throw new Error('Customer belongs to another gym');
    if (customer.householdId !== undefined && customer.householdId !== options.householdId) throw new Error('Customer belongs to another household');
    const methods = (options.emailDigest === undefined ? [] : methodIds).flatMap(methodId => {
      const method = this.#methods.get(methodId)?.method;
      return method && !this.#detached.has(method.id) ? [method] : [];
    });
    if (methods.some(method => method.customerId !== customerId)) throw new Error('Card belongs to another customer');
    let matched = false;
    if (matchesBillingEmail(customer.email, options.emailDigest, options.secret)) { customer.email = null; matched = true; }
    if (matchesContactName(customer.name, options)) { delete customer.name; matched = true; }
    if (matchesContactName(customer.individualName, options)) { customer.individualName = null; matched = true; }
    if (matchesContactPhone(customer.phone, options)) { customer.phone = null; matched = true; }
    for (const method of options.keepSavedMethods ? [] : methods) {
      const details = this.#billing.get(method.id);
      if (details && matchesBillingEmail(details.email, options.emailDigest, options.secret)) { details.email = null; matched = true; }
    }
    return { matched, placeholderMethods: [], failedMethods: [] };
  }
  async redactCustomer(customerId: string): Promise<void> {
    assertNoTransaction('payments.redactCustomer');
    if (!/^[A-Za-z0-9_]+$/.test(customerId)) throw new Error('Invalid processor ID');
    const customer = this.#customers.find((item) => item.id === customerId);
    if (!customer || customer.deleted) return;
    if (customer.gymId !== this.gymId) throw new Error('Customer belongs to another gym');
    customer.name = ERASED_CUSTOMER_NAME; customer.email = null;
    customer.phone = null; customer.address = null; customer.shipping = null; customer.description = null;
    customer.individualName = null; customer.businessName = null; customer.customFields = null; customer.taxIds = [];
    for (const { method, gymId: owner } of this.#methods.values()) {
      if (method.customerId !== customerId || this.#detached.has(method.id)) continue;
      if (owner !== undefined && owner !== this.gymId) {
        logWarn('payments.redaction.method_skipped_foreign', { gymId: this.gymId, customerId, paymentMethodId: method.id });
        continue;
      }
      this.#billing.delete(method.id);
    }
  }
  signWebhook(body: Uint8Array): string {
    return createHmac('sha256', this.webhookSecret).update(body).digest('hex');
  }
  async parseWebhook(body: Uint8Array, signature: string): Promise<PaymentEvent> {
    assertNoTransaction('payments.parseWebhook');
    const expected = Buffer.from(this.signWebhook(body));
    const actual = Buffer.from(signature);
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual))
      throw new Error('Invalid webhook signature');
    const event: unknown = JSON.parse(new TextDecoder().decode(body));
    if (
      typeof event !== 'object' ||
      !event ||
      !('id' in event) ||
      typeof event.id !== 'string' ||
      !('type' in event) ||
      typeof event.type !== 'string' ||
      !('gymId' in event) ||
      event.gymId !== this.gymId ||
      !('objectId' in event) ||
      typeof event.objectId !== 'string' ||
      !('objectKind' in event) ||
      typeof event.objectKind !== 'string' ||
      !['charge', 'checkout', 'setup', 'payment_method', 'refund', 'dispute'].includes(event.objectKind)
    )
      throw new Error('Invalid payment event');
    return {
      id: event.id,
      type: event.type,
      gymId: event.gymId,
      objectId: event.objectId,
      objectKind: event.objectKind as PaymentObjectReference['kind'],
    };
  }
}
