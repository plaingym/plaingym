// SPDX-License-Identifier: AGPL-3.0-only
import type { payments } from '@plaingym/db';

/**
 * The reference of a Stripe payment made before staff recorded its invoice as paid by hand, which the app learned of only
 * after that. It may be the very payment they recorded, seen in the Stripe Dashboard first, so the app never refunds it by
 * itself and never counts it a second time: staff decide (`transitions/README.md`, Payment transitions). An invoice has at
 * most one, since the payment staff recorded can't be two.
 */
export const recordedByHandReference = 'Found in Stripe after the invoice was recorded as paid by hand';
/** Whether this is such a payment. Staff can type any reference on a payment of their own, but that one is accepted. */
export const paidByHand = (payment: Pick<typeof payments.$inferSelect, 'accepted' | 'reference'>) =>
  !payment.accepted && payment.reference === recordedByHandReference;
