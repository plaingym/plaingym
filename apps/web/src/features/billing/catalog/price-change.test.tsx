// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Plan, PlanPriceChangeMembership, PlanPriceChangePreview, PlanPriceChangeResult } from '@plaingym/shared/contracts';
import { ApiError } from '../../../lib/api.js';
import { loadLanguage } from '../../../lib/i18n.js';
import { createBillingClient, type BillingClient } from './api.js';
import { text } from './format.js';
import { planTermsChanged, PriceChange, type PriceChangeState } from './price-change.js';

const id = (n: number) => '019a0000-0000-7000-8000-' + String(n).padStart(12, '0');
const plan: Plan = { id: id(1), name: 'All classes', amountCents: 10000, currency: 'CAD', interval: 'monthly', signupFeeCents: 0,
  trialDays: 0, commitmentMonths: null, active: true, revision: 4, taxRateIds: [], createdAt: '2026-11-01T00:00:00Z' };
const member = (n: number, extra: Partial<PlanPriceChangeMembership> = {}): PlanPriceChangeMembership => ({ id: id(n), revision: n,
  householdId: id(n + 100), memberName: ['Ada', 'Bea', 'Cal', 'Dee', 'Eve', 'Fox'][n - 2] ?? 'Member ' + n,
  status: 'active', amountCents: 10000, currency: 'CAD', interval: 'monthly', commitmentEndsOn: null, inCommitment: false,
  customPrice: false, scheduled: null, tickedByDefault: true, includedByAll: true, skipReason: null, householdReach: 'ok', ...extra });
const rows = [member(2), member(3, { status: 'frozen', tickedByDefault: false }),
  member(4, { inCommitment: true, commitmentEndsOn: '2027-06-01', tickedByDefault: false, includedByAll: false }),
  member(5, { customPrice: true, amountCents: 9000, tickedByDefault: false, includedByAll: false }),
  member(6, { skipReason: 'switch_scheduled', tickedByDefault: false, includedByAll: false }),
  member(7, { householdReach: 'suppressed' })];
const initial: PlanPriceChangePreview = { plan, amountCents: 12000, effectiveOn: '2026-12-13', today: '2026-11-13', change: 'increase',
  memberships: rows, total: rows.length, households: 5, householdsWithoutAddress: 0, householdsPayerErased: 0, householdsSuppressed: 1, switchesToPlan: 1, canEmail: true };
const result: PlanPriceChangeResult = { planId: plan.id, amountCents: 12000, effectiveOn: initial.effectiveOn,
  scheduled: [id(2)], skipped: [{ id: id(7), reason: 'changed' }], householdsNotified: 1, householdsWithoutAddress: 0, householdsPayerErased: 0, householdsSuppressed: 0 };
const input = { revision: 4, amountCents: 12000, name: 'Renamed', taxRateIds: [] };
function start(changes: Partial<PlanPriceChangePreview> = {}, edits: Record<string, unknown> = input) {
  const call = vi.fn(async (name: string) => ({ data: name === 'updatePlan' ? { ...plan, revision: 5 }
    : name === 'previewPlanPriceChange' ? { ...initial, ...changes } : result }));
  const client = { call } as unknown as BillingClient;
  const done = vi.fn(async () => {}), reload = vi.fn(async () => {}), cancel = vi.fn();
  const state: PriceChangeState = planTermsChanged(plan, edits) ? { kind: 'terms', plan, input: edits }
    : { kind: 'price', plan, input: edits, initial: { ...initial, ...changes } };
  const onResult = vi.fn();
  render(<PriceChange {...state} client={client} done={done} reload={reload} cancel={cancel} onResult={onResult}/>);
  return { call, done, reload, cancel, onResult };
}
const choose = (name = 'Choose members') => fireEvent.click(screen.getByRole('radio', { name }));
const tick = (name: string) => screen.getAllByRole('checkbox', { name: 'Move ' + name })[0] as HTMLInputElement;
const review = () => fireEvent.click(screen.getByRole('button', { name: 'Review change' }));
const apply = () => fireEvent.click(screen.getByRole('button', { name: 'Apply price change' }));
afterEach(cleanup);

