// SPDX-License-Identifier: AGPL-3.0-only
import '@hono/zod-openapi';
import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
// eslint-disable-next-line database/system-tables -- The test changes a gym's language in real PostgreSQL.
import { gyms, households, plans } from '@plaingym/db';
import { withDefaultLocale, withLocale } from '../../../core/language.js';
import { useRunnerFixture, type Fixture } from './runner.fixture.test-helper.js';

const { db, fixture, assign } = useRunnerFixture();
/** A staff request read in English, as the language middleware sets it. */
const englishRequest = { language: 'en', formattingLocale: 'en-CA' };

/** The runner fixture in `language`, its household with a 10% family discount so each billed period has its line. */
async function discounted(language?: string) {
  const f = await fixture(language === undefined ? {} : { language });
  await db.forGym(f.gymId, tx => tx.update(households).set({ familyDiscountBasisPoints: 1000 }).where(eq(households.id, f.home.id)));
  return f;
}
/** Each invoice's lines as `[kind, description]`, by invoice ID. */
async function described(f: Fixture) {
  const rows = await f.read();
  return new Map(rows.invoices.map(bill => [bill.id, rows.lines.filter(line => line.invoiceId === bill.id)
    .map(line => [line.kind, line.description]).sort()]));
}

describe('the invoice lines the runner writes itself', () => {
  it('writes a cycle\'s family discount in a Portuguese gym\'s language from the daily run\'s job, once', async () => {
    const f = await discounted('pt-BR');
    await withDefaultLocale(() => f.runner.daily(f.gymId));
    await withDefaultLocale(() => f.runner.daily(f.gymId));
    const rows = await f.read();
    expect(rows.invoices).toHaveLength(1);
    expect(rows.invoices[0]!.amountCents).toBe(9_000);
    expect((await described(f)).get(rows.invoices[0]!.id)).toEqual([['discount', 'Desconto família'], ['membership', f.plan.name]]);
  });

  it('writes an assignment\'s sign-up fee and family discount in a Portuguese gym\'s language from an English request', async () => {
    const f = await discounted('pt-BR');
    const { membership } = await withLocale(englishRequest, () => assign(f));
    const [plan] = await db.forGym(f.gymId, tx => tx.select().from(plans).where(eq(plans.id, membership.planId)));
    const lines = [...(await described(f)).values()];
    expect(lines).toHaveLength(2);
    expect(lines).toEqual(expect.arrayContaining([
      [['discount', 'Desconto família'], ['membership', plan!.name]],
      [['signup_fee', `Taxa de matrícula de ${plan!.name}`]],
    ]));
  });

  it('keeps an English gym\'s lines in English and never rewrites an issued invoice when the gym changes language', async () => {
    const f = await discounted();
    await f.runner.daily(f.gymId);
    const march = (await f.read()).invoices[0]!;
    await db.forGym(f.gymId, tx => tx.update(gyms).set({ language: 'pt-BR' }).where(eq(gyms.id, f.gymId)));
    f.clock.set('2028-04-01T17:00:00Z');
    await f.runner.daily(f.gymId);
    const rows = await f.read(), april = rows.invoices.find(bill => bill.dueOn === '2028-04-01')!;
    const lines = await described(f);
    expect(rows.invoices.find(bill => bill.id === march.id)).toMatchObject({ amountCents: march.amountCents });
    expect(lines.get(march.id)).toEqual([['discount', 'Family discount'], ['membership', f.plan.name]]);
    expect(lines.get(april.id)).toEqual([['discount', 'Desconto família'], ['membership', f.plan.name]]);
  });
});
