// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { canStaff, type StaffRole } from '@plaingym/shared';
import type { Discount, Membership, Plan, ShellBootstrap } from '@plaingym/shared/contracts';
import { ShellServicesContext } from '../../../app/context.js';
import { createShellServices } from '../../../app/services.js';
import { userNames } from '../../../components/ui/page.js';
import { breaksAnywhere } from '../../../components/ui/wrap.test-helper.js';
import { ApiError } from '../../../lib/api.js';
import { billingClient, type BillingClient } from '../catalog/api.js';
import { MembershipPanel } from '../memberships/member-tab.js';
import { CatalogPage, CatalogWorkspace } from '../catalog/page.js';
import { DiscountEditor } from './editor.js';
import { DiscountCatalog } from './catalog.js';
import type { DiscountClient } from './api.js';

const id = (n: number) => '019a0af0-9c00-7000-8000-' + String(n).padStart(12, '0'), createdAt = '2026-11-12T12:00:00Z';
const plan: Plan = { id: id(2), createdAt, name: 'Unlimited', currency: 'USD', amountCents: 10000, interval: 'monthly', signupFeeCents: 1000,
  trialDays: 0, commitmentMonths: null, active: true, revision: 1, taxRateIds: [] };
const discount: Discount = { id: id(3), createdAt, name: 'Family offer', code: 'FAMILY', percentBasisPoints: 1250, amountCents: null,
  currency: 'USD', waivesSignupFee: true, duration: 'cycles', cycles: 3, endsOn: null, maxUses: 10, uses: 2, termsLocked: true, active: true, planIds: [plan.id], revision: 4 };
const row: Membership = { id: id(4), createdAt, memberId: id(5), householdId: id(6), planId: plan.id, status: 'active', currency: 'USD', amountCents: 10000,
  interval: 'monthly', startsOn: '2026-11-01', nextDueOn: '2026-12-01', trialEndsOn: null, frozenAt: null, resumesOn: null, cancelledAt: null,
  commitmentEndsOn: null, scheduledPlanId: null, scheduledAmountCents: null, scheduledInterval: null, scheduledOn: null, revision: 7,
  discount: { id: id(7), discountId: discount.id, name: discount.name, percentBasisPoints: 1250, amountCents: null, currency: 'USD', waivesSignupFee: true,
    duration: 'cycles', cyclesLeft: 1200, planIds: [plan.id] } };