describe('plan price change step', () => {
  it('groups preview and result counts while submitting numeric membership revisions', async () => {
    const f = start({ switchesToPlan: 1200 }, { revision: plan.revision, amountCents: 12000, name: plan.name, taxRateIds: [] });
    choose(); review();
    expect(screen.getByText(/1,200/)).toBeDefined();
    f.call.mockResolvedValueOnce({ data: { ...result, householdsNotified: 2400, householdsWithoutAddress: 3600,
      householdsPayerErased: 4800, householdsSuppressed: 5600 } });
    apply();
    await waitFor(() => expect(f.onResult).toHaveBeenCalledWith(expect.objectContaining({ householdsNotified: 2400 })));
    expect(screen.queryByRole('heading', { name: 'Price change result' })).toBeNull();
    for (const count of ['2,400', '3,600', '4,800', '5,600']) expect(screen.getByText(new RegExp(count))).toBeDefined();
  });
  it.each([{ interval: 'annual' }, { currency: 'USD' }])('offers only new members when the price and terms change: %j', async terms => {
    const f = start({}, { ...input, ...terms });
    expect(screen.getAllByRole('radio')).toHaveLength(1);
    expect(screen.getByRole('note').textContent).toContain('Existing memberships keep their current terms and price');
    expect(screen.queryByRole('radio', { name: 'Choose members' })).toBeNull();
    review(); apply(); await waitFor(() => expect(f.done).toHaveBeenCalledOnce());
    expect(f.call).toHaveBeenCalledExactlyOnceWith('updatePlan', { ...input, ...terms }, { planId: plan.id });
  });
  it('applies a price-only edit without updating the plan or adding a revision first', async () => {
    const f = start({}, { revision: plan.revision, amountCents: 12000, name: plan.name, taxRateIds: [] });
    choose(); review(); apply(); await waitFor(() => expect(f.onResult).toHaveBeenCalledOnce());
    expect(f.call).toHaveBeenCalledExactlyOnceWith('applyPlanPriceChange', expect.objectContaining({ planRevision: plan.revision }), { planId: plan.id });
  });
  it('recovers a lost new-members-only save without applying to existing memberships', async () => {
    const f = start({}, { ...input, interval: 'annual' });
    f.call.mockRejectedValueOnce(new Error('Connection lost'))
      .mockResolvedValueOnce({ data: { ...plan, name: input.name, amountCents: input.amountCents, interval: 'annual', revision: 6 } });
    review(); apply(); await waitFor(() => expect(f.done).toHaveBeenCalledOnce());
    expect(f.call.mock.calls.map(call => call[0])).toEqual(['updatePlan', 'getPlan']);
  });
  it.each([false, true])('recovers a committed plan save whose response was lost, then applies once (conflict %s)', async conflict => {
    const f = start();
    f.call.mockRejectedValueOnce(conflict ? new ApiError(409, 'conflict') : new Error('Connection lost'))
      .mockResolvedValueOnce({ data: { ...plan, name: input.name, revision: 6 } });
    choose(); review(); apply(); await waitFor(() => expect(f.onResult).toHaveBeenCalledOnce());
    expect(f.call.mock.calls.map(call => call[0])).toEqual(['updatePlan', 'getPlan', 'applyPlanPriceChange']);
    expect(f.call).toHaveBeenLastCalledWith('applyPlanPriceChange', expect.objectContaining({ planRevision: 6 }), { planId: plan.id });
  });
  it('does not adopt a lost save when the fresh plan differs, and can recover on retry', async () => {
    const f = start();
    f.call.mockRejectedValueOnce(new Error('Connection lost')).mockResolvedValueOnce({ data: { ...plan, name: 'Someone else', revision: 6 } });
    choose(); review(); apply(); await screen.findByRole('alert');
    expect(f.call.mock.calls.map(call => call[0])).toEqual(['updatePlan', 'getPlan']);
    f.call.mockRejectedValueOnce(new ApiError(409, 'conflict')).mockResolvedValueOnce({ data: { ...plan, name: input.name, revision: 7 } });
    fireEvent.click(screen.getByRole('button', { name: 'Retry this price change' }));
    await waitFor(() => expect(f.onResult).toHaveBeenCalledOnce());
    expect(f.call).toHaveBeenLastCalledWith('applyPlanPriceChange', expect.objectContaining({ planRevision: 7 }), { planId: plan.id });
  });
  it('shows the refusal for an invalid apply date and keeps retry and reload available', async () => {
    const f = start();
    f.call.mockResolvedValueOnce({ data: { ...plan, revision: 5 } })
      .mockRejectedValueOnce(new ApiError(400, 'request_failed', ['price_change_date_passed']));
    choose(); review(); apply();
    expect((await screen.findByRole('alert')).textContent).toContain('The price change must start on or after today');
    expect(screen.getByRole('button', { name: 'Retry this price change' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Reload plan and start again' })).toBeTruthy();
  });
  describe.each([
    { language: 'en', texts: ['Plan not found', 'Membership not found', 'Invalid price change request',
      'The price change must start on or after today', 'Amounts in KWD must be a multiple of 10 minor units.'] },
    { language: 'pt-BR', texts: ['Plano não encontrado', 'Matrícula não encontrada', 'Solicitação de mudança de preço inválida',
      'A mudança de preço precisa começar hoje ou depois', 'Valores em KWD devem ser múltiplos de 10 unidades menores.'] },
  ])('apply refusals in $language', ({ language, texts }) => {
    beforeAll(() => loadLanguage(language));
    afterAll(() => loadLanguage('en'));
    /** The alert's text after an apply the server refuses with `details`, in a Kuwaiti-dinar gym. */
    async function refused(status: number, reason: string | undefined, message: string) {
      const dinar: Plan = { ...plan, currency: 'KWD' };
      const client = createBillingClient(async (_path, options) => options?.method === 'PATCH' ? Response.json({ data: { ...dinar, revision: 5 } })
        : Response.json({ error: { code: status === 404 ? 'not_found' : 'invalid_request', message,
          ...(reason ? { details: { reason: [reason] } } : {}) } }, { status }));
      render(<PriceChange kind="price" plan={dinar} input={input} initial={{ ...initial, plan: dinar }} client={client}
        done={async () => {}} reload={async () => {}} cancel={() => {}} onResult={() => {}}/>);
      choose(text('pcChoice_chosen'));
      fireEvent.click(screen.getByRole('button', { name: text('pcReview') }));
      fireEvent.click(screen.getByRole('button', { name: text('pcApply') }));
      return (await screen.findByRole('alert')).querySelector('p')!.textContent;
    }
    it.each([
      [404, 'plan_not_found', 0], [404, 'membership_not_found', 1], [400, 'price_change_invalid', 2],
      [400, 'price_change_date_passed', 3], [400, 'price_off_step', 4],
    ] as const)('words a %i %s from the reason, whatever the server\'s message says', async (status, reason, index) => {
      expect(await refused(status, reason, 'Something the server wrote')).toBe(texts[index]);
    });
    it('shows the general error without a reason it knows, even for a message the server used to be told by', async () => {
      expect(await refused(404, undefined, 'Plan not found')).toBe(text('error'));
      cleanup();
      expect(await refused(400, 'unknown_reason', 'Private SQL detail')).toBe(text('error'));
    });
  });
  describe.each([
    { language: 'en', passed: 'The price change must start on or after today', step: 'Amounts in KWD must be a multiple of 10 minor units.' },
    { language: 'pt-BR', passed: 'A mudança de preço precisa começar hoje ou depois', step: 'Valores em KWD devem ser múltiplos de 10 unidades menores.' },
  ])('preview refusals in $language', ({ language, passed, step }) => {
    beforeAll(() => loadLanguage(language));
    afterAll(() => loadLanguage('en'));
    it.each([
      ['price_change_date_passed', passed], ['price_off_step', step], ['unknown_reason', undefined],
    ])('words a refused preview of another date for %s', async (reason, expected) => {
      const dinar: Plan = { ...plan, currency: 'KWD' };
      const client = createBillingClient(async () => Response.json({ error: { code: 'invalid_request', message: 'Something the server wrote',
        details: { reason: [reason] } } }, { status: 400 }));
      render(<PriceChange kind="price" plan={dinar} input={input} initial={{ ...initial, plan: dinar }} client={client}
        done={async () => {}} reload={async () => {}} cancel={() => {}} onResult={() => {}}/>);
      choose(text('pcChoice_chosen'));
      fireEvent.change(screen.getByLabelText(text('pcDate')), { target: { value: '2026-12-20' } });
      fireEvent.click(screen.getByRole('button', { name: text('pcRefresh') }));
      expect((await screen.findByRole('alert')).querySelector('p')!.textContent).toBe(expected ?? text('error'));
    });
  });
  it('saves new members only through the plan update, without calling apply', async () => {
    const f = start(); review(); apply();
    await waitFor(() => expect(f.done).toHaveBeenCalledOnce());
    expect(f.call.mock.calls).toEqual([['updatePlan', input, { planId: plan.id }]]);
  });
  it('defaults to the preview ticks and an email notice, leaving exceptional rows tickable and skipped rows disabled', () => {
    start(); choose();
    expect((screen.getByLabelText('Email households about this change') as HTMLInputElement).checked).toBe(true);
    expect(['Ada', 'Bea', 'Cal', 'Dee', 'Eve', 'Fox'].map(name => tick(name).checked)).toEqual([true, false, false, false, false, true]);
    expect(tick('Cal').disabled).toBe(false); expect(tick('Dee').disabled).toBe(false); expect(tick('Eve').disabled).toBe(true);
    expect(screen.getAllByText('A switch to another plan is already scheduled.')).toHaveLength(2);
  });
  it('filters by name, status, commitment and custom price without changing the selection', () => {
    start(); choose();
    fireEvent.change(screen.getByLabelText('Search by member name'), { target: { value: 'cal' } });
    expect(screen.queryByRole('checkbox', { name: 'Move Ada' })).toBeNull(); expect(tick('Cal')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Search by member name'), { target: { value: '' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Status' }), { target: { value: 'frozen' } }); expect(tick('Bea')).toBeTruthy();
    expect(screen.queryByRole('checkbox', { name: 'Move Ada' })).toBeNull();
    fireEvent.change(screen.getByRole('combobox', { name: 'Status' }), { target: { value: '' } });
    fireEvent.click(screen.getByLabelText('In a commitment')); expect(tick('Cal')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('In a commitment')); fireEvent.click(screen.getByLabelText('Custom price', { selector: 'input' })); expect(tick('Dee')).toBeTruthy();
    expect(screen.getByText('Selected: 2. Visible with these filters: 1. Filters do not change your selection.')).toBeTruthy();
  });
  it('sends exactly the chosen subset, including explicit commitment and custom-price ticks, using the updated plan revision', async () => {
    const f = start(); choose(); fireEvent.click(tick('Ada')); fireEvent.click(tick('Fox')); fireEvent.click(tick('Cal')); fireEvent.click(tick('Dee'));
    review(); apply(); await waitFor(() => expect(f.onResult).toHaveBeenCalledOnce());
    expect(f.call).toHaveBeenNthCalledWith(1, 'updatePlan', { ...input, amountCents: 10000 }, { planId: plan.id });
    expect(f.call).toHaveBeenNthCalledWith(2, 'applyPlanPriceChange', expect.objectContaining({ planRevision: 5, amountCents: 12000, notify: true,
      effectiveOn: initial.effectiveOn, memberships: [{ id: id(4), revision: 4 }, { id: id(5), revision: 5 }] }), { planId: plan.id });
  });
  it.each([false, true])('All includes frozen memberships and includes exceptions only when requested: %s', async include => {
    const f = start(); choose('All existing members');
    expect(tick('Bea').checked).toBe(true); expect(tick('Cal').checked).toBe(false);
    if (include) fireEvent.click(screen.getByLabelText('Include commitments and custom prices too'));
    review();
    expect(screen.getByText('Frozen memberships moving: 1.')).toBeTruthy();
    expect(screen.getByText(`Memberships keeping their terms: in a commitment ${include ? 0 : 1}; custom price ${include ? 0 : 1}. A membership can be in both groups.`)).toBeTruthy();
    apply(); await waitFor(() => expect(f.onResult).toHaveBeenCalledOnce());
    expect(f.call).toHaveBeenLastCalledWith('applyPlanPriceChange', expect.objectContaining({ memberships: rows.filter(row => !row.skipReason && (include || row.includedByAll))
      .map(row => ({ id: row.id, revision: row.revision })) }), { planId: plan.id });
  });
  it('keeps the key, revision, date, notice and list across an ambiguous failure and retries without another plan update', async () => {
    const f = start(); f.call.mockResolvedValueOnce({ data: { ...plan, revision: 5 } }).mockRejectedValueOnce(new Error('Connection lost'));
    choose(); review(); apply(); await screen.findByRole('alert');
    const retry = screen.getByRole('button', { name: 'Retry this price change' }); fireEvent.click(retry);
    await waitFor(() => expect(f.onResult).toHaveBeenCalledOnce());
    expect(f.call.mock.calls[1]).toEqual(f.call.mock.calls[2]); expect(f.call.mock.calls.filter(call => call[0] === 'updatePlan')).toHaveLength(1);
  });
  it('offers the reload as a way out when an attempted apply keeps failing', async () => {
    const f = start(); f.call.mockResolvedValueOnce({ data: { ...plan, revision: 5 } }).mockRejectedValueOnce(new Error('Still failing'));
    choose(); review(); apply(); await screen.findByRole('alert');
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Retry this price change' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Reload plan and start again' })); await waitFor(() => expect(f.reload).toHaveBeenCalledOnce());
  });
  it('disables and unticks the notice when member email is unavailable, and sends notify false', async () => {
    const f = start({ canEmail: false, change: 'decrease', amountCents: 9000 }); choose();
    const notice = screen.getByLabelText('Email households about this change') as HTMLInputElement;
    expect(notice.checked).toBe(false); expect(notice.disabled).toBe(true); expect(screen.getByRole('note')).toBeTruthy();
    review(); apply(); await waitFor(() => expect(f.onResult).toHaveBeenCalledOnce());
    expect(f.call).toHaveBeenLastCalledWith('applyPlanPriceChange', expect.objectContaining({ notify: false }), { planId: plan.id });
  });
  it('counts selected households once, separating suppressed, missing-address and erased payers', () => {
    start({ memberships: [member(2), member(3, { householdId: id(102) }), member(4, { householdReach: 'no_address' }),
      member(5, { householdReach: 'payer_erased' }), member(6, { householdReach: 'suppressed' })] }); choose(); review();
    expect(screen.getByText('Households to email: 1.')).toBeTruthy();
    expect(screen.getByText('Households without a valid email address: 1. Tell them another way.')).toBeTruthy();
    expect(screen.getByText(/Households not emailed because.*: 1\./)).toBeTruthy(); expect(screen.getByText(/Households whose payer was erased: 1\./)).toBeTruthy();
  });
  it.each([{ date: '2026-11-20', notify: true }, { date: initial.effectiveOn, notify: false }])('requires confirmation for an increase on $date with notify $notify', ({ date, notify }) => {
    start({ effectiveOn: date }); choose(); if (!notify) fireEvent.click(screen.getByLabelText('Email households about this change')); review();
    const button = screen.getByRole('button', { name: 'Apply price change' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true); fireEvent.click(screen.getByLabelText(/I confirm applying this increase/)); expect(button.disabled).toBe(false);
  });
  it('does not warn for a decrease, even today and without email', () => {
    start({ effectiveOn: initial.today, amountCents: 9000, change: 'decrease', canEmail: false }); choose(); review();
    expect(screen.queryByText(/This increase gives fewer/)).toBeNull(); expect((screen.getByRole('button', { name: 'Apply price change' }) as HTMLButtonElement).disabled).toBe(false);
  });
  it('shows the result with member names, skip reasons and truthful notice counts', async () => {
    const f = start(); choose(); review(); apply();
    await waitFor(() => expect(f.onResult).toHaveBeenCalledOnce());
    expect(screen.getByText('Ada', { selector: 'li' })).toBeTruthy(); expect(screen.getByText(/Fox: The membership changed/)).toBeTruthy();
    expect(screen.getByText(/Reachable households with a notice queued: 1\./)).toBeTruthy(); fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(f.done).toHaveBeenCalledOnce());
  });
  it.each([{ reasons: [] }, { reasons: ['request_reused'] }])('blocks a stale or reused request and offers reload: $reasons', async ({ reasons }) => {
    const f = start(); f.call.mockResolvedValueOnce({ data: { ...plan, revision: 5 } }).mockRejectedValueOnce(new ApiError(409, 'conflict', reasons));
    choose(); review(); apply(); await screen.findByRole('alert');
    expect((screen.getByRole('button', { name: 'Retry this price change' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Reload plan and start again' })); await waitFor(() => expect(f.reload).toHaveBeenCalledOnce());
  });
  it('requires a fresh preview for a new date before review', async () => {
    const f = start(); choose();
    fireEvent.change(screen.getByLabelText('Effective from'), { target: { value: '2026-12-20' } });
    expect((screen.getByRole('button', { name: 'Review change' }) as HTMLButtonElement).disabled).toBe(true);
    f.call.mockResolvedValueOnce({ data: { ...initial, effectiveOn: '2026-12-20' } });
    fireEvent.click(screen.getByRole('button', { name: 'Update preview for this date' }));
    await waitFor(() => expect((screen.getByRole('button', { name: 'Review change' }) as HTMLButtonElement).disabled).toBe(false));
    expect(f.call).toHaveBeenCalledWith('previewPlanPriceChange', undefined, { planId: plan.id }, { amountCents: 12000, effectiveOn: '2026-12-20' });
  });
  it('refuses All when the preview is truncated, while permitting an explicit subset', () => {
    start({ total: 2001 }); choose('All existing members'); expect(screen.getByRole('alert')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Review change' }) as HTMLButtonElement).disabled).toBe(true); choose();
    expect((screen.getByRole('button', { name: 'Review change' }) as HTMLButtonElement).disabled).toBe(false);
  });
});
