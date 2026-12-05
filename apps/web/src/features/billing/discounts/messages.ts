// SPDX-License-Identifier: AGPL-3.0-only
import type { AppliedMembershipDiscount, Discount } from '@plaingym/shared/contracts';
import { ApiError } from '../../../lib/api.js';
import { t } from '../../../lib/i18n.js';
import { formatCount } from '../../../lib/count.js';
import { basisPointsToPercent } from './percent.js';
import { money, revisionConflict } from '../catalog/format.js';
export { revisionConflict } from '../catalog/format.js';

export const text = (key: string, values?: Record<string, string | number>) => t('billing/discount-screens:' + key, values);
const reasons = new Set(['discount_unknown', 'discount_ended', 'discount_used_up', 'discount_plan', 'membership_changed',
  'membership_cancelled', 'membership_erased', 'membership_fee_only', 'membership_no_discount', 'discount_scheduled_plan']);
const catalogReasons: Record<string, string> = { discount_duplicate: 'duplicate', discount_terms_used: 'termsUsed',
  discount_max_uses: 'maxUses', discount_currency_mismatch: 'currencyMismatch' };
export function failure(error: unknown) {
  if (error instanceof ApiError) {
    const reason = error.reason.find(code => reasons.has(code));
    if (reason) return t('billing/discounts:' + reason);
    const catalogReason = error.reason.find(code => Object.hasOwn(catalogReasons, code));
    if (catalogReason) return t('billing/discounts:' + catalogReasons[catalogReason]);
    if (revisionConflict(error)) return text('conflict');
    if (error.status === 409) return text('refused');
  }
  return text('failed');
}
export function benefit(row: Pick<Discount | AppliedMembershipDiscount, 'percentBasisPoints' | 'amountCents' | 'currency' | 'waivesSignupFee'>) {
  const parts = [];
  // The exact decimal percentage, shown in the page's formats (12.5 or 12,5).
  if (row.percentBasisPoints !== null) parts.push(text('percentOff', { percent: formatCount(Number(basisPointsToPercent(row.percentBasisPoints))) }));
  if (row.amountCents !== null) parts.push(text('amountOff', { amount: money(row.amountCents, row.currency) }));
  if (row.waivesSignupFee) parts.push(text('signupWaived'));
  return parts.join(' · ');
}
