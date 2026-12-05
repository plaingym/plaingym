// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { loadLanguage, t } from '../../lib/i18n.js';
import { money } from './catalog/format.js';
import { benefit, text as discountText } from './discounts/messages.js';
import { text as packText } from './packs/messages.js';

afterEach(() => loadLanguage('en'));

describe('billing screens in Portuguese', () => {
  it('shows money in the gym\'s currency with the page\'s formats', async () => {
    expect(money(123456, 'USD')).toBe('$1,234.56');
    await loadLanguage('pt-BR', 'BR');
    expect(money(123456, 'BRL')).toMatch(/^R\$\s1\.234,56$/);
    expect(money(10000, 'USD')).toMatch(/^US\$\s100,00$/);
  });
  it('picks plural forms by count in both languages', async () => {
    expect(discountText('forCycles', { cycles: '1', count: 1 })).toBe('For 1 billing cycle');
    expect(packText('expiresDays', { days: '30', count: 30 })).toBe('Expires 30 days after payment');
    await loadLanguage('pt-BR', 'BR');
    expect(discountText('forCycles', { cycles: '1', count: 1 })).toBe('Por 1 ciclo de cobrança');
    expect(discountText('forCycles', { cycles: '3', count: 3 })).toBe('Por 3 ciclos de cobrança');
    expect(packText('expiresDays', { days: '1', count: 1 })).toBe('Vence 1 dia depois do pagamento');
  });
  it('translates the billing screens\' text, including amounts placed in it', async () => {
    await loadLanguage('pt-BR', 'BR');
    expect(t('billing/payments:title')).toBe('Faturas');
    expect(t('billing/catalog:pcTitle')).toBe('Alterar preço do plano');
    expect(t('billing/memberships:freeze')).toBe('Trancar');
    const fixed = { kind: 'fixed', amountCents: 2000, currency: 'BRL', percentBasisPoints: null, waivesSignupFee: false };
    expect(benefit(fixed as never)).toMatch(/^R\$\s20,00 de desconto$/);
    expect(benefit({ ...fixed, amountCents: null, percentBasisPoints: 1250 } as never)).toBe('12,5% de desconto');
  });
});