function clients() {
  const discounts: DiscountClient = { list: vi.fn(async () => [discount]), create: vi.fn(async () => ({ data: discount })), update: vi.fn(async () => ({ data: discount })) };
  const billing = { ...billingClient, plans: vi.fn(async () => [plan]), taxes: vi.fn(async () => []), charges: vi.fn(async () => []), settings: vi.fn(async () => ({ currency: 'USD' })),
    memberships: vi.fn(async () => [row]), member: vi.fn(async () => ({ householdId: row.householdId })),
    householdBilling: vi.fn(async () => ({ billingDay: null })), call: vi.fn(async () => ({ data: row })) } as unknown as BillingClient;
  return { discounts, billing };
}
function start(view: React.ReactNode, role: StaffRole = 'owner') {
  const data: ShellBootstrap = { gym: { id: id(1), name: 'Gym', currency: 'USD', timezone: 'UTC', enabledModules: [] },
    session: { userId: id(8), displayName: 'Staff', roles: [role], member: false }, login: { password: true, magicLink: false } };
  return render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <ShellServicesContext.Provider value={createShellServices(async () => data)}>{view}</ShellServicesContext.Provider>
  </QueryClientProvider>);
}
function panel(role: StaffRole = 'owner', membership = row) {
  const api = clients(); vi.mocked(api.billing.memberships).mockResolvedValue([membership]);
  start(<MembershipPanel gymId={id(1)} memberId={row.memberId} manage={canStaff([role], 'plans.manage')} client={api.billing} discounts={api.discounts}/>, role);
  return api;
}
const field = (label: string | RegExp, value: string, scope: Pick<typeof screen, 'getByLabelText'> = screen) => fireEvent.change(scope.getByLabelText(label), { target: { value } });
const save = () => fireEvent.submit(screen.getByRole('button', { name: 'Save discount' }).closest('form')!);
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it('lists benefits, uses, eligibility, locked terms and optional inactive cards', async () => {
  const api = clients(); vi.mocked(api.discounts.list).mockResolvedValue([discount, { ...discount, id: id(9), name: 'Old offer', active: false }]);
  start(<DiscountCatalog gymId={id(1)} client={api.discounts} billing={api.billing}/>);
  expect(await screen.findByText('Uses: 2 / 10')).toBeDefined();
  expect(screen.getByText('12.5% off · Sign-up fee waived')).toBeDefined();
  expect(screen.getByText('Plans: Unlimited')).toBeDefined(); expect(screen.getByText('Terms locked: it has been used.')).toBeDefined();
  expect(screen.queryByText('Old offer')).toBeNull(); fireEvent.click(screen.getByLabelText('Show inactive discounts'));
  expect(screen.getByText('Old offer')).toBeDefined();
});
it.each([0, 2])('disables historically used terms with %s current uses but permits metadata edits', async uses => {
  const api = clients(); start(<DiscountEditor record={{ ...discount, uses }} plans={[plan]} currency="USD" client={api.discounts} close={vi.fn()} saved={vi.fn()}/>);
  expect((screen.getByLabelText('Discount type').closest('fieldset') as HTMLFieldSetElement).disabled).toBe(true);
  field('Name', 'Renamed'); fireEvent.click(screen.getByLabelText('Active')); save();
  await waitFor(() => expect(api.discounts.update).toHaveBeenCalledWith(discount.id, {
    name: 'Renamed', code: 'FAMILY', endsOn: null, maxUses: 10, active: false, planIds: [plan.id], revision: 4,
  }));
});
it('shows the catalog terms lock even with zero current uses', async () => {
  const api = clients(); vi.mocked(api.discounts.list).mockResolvedValue([{ ...discount, uses: 0 }]);
  start(<DiscountCatalog gymId={id(1)} client={api.discounts} billing={api.billing}/>);
  expect(await screen.findByText('Uses: 0 / 10')).toBeDefined();
  expect(screen.getByText('Terms locked: it has been used.')).toBeDefined();
});
it('allows editing the terms of a never-applied discount', async () => {
  const api = clients(); start(<DiscountEditor record={{ ...discount, uses: 0, termsLocked: false }} plans={[plan]} currency="USD" client={api.discounts} close={vi.fn()} saved={vi.fn()}/>);
  expect((screen.getByLabelText('Discount type').closest('fieldset') as HTMLFieldSetElement).disabled).toBe(false);
  field('Percentage (up to 100)', '20'); save();
  await waitFor(() => expect(api.discounts.update).toHaveBeenCalledWith(discount.id, expect.objectContaining({ percentBasisPoints: 2000, revision: 4 })));
});
it('creates a fixed amount in the currency minor units and preserves duration and plan selection', async () => {
  const api = clients(); start(<DiscountEditor plans={[plan]} currency="USD" client={api.discounts} close={vi.fn()} saved={vi.fn()}/>);
  field('Name', 'Ten off'); field('Discount type', 'amount'); field('Amount (USD)', '10.50'); field('Duration', 'cycles'); field('Number of cycles', '3');
  fireEvent.click(screen.getByLabelText(plan.name)); save();
  await waitFor(() => expect(api.discounts.create).toHaveBeenCalledWith(expect.objectContaining({ amountCents: 1050, percentBasisPoints: null, currency: 'USD', cycles: 3, duration: 'cycles', planIds: [plan.id] })));
});
it.each(['0', '100.01', '10.125', 'abc'])('rejects invalid percentage %s before transport', async value => {
  const api = clients(); start(<DiscountEditor plans={[plan]} currency="USD" client={api.discounts} close={vi.fn()} saved={vi.fn()}/>);
  field('Name', 'Offer'); field('Discount type', 'percent'); field('Percentage (up to 100)', value); save();
  expect(await screen.findByRole('alert')).toBeDefined(); expect(api.discounts.create).not.toHaveBeenCalled();
});
it('gives the code fields patterns browsers compile with the v flag', async () => {
  const patterns = () => [...document.querySelectorAll('input[pattern]')].map(input => input.getAttribute('pattern')!);
  const api = clients(); start(<DiscountEditor plans={[plan]} currency="USD" client={api.discounts} close={vi.fn()} saved={vi.fn()}/>);
  const found = patterns(); cleanup(); panel();
  const form = within((await screen.findByRole('button', { name: 'Assign a plan' })).closest('form')!);
  fireEvent.change(form.getByLabelText('Discount', { exact: true }), { target: { value: 'code' } });
  found.push(...patterns()); expect(found.length).toBeGreaterThanOrEqual(2);
  for (const pattern of found) expect(new RegExp('^(?:' + pattern + ')$', 'v').test('FAMILY-10')).toBe(true);
});
it('keeps a conflicted editor open and blocks resubmitting its stale revision', async () => {
  const api = clients(); vi.mocked(api.discounts.update).mockRejectedValue(new ApiError(409, 'conflict', ['revision_conflict']));
  start(<DiscountEditor record={discount} plans={[plan]} currency="USD" client={api.discounts} close={vi.fn()} saved={vi.fn()}/>); save();
  expect(await screen.findByRole('alert')).toHaveProperty('textContent', expect.stringContaining('Close and reload'));
  expect((screen.getByRole('button', { name: 'Save discount' }) as HTMLButtonElement).disabled).toBe(true);
});
it('keeps edits and Save available after a duplicate name refusal', async () => {
  const api = clients(); vi.mocked(api.discounts.update).mockRejectedValueOnce(new ApiError(409, 'conflict', ['discount_duplicate']));
  start(<DiscountEditor record={discount} plans={[plan]} currency="USD" client={api.discounts} close={vi.fn()} saved={vi.fn()}/>);
  field('Name', 'Duplicate'); save();
  expect((await screen.findByRole('alert')).textContent).toContain('name or code already exists');
  expect((screen.getByRole('button', { name: 'Save discount' }) as HTMLButtonElement).disabled).toBe(false);
  field('Name', 'Unique'); save();
  await waitFor(() => expect(api.discounts.update).toHaveBeenLastCalledWith(discount.id, expect.objectContaining({ name: 'Unique', revision: discount.revision })));
});
it('words a conflict without a known reason as a refusal and leaves Save available', async () => {
  const api = clients(); vi.mocked(api.discounts.update).mockRejectedValueOnce(new ApiError(409, 'conflict'));
  start(<DiscountEditor record={discount} plans={[plan]} currency="USD" client={api.discounts} close={vi.fn()} saved={vi.fn()}/>); save();
  expect((await screen.findByRole('alert')).textContent).toContain('Review your entries');
  expect((screen.getByRole('button', { name: 'Save discount' }) as HTMLButtonElement).disabled).toBe(false);
});
it.each(['membership_fee_only', 'discount_scheduled_plan'])('keeps the membership form usable after %s', async reason => {
  const api = panel(); vi.mocked(api.billing.call).mockRejectedValueOnce(new ApiError(409, 'conflict', [reason]));
  fireEvent.click(await screen.findByRole('button', { name: 'Change discount' }));
  const form = within(screen.getByRole('button', { name: 'Apply discount' }).closest('form')!);
  field('Discount', 'code', form); field('Discount code', 'WAIVER', form);
  fireEvent.submit(screen.getByRole('button', { name: 'Apply discount' }).closest('form')!);
  expect((await screen.findByRole('alert')).textContent).toMatch(/sign-up fee|scheduled plan/);
  expect((screen.getByRole('button', { name: 'Apply discount' }) as HTMLButtonElement).disabled).toBe(false);
  field('Discount code', 'FAMILY', form);
  fireEvent.submit(screen.getByRole('button', { name: 'Apply discount' }).closest('form')!);
  await waitFor(() => expect(api.billing.call).toHaveBeenLastCalledWith('setMembershipDiscount', { revision: row.revision, discount: { code: 'FAMILY' } }, { membershipId: row.id }));
});
it('shares the catalog query and does not reload on Cancel, but reloads on a stale Close and on save', async () => {
  const api = clients();
  start(<><CatalogWorkspace gymId={id(1)} client={api.billing}/><DiscountCatalog gymId={id(1)} client={api.discounts} billing={api.billing}/></>);
  const open = async () => fireEvent.click(await screen.findByRole('button', { name: 'Edit ' + discount.name }));
  await open();
  expect(api.billing.plans).toHaveBeenCalledTimes(1); expect(api.billing.settings).toHaveBeenCalledTimes(1);
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
  expect(api.discounts.list).toHaveBeenCalledTimes(1);
  await open(); vi.mocked(api.discounts.update).mockRejectedValueOnce(new ApiError(409, 'conflict', ['revision_conflict'])); save();
  fireEvent.click(await screen.findByRole('button', { name: 'Close and reload' }));
  await waitFor(() => expect(api.discounts.list).toHaveBeenCalledTimes(2));
  await open(); save();
  await waitFor(() => expect(api.discounts.list).toHaveBeenCalledTimes(3));
  expect(api.billing.plans).toHaveBeenCalledTimes(1); expect(api.billing.settings).toHaveBeenCalledTimes(1);
});
it('reloads the discount list when Cancel closes the editor after a terms-used refusal', async () => {
  const api = clients();
  vi.mocked(api.discounts.list).mockResolvedValueOnce([{ ...discount, termsLocked: false, uses: 0 }]);
  vi.mocked(api.discounts.update).mockRejectedValueOnce(new ApiError(409, 'conflict', ['discount_terms_used']));
  start(<DiscountCatalog gymId={id(1)} client={api.discounts} billing={api.billing}/>);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit ' + discount.name }));
  const dialog = within(screen.getByRole('dialog'));
  field('Percentage (up to 100)', '15', dialog);
  save();
  expect(await dialog.findByText('This discount has been used. Create another discount to change its terms.')).toBeDefined();
  fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
  expect(api.discounts.list).toHaveBeenCalledTimes(1);
  fireEvent.click(dialog.getByRole('button', { name: 'Discard changes' }));
  await waitFor(() => expect(api.discounts.list).toHaveBeenCalledTimes(2));
  expect(screen.queryByRole('dialog')).toBeNull();
});
it('keeps an edited discount draft when Cancel is kept editable, then closes on discard without reloading', async () => {
  const api = clients();
  start(<><CatalogWorkspace gymId={id(1)} client={api.billing}/><DiscountCatalog gymId={id(1)} client={api.discounts} billing={api.billing}/></>);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit ' + discount.name }));
  const dialog = screen.getByRole('dialog'), form = within(dialog);
  field('Name', 'Renamed', form);
  fireEvent.click(form.getByRole('button', { name: 'Cancel' }));
  expect(form.getByText('Discard your unsaved changes?')).toBeDefined();
  fireEvent.click(form.getByRole('button', { name: 'Keep editing' }));
  expect((form.getByLabelText('Name') as HTMLInputElement).value).toBe('Renamed');
  expect(screen.getByRole('dialog')).toBe(dialog);
  expect(api.discounts.list).toHaveBeenCalledTimes(1);
  fireEvent.click(form.getByRole('button', { name: 'Cancel' }));
  fireEvent.click(form.getByRole('button', { name: 'Discard changes' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(api.discounts.list).toHaveBeenCalledTimes(1);
  expect(api.discounts.update).not.toHaveBeenCalled();
});
it('closes an unedited discount editor at once through Cancel without reloading its catalog', async () => {
  const api = clients();
  start(<><CatalogWorkspace gymId={id(1)} client={api.billing}/><DiscountCatalog gymId={id(1)} client={api.discounts} billing={api.billing}/></>);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit ' + discount.name }));
  const dialog = screen.getByRole('dialog'), form = within(dialog);
  fireEvent.click(form.getByRole('button', { name: 'Cancel' }));
  expect(screen.queryByText('Discard your unsaved changes?')).toBeNull();
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(api.discounts.list).toHaveBeenCalledTimes(1);
});
it('keeps an edited stale discount editor open on Close and reload until discarded, then reloads once', async () => {
  const api = clients(); vi.mocked(api.discounts.update).mockRejectedValueOnce(new ApiError(409, 'conflict', ['revision_conflict']));
  start(<><CatalogWorkspace gymId={id(1)} client={api.billing}/><DiscountCatalog gymId={id(1)} client={api.discounts} billing={api.billing}/></>);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit ' + discount.name }));
  const dialog = screen.getByRole('dialog'), form = within(dialog);
  field('Name', 'Renamed', form); save();
  expect(await form.findByRole('alert')).toHaveProperty('textContent', expect.stringContaining('Close and reload'));
  fireEvent.click(form.getByRole('button', { name: 'Close and reload' }));
  expect(form.getByText('Discard your unsaved changes?')).toBeDefined();
  fireEvent.click(form.getByRole('button', { name: 'Keep editing' }));
  expect(screen.getByRole('dialog')).toBe(dialog);
  expect(form.getByRole('button', { name: 'Close and reload' })).toBeDefined();
  expect(api.discounts.list).toHaveBeenCalledTimes(1);
  fireEvent.click(form.getByRole('button', { name: 'Close and reload' }));
  fireEvent.click(form.getByRole('button', { name: 'Discard changes' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  await waitFor(() => expect(api.discounts.list).toHaveBeenCalledTimes(2));
});
it.each(['named', 'code'])('assigns with a discount using %s selection', async mode => {
  const api = panel();
  const form = within((await screen.findByRole('button', { name: 'Assign a plan' })).closest('form')!);
  fireEvent.change(form.getByLabelText('Discount', { exact: true }), { target: { value: mode } });
  if (mode === 'named') {
    await form.findByRole('option', { name: /Family offer/ });
    fireEvent.change(form.getByLabelText('Choose a discount'), { target: { value: discount.id } });
  } else fireEvent.change(form.getByLabelText('Discount code'), { target: { value: 'fAmIlY' } });
  fireEvent.submit(form.getByRole('button', { name: 'Assign a plan' }).closest('form')!);
  await waitFor(() => expect(api.billing.call).toHaveBeenCalledWith('assignMembership', expect.objectContaining({ discount: mode === 'named' ? { discountId: discount.id } : { code: 'fAmIlY' } }), {}));
});
it.each([true, false])('replaces or adds the card discount with its revision (existing %s)', async existing => {
  const api = panel('admin', { ...row, discount: existing ? row.discount : null });
  fireEvent.click(await screen.findByRole('button', { name: existing ? 'Change discount' : 'Add discount' }));
  const form = within(screen.getByRole('button', { name: 'Apply discount' }).closest('form')!);
  fireEvent.change(form.getByLabelText('Discount'), { target: { value: 'code' } });
  fireEvent.change(form.getByLabelText('Discount code'), { target: { value: 'FAMILY' } });
  fireEvent.submit(form.getByRole('button', { name: 'Apply discount' }).closest('form')!);
  await waitFor(() => expect(api.billing.call).toHaveBeenCalledWith('setMembershipDiscount', { revision: 7, discount: { code: 'FAMILY' } }, { membershipId: row.id }));
});
it.each([true, false])('offers named discounts that cover the current and scheduled plan (scheduled: %s)', async scheduled => {
  const nextPlanId = id(10);
  const currentOnly = { ...discount, name: 'Current plan only' };
  const bothPlans = { ...discount, id: id(11), name: 'Both plans', planIds: [plan.id, nextPlanId] };
  const allPlans = { ...discount, id: id(12), name: 'All plans', planIds: [] };
  const api = panel('admin', { ...row, scheduledPlanId: scheduled ? nextPlanId : null });
  vi.mocked(api.discounts.list).mockResolvedValue([currentOnly, bothPlans, allPlans]);
  fireEvent.click(await screen.findByRole('button', { name: 'Change discount' }));
  const form = within(screen.getByRole('button', { name: 'Apply discount' }).closest('form')!);
  field('Discount', 'named', form);
  await form.findByRole('option', { name: /Both plans/ });
  expect(form.getByRole('option', { name: /All plans/ })).toBeDefined();
  if (scheduled) expect(form.queryByRole('option', { name: /Current plan only/ })).toBeNull();
  else expect(form.getByRole('option', { name: /Current plan only/ })).toBeDefined();
});
it('shows cycles left and confirms removal without returning a use', async () => {
  const api = panel(); expect(await screen.findByText('Billing cycles left: 1,200')).toBeDefined();
  fireEvent.click(screen.getByRole('button', { name: 'Remove discount' }));
  expect(screen.getByText(/use is not returned/)).toBeDefined();
  fireEvent.submit(screen.getByRole('button', { name: 'Remove discount' }).closest('form')!);
  await waitFor(() => expect(api.billing.call).toHaveBeenCalledWith('removeMembershipDiscount', { revision: 7 }, { membershipId: row.id }));
});

it('groups discount cycles and use counts, preserving the unlimited label', async () => {
  const api = clients();
  vi.mocked(api.discounts.list).mockResolvedValue([{ ...discount, cycles: 1200, uses: 2400, maxUses: 3600 },
    { ...discount, id: id(99), name: 'Unlimited use', uses: 4800, maxUses: null }]);
  start(<DiscountCatalog gymId={id(1)} client={api.discounts} billing={api.billing}/>);
  expect(await screen.findByText('Uses: 2,400 / 3,600')).toBeDefined();
  expect(screen.getByText(/1,200/)).toBeDefined();
  expect(screen.getByText(/Uses: 4,800/).textContent).toContain('unlimited');
});
it('wraps an unbroken discount name through the plans page rule', async () => {
  const api = clients(), name = 'D'.repeat(60); vi.mocked(api.discounts.list).mockResolvedValue([{ ...discount, name }]);
  start(<div className={userNames}><DiscountCatalog gymId={id(1)} client={api.discounts} billing={api.billing}/></div>);
  expect(breaksAnywhere(await screen.findByRole('heading', { name }))).toBe(true);
  // The card's edit button shows only "Edit"; the name is in its accessible name.
  expect(screen.getByRole('button', { name: 'Edit ' + name }).textContent).toBe('Edit');
  expect(screen.getByRole('region', { name: 'Discounts' }).className).not.toContain('wrap-anywhere');
});
it('gives class packs and discounts sections of their own, under the plans page wrap rule', async () => {
  start(<CatalogPage/>);
  const sections = within(await screen.findByRole('navigation', { name: 'Catalog sections' }));
  expect(sections.getAllByRole('button').map(button => button.textContent)).toEqual(['Plans', 'Class packs', 'Discounts', 'Tax rates', 'Charge types']);
  expect(screen.queryByRole('region', { name: 'Class packs' })).toBeNull();
  expect(screen.queryByRole('region', { name: 'Discounts' })).toBeNull();
  for (const name of ['Class packs', 'Discounts']) {
    const tab = sections.getByRole('button', { name });
    fireEvent.click(tab);
    expect(tab.getAttribute('aria-pressed')).toBe('true');
    expect(breaksAnywhere(await screen.findByRole('heading', { name }))).toBe(true);
  }
  // One section at a time: the plans are the catalog's own again, and the last section has gone.
  const plans = sections.getByRole('button', { name: 'Plans' });
  fireEvent.click(plans);
  expect(plans.getAttribute('aria-pressed')).toBe('true');
  expect(screen.queryByRole('region', { name: 'Discounts' })).toBeNull();
});
it.each(['discount_used_up', 'discount_ended', 'discount_plan'])('shows a clear %s refusal in the assignment flow', async reason => {
  const api = panel(); vi.mocked(api.billing.call).mockRejectedValue(new ApiError(409, 'conflict', [reason]));
  const form = within((await screen.findByRole('button', { name: 'Assign a plan' })).closest('form')!);
  fireEvent.change(form.getByLabelText('Discount'), { target: { value: 'code' } });
  fireEvent.change(form.getByLabelText('Discount code'), { target: { value: 'FAMILY' } });
  fireEvent.submit(form.getByRole('button', { name: 'Assign a plan' }).closest('form')!);
  await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/no uses left|has ended|does not apply/));
  expect(screen.getByRole('alert').dataset.variant).toBe('error');
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('alert')));
});
it.each(['coach', 'front_desk'] as const)('hides discount details and controls from %s', async role => {
  const api = panel(role); await screen.findByText('Dec 1, 2026');
  expect(screen.queryByText('Discount: Family offer')).toBeNull(); expect(screen.queryByRole('button', { name: 'Change discount' })).toBeNull();
  expect(screen.queryByLabelText('Discount')).toBeNull(); expect(api.discounts.list).not.toHaveBeenCalled();
  cleanup(); start(<CatalogPage/>, role); expect(await screen.findByRole('alert')).toBeDefined();
  expect(screen.queryByRole('heading', { name: 'Discounts' })).toBeNull();
});
