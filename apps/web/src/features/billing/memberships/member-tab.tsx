// SPDX-License-Identifier: AGPL-3.0-only
import { useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { canStaff } from '@plaingym/shared';
import { addDays, localDate } from '@plaingym/shared/time';
import { calendarDateLabel } from '../../../lib/instant.js';
import type { Membership, MembershipSwitchResult, MembershipDiscountSelection, Plan } from '@plaingym/shared/contracts';
import { useBootstrap } from '../../../app/context.js';
import type { ExtensionViewProps } from '../../../lib/registries.js';
import { t } from '../../../lib/i18n.js';
import { ApiError } from '../../../lib/api.js';
import { Alert } from '../../../components/ui/alert.js';
import { Button } from '../../../components/ui/button.js';
import { Input } from '../../../components/ui/input.js';
import { Label } from '../../../components/ui/label.js';
import { billingClient, type BillingClient } from '../catalog/api.js';
import { minorUnitsToInput, money, parseMinorUnits, saveError, selectClass } from '../catalog/format.js';
import { householdBillingDate } from './calendar.js';
import { ChangePlanDialog } from './change-plan.js';
import type { DiscountClient } from '../discounts/api.js';
import { DiscountSelection } from '../discounts/selection.js';
import { failure as discountFailure } from '../discounts/messages.js';
import { MembershipDiscount } from './discount.js';
import { FreezeHistory } from './freeze-history.js';

const text = (key: string, values?: Record<string, string | number>) => t('billing/memberships:' + key, values);
const refusalText: Record<string, string> = {
  household_billing_date: 'refusal_household_billing_date',
  household_join_date: 'refusal_household_join_date',
  billing_before_start: 'refusal_billing_before_start',
  membership_status: 'refusal_membership_status',
  membership_cancelled: 'refusal_membership_cancelled',
  resume_skips_cycle: 'refusal_resume_skips_cycle',
  resume_not_future: 'refusal_resume_not_future',
  membership_erased: 'reason_erased',
  plan_inactive: 'reason_plan_inactive',
};
const staleMembershipRefusals = new Set(['membership_status', 'membership_cancelled']);
const staleCancellationRefusals = new Set(['membership_changed', ...staleMembershipRefusals]);
const staleRefusals = new Set(['household_billing_date', 'household_join_date', ...staleMembershipRefusals]);
type Action = 'activateMembership' | 'freezeMembership' | 'resumeMembership' | 'cancelMembership' | 'updateMembership' | 'cancelMembershipSwitch';
type PlanRefresh = { before: Plan[]; after: Plan[] };
/** The gym's today and time zone, once the shell has loaded them. */
type GymDay = { today: string; timezone: string };
/** Whole calendar days from one date to another, negative when `to` is earlier: plain dates, no instants or offsets. */
function calendarDays(from: string, to: string) {
  const day = (date: string) => Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8))) / 86_400_000;
  return day(to) - day(from);
}
/**
 * The earliest next billing date a frozen annual membership resumes to today, as the server works it out: its date
 * moved later by the days frozen (to the scheduled resume date when the resume runs late), and never before that day.
 * A freeze made before freezes kept the annual date resumes on the server from an earlier date its audit holds.
 */
function annualResumeEarliest(row: Membership, { today, timezone }: GymDay) {
  const owedFrom = row.resumesOn !== null && row.resumesOn < today ? row.resumesOn : today;
  const frozenOn = row.frozenAt === null ? owedFrom : localDate(new Date(row.frozenAt), timezone);
  const shifted = addDays(row.nextDueOn, Math.max(0, calendarDays(frozenOn, owedFrom)));
  return shifted < owedFrom ? owedFrom : shifted;
}
export function MembershipPanel({ gymId, memberId, manage, client = billingClient, discounts, now }: {
  gymId: string; memberId: string; manage: boolean; client?: BillingClient; discounts?: DiscountClient | undefined; now?: Date;
}) {
  const bootstrap = useBootstrap();
  const gymDay: GymDay | null = bootstrap.data
    ? { today: localDate(now ?? new Date(), bootstrap.data.gym.timezone), timezone: bootstrap.data.gym.timezone } : null;
  const cache = useQueryClient(), key = ['billing', gymId, 'memberships'];
  const plansKey = ['billing', gymId, 'plans'];
  const [busy, setBusy] = useState(false), [reloading, setReloading] = useState(false), [message, setMessage] = useState(''), [reminder, setReminder] = useState(false);
  const rows = useQuery({ queryKey: [...key, memberId], queryFn: () => client.memberships({ memberId }) });
  const plans = useQuery({ queryKey: plansKey, queryFn: () => client.plans(),
    enabled: !!bootstrap.data?.session && canStaff(bootstrap.data.session.roles, 'billing.read') });
  const setup = useQuery({ queryKey: [...key, memberId, 'assignment'], enabled: manage, queryFn: async () => {
    const member = await client.member(memberId);
    const [household, billing] = await Promise.all([client.memberships({ householdId: member.householdId }), client.householdBilling(member.householdId)]);
    return { member, household, billingDay: billing.billingDay };
  } });
  async function reload() {
    await Promise.all([cache.invalidateQueries({ queryKey: key }), cache.invalidateQueries({ queryKey: ['members', gymId] })]);
  }
  /** Reloads this member's rows (and, with `setup`, the assignment form's household dates) while the rest reloads in the background. */
  async function reloadRows(setup = false) {
    const own = (queryKey: readonly unknown[]) => queryKey[key.length] === memberId
      && (queryKey.length === key.length + 1 || (setup && queryKey.length === key.length + 2 && queryKey[key.length + 1] === 'assignment'));
    void cache.invalidateQueries({ queryKey: ['members', gymId] });
    void cache.invalidateQueries({ queryKey: key, predicate: query => !own(query.queryKey) });
    await cache.invalidateQueries({ queryKey: key, predicate: query => own(query.queryKey) });
  }
  async function mutate(operation: Action | 'assignMembership', input: unknown, membershipId?: string, refused?: (reason: string, refresh?: PlanRefresh) => void) {
    setBusy(true); setMessage(''); setReminder(false);
    try {
      await client.call(operation, input, membershipId ? { membershipId } : {});
      await reload();
      setMessage(text('saved')); return true;
    } catch (error) {
      if (error instanceof ApiError) {
        if (error.reason.includes('switch_scheduled')) {
          setMessage(text('reason_switch_scheduled'));
          return false;
        }
        if (error.reason.some(reason => reason.startsWith('discount_'))) {
          setMessage(discountFailure(error));
          return false;
        }
        const code = error.status === 409 && error.reason.find(reason => Object.hasOwn(refusalText, reason));
        if (code) {
          // An annual resume may bill no earlier than its old date plus the days frozen, and never before the resume date.
          const resumed = code === 'resume_skips_cycle' ? rows.data?.find(row => row.id === membershipId) : undefined;
          setMessage(resumed?.interval === 'annual' && gymDay
            ? text('refusal_resume_before_frozen_days', { date: calendarDateLabel(annualResumeEarliest(resumed, gymDay)) })
            : text(refusalText[code]!));
          setReloading(true);
          let refresh: PlanRefresh | undefined;
          if (code === 'plan_inactive') {
            const before = cache.getQueryData<Plan[]>(plansKey);
            await cache.invalidateQueries({ queryKey: plansKey });
            const after = cache.getQueryData<Plan[]>(plansKey);
            if (before && after) refresh = { before, after };
          }
          refused?.(code, refresh);
          if (staleRefusals.has(code)) await reloadRows(code === 'household_billing_date' || code === 'household_join_date');
          return false;
        }
        if (error.status === 409 && error.reason.includes('membership_changed')) {
          setMessage(saveError(error));
          setReloading(true);
          refused?.('membership_changed');
          await reloadRows();
          return false;
        }
      }
      setMessage(saveError(error));
      return false;
    }
    finally { setBusy(false); setReloading(false); }
  }
  return <section className="min-w-0 space-y-4" aria-label={text('title')}>
    <h2 className="text-lg font-semibold">{text('title')}</h2>
    {message && <Alert variant={message === text('saved') || reminder ? 'info' : 'error'} focusOnReveal>{message}{reminder && <span className="mt-1 block">{text('agreementReminder')}</span>}</Alert>}
    {rows.isPending && <p role="status">{text('loading')}</p>}
    {rows.isError && <Alert variant="error" role="alert">{text('error')} <Button variant="outline" onClick={() => void rows.refetch()}>{text('retry')}</Button></Alert>}
    {rows.data?.length === 0 && <p className="rounded-lg border p-4 text-muted-foreground">{text('empty')}</p>}
    {plans.isError && <Alert variant="error" role="alert">{text('error')} <Button variant="outline" onClick={() => void plans.refetch()}>{text('retry')}</Button></Alert>}
    <ul className="space-y-3">{rows.data?.map(row => <MembershipCard key={row.id} row={row} plans={plans.data ?? []} plansReady={plans.isSuccess} manage={manage} busy={busy} mutate={mutate} gymDay={gymDay}
      gymId={gymId} discounts={discounts} client={client} reload={reload} changed={result => { setReminder(true); setMessage(text(result.invoiceId ? 'planChangedInvoice' : 'planChanged')); void reload(); }}/>)}</ul>
    {manage && <>
      {(setup.isPending || plans.isPending || bootstrap.isPending) && <p role="status">{text('loading')}</p>}
      {bootstrap.isError && !bootstrap.data && <Alert variant="error" role="alert">{text('error')} <Button variant="outline" onClick={() => void bootstrap.refetch()}>{text('retry')}</Button></Alert>}
      {setup.isError && !setup.data && <Alert variant="error" role="alert">{text('error')} <Button variant="outline" onClick={() => void setup.refetch()}>{text('retry')}</Button></Alert>}
      {setup.data && plans.data && bootstrap.data && <AssignmentForm key={memberId} catalog={plans.data}
        gymId={gymId} discounts={discounts} householdId={setup.data.member.householdId} memberId={memberId} busy={busy} reloading={reloading} assign={(data, refused) => mutate('assignMembership', data, undefined, refused)}
        today={localDate(now ?? new Date(), bootstrap.data.gym.timezone)}
        billingDate={startsOn => householdBillingDate(startsOn, setup.data.household, setup.data.billingDay)}/>
      }
    </>}
  </section>;
}
function AssignmentForm({ catalog, memberId, householdId, today, billingDate, busy, reloading, assign, gymId, discounts }: {
  catalog: Plan[]; memberId: string; householdId: string; today: string; billingDate: (startsOn: string) => string; busy: boolean; reloading: boolean;
  assign: (data: unknown, refused: (reason: string, refresh?: PlanRefresh) => void) => Promise<boolean>;
  gymId: string; discounts?: DiscountClient | undefined;
}) {
  const plans = catalog.filter(item => item.active);
  const [chosen, setChosen] = useState(''), [formKey, setFormKey] = useState(0);
  // `notice` asks staff to review the plan a refresh put in place of the one shown, and keeps the plan list that
  // refresh produced. `explained` is the plan an inactive-plan refusal named, with the list its own refresh produced:
  // a removal in exactly that list needs no second message, while any later refresh still gets the notice.
  const [notice, setNotice] = useState<{ from: string; to: string; list: Plan[] }>();
  const [explained, setExplained] = useState<{ planId: string; list: Plan[] }>();
  const [picked, setPicked] = useState<{ planId: string; value: MembershipDiscountSelection }>();
  // The billing date follows the start date until staff edit it.
  const [startsOn, setStartsOn] = useState(today), [nextDueOn, setNextDueOn] = useState<string | null>(null);
  const selectedPlan = plans.find(item => item.id === chosen);
  const plan = selectedPlan ?? plans[0], planId = plan?.id ?? '';
  // Keep the plan shown, so a refresh that reorders the plans doesn't change it. A refresh that removes it
  // shows the first active plan instead (or the empty state), and the removed plan stays discarded even if it
  // becomes active again.
  if (chosen !== planId) {
    if (chosen && !selectedPlan) setNotice(plan && { from: chosen, to: planId, list: catalog });
    setChosen(planId);
  }
  const showNotice = !!plan && notice?.to === planId && !(explained?.planId === notice.from && explained.list === notice.list);
  if (picked && !plans.some(item => item.id === picked.planId)) setPicked(undefined);
  const discount = picked?.planId === planId ? picked.value : undefined;
  const setDiscount = (value: MembershipDiscountSelection | undefined) => setPicked(value && { planId, value });
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!plan) return;
    const form = new FormData(event.currentTarget);
    // The server takes only the household's billing date, so after a date refusal the field follows the reloaded date again.
    const refused = (reason: string, refresh?: PlanRefresh) => {
      if (reason === 'household_billing_date' || reason === 'household_join_date') setNextDueOn(null);
      if (refresh) {
        const isSubmittedPlanActive = (item: Plan) => item.id === planId && item.active;
        if (refresh.before.some(isSubmittedPlanActive) && !refresh.after.some(isSubmittedPlanActive)) {
          setExplained({ planId, list: refresh.after });
        }
      }
    };
    if (await assign({ memberId, householdId, planId, startsOn: form.get('startsOn'), nextDueOn: form.get('nextDueOn'), firstPeriod: form.get('firstPeriod'), ...(discount ? { discount } : {}) }, refused)) {
      setFormKey(value => value + 1); setStartsOn(today); setNextDueOn(null); setDiscount(undefined);
      // A refresh during the save can create a new notice even if the picker returns to the submitted plan.
      setNotice(current => current === notice ? undefined : current);
    }
  }
  return <form key={formKey} onSubmit={event => void submit(event)} className="min-w-0 space-y-4 rounded-lg border p-4">
    <h3 className="font-semibold">{text('assign')}</h3>
    {!plan ? <p>{text('noPlans')}</p> : <fieldset disabled={busy} className="grid min-w-0 gap-4 sm:grid-cols-2">
      <Label className="block min-w-0 sm:col-span-2">{text('plan')}<select className={selectClass} value={planId} onChange={event => { setChosen(event.target.value); setDiscount(undefined); setNotice(undefined); setExplained(undefined); }}>{plans.map(item => <option key={item.id} value={item.id}>{item.name} · {money(item.amountCents, item.currency)}</option>)}</select></Label>
      {showNotice && <Alert className="sm:col-span-2">{text('planReplaced', { plan: plan.name })}</Alert>}
      <p className="text-sm text-muted-foreground sm:col-span-2">{text('signupFee')}: {money(plan.signupFeeCents, plan.currency)} · {text('trialDays')}: {plan.trialDays}</p>
      <Label className="block min-w-0">{text('startsOn')}<Input name="startsOn" type="date" required value={startsOn}
        onChange={event => { setStartsOn(event.target.value); setNextDueOn(null); }}/></Label>
      <Label className="block min-w-0">{text('nextDueOn')}<Input name="nextDueOn" type="date" required
        value={nextDueOn ?? (startsOn ? billingDate(startsOn) : '')} onChange={event => setNextDueOn(event.target.value)}/></Label>
      <p className="text-sm text-muted-foreground sm:col-span-2">{text('alignmentHelp')}</p>
      <Label className="block min-w-0 sm:col-span-2">{text('firstPeriod')}<select className={selectClass} name="firstPeriod" defaultValue="prorate_now"><option value="prorate_now">{text('prorateNow')}</option><option value="next_billing_date">{text('nextBillingDate')}</option></select></Label>
      <p className="text-sm text-muted-foreground sm:col-span-2">{text('assignmentHelp')}</p>
      <DiscountSelection key={planId} gymId={gymId} planId={planId} currency={plan.currency} value={discount} onChange={setDiscount} client={discounts}/>
      <Button className="sm:col-span-2" type="submit">{text(reloading ? 'reloading' : busy ? 'saving' : 'assign')}</Button>
    </fieldset>}
  </form>;
}
function MembershipCard({ row, plans, plansReady, manage, busy, mutate, gymDay, client, reload, changed, gymId, discounts }: {
  row: Membership; plans: Plan[]; plansReady: boolean; manage: boolean; busy: boolean; gymDay: GymDay | null;
  mutate: (operation: Action, input: unknown, membershipId: string, refused?: (reason: string) => void) => Promise<boolean>;
  client: BillingClient; reload: () => Promise<void>; changed: (result: MembershipSwitchResult) => void;
  gymId: string; discounts?: DiscountClient | undefined;
}) {
  const [confirm, setConfirm] = useState(false), [action, setAction] = useState<'freeze' | 'resume' | 'edit' | null>(null);
  const [changing, setChanging] = useState(false), [confirmUndo, setConfirmUndo] = useState(false);
  const [formError, setFormError] = useState('');
  // The edit compares against, and sends the revision of, the membership as it was when the form opened,
  // so a change made elsewhere meanwhile is a conflict rather than silently undone.
  const [base, setBase] = useState(row);
  const plan = plans.find(item => item.id === row.planId);
  // A freeze skips no annual billing date; its resume moves the date by the days frozen.
  const annual = row.interval === 'annual';
  // The earliest date an annual resume takes; until the gym's day is known, an annual Resume waits for it.
  const resumeEarliest = annual && row.status === 'frozen' && gymDay ? annualResumeEarliest(row, gymDay) : null;
  const scheduled = row.scheduledPlanId && row.scheduledAmountCents !== null && row.scheduledInterval && row.scheduledOn
    ? { plan: plans.find(item => item.id === row.scheduledPlanId), price: money(row.scheduledAmountCents, row.currency), interval: text(row.scheduledInterval), on: calendarDateLabel(row.scheduledOn) } : null;
  const priceOnly = !!scheduled && row.scheduledPlanId === row.planId;
  const differentPlanPrice = !!plan && plan.currency === row.currency && plan.interval === row.interval && plan.amountCents !== row.amountCents;
  const closeStaleAction = (reason: string) => { if (staleCancellationRefusals.has(reason)) setAction(null); };
  const closeStaleCancel = (reason: string) => { if (staleCancellationRefusals.has(reason)) setConfirm(false); };
  const closeStaleUndo = (reason: string) => { if (staleCancellationRefusals.has(reason)) setConfirmUndo(false); };
  async function edit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); const form = new FormData(event.currentTarget);
    const entered = String(form.get('price') ?? '').trim();
    let amountCents: number | undefined;
    if (entered) {
      try { amountCents = parseMinorUnits(entered, base.currency); } catch { setFormError(text('invalidPrice')); return; }
    }
    // A blank or unchanged price is no change.
    if (amountCents === undefined || amountCents === base.amountCents) { setFormError(text('nothingToChange')); return; }
    setFormError('');
    if (await mutate('updateMembership', { revision: base.revision, price: { amountCents, currency: base.currency } }, row.id, closeStaleAction)) setAction(null);
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); const form = new FormData(event.currentTarget);
    const date = form.get('date');
    // A blank annual resume date moves the next billing date by the days frozen, so it sends none.
    const input = action === 'freeze' ? { resumesOn: date || null } : annual && !date ? {} : { nextDueOn: date };
    if (await mutate(action === 'freeze' ? 'freezeMembership' : 'resumeMembership', { revision: row.revision, ...input }, row.id, closeStaleAction)) setAction(null);
  }
  return <li className="min-w-0 space-y-3 rounded-lg border p-4">
    <div><h3 className="font-semibold">{plan?.name ?? text('membership')}</h3><p>{text(row.status)} · {money(row.amountCents, row.currency)} / {text(row.interval)}</p>
      {differentPlanPrice && <p className="text-sm text-muted-foreground">{text('planPriceNow', { price: money(plan.amountCents, plan.currency), interval: text(plan.interval) })}</p>}</div>
    {scheduled && <div className="min-w-0 space-y-2 rounded-md bg-muted p-3 text-sm">
      <p>{priceOnly ? text('scheduledPrice', { price: scheduled.price, interval: scheduled.interval, date: scheduled.on })
        : text('scheduledChange', { plan: scheduled.plan?.name ?? text('anotherPlan'), price: scheduled.price, interval: scheduled.interval, date: scheduled.on })}</p>
      {/* A price change a downgrade now left isn't cancelled (that would keep the new plan at the old price): Edit price replaces it. */}
      {manage && !priceOnly && !confirmUndo && <Button variant="outline" disabled={busy} onClick={() => setConfirmUndo(true)}>{text('cancelChange')}</Button>}
      {manage && !priceOnly && confirmUndo && <div className="space-y-2"><p>{text('confirmCancelChange')}</p><div className="flex flex-col gap-2 sm:flex-row">
        <Button disabled={busy} onClick={async () => { if (await mutate('cancelMembershipSwitch', { revision: row.revision }, row.id, closeStaleUndo)) setConfirmUndo(false); }}>{text('confirmCancelChangeButton')}</Button>
        <Button variant="outline" onClick={() => setConfirmUndo(false)}>{text('back')}</Button></div></div>}
    </div>}
    <dl className="grid min-w-0 grid-cols-1 gap-2 text-sm sm:grid-cols-2">
      <div><dt className="text-muted-foreground">{text('nextDueOn')}</dt><dd>{calendarDateLabel(row.nextDueOn)}</dd></div>
      {row.commitmentEndsOn && <div><dt className="text-muted-foreground">{text('commitmentEndsOn')}</dt><dd>{calendarDateLabel(row.commitmentEndsOn)}</dd></div>}
      {row.trialEndsOn && <div><dt className="text-muted-foreground">{text('trialEndsOn')}</dt><dd>{calendarDateLabel(row.trialEndsOn)}</dd></div>}
      {row.status === 'frozen' && <div><dt className="text-muted-foreground">{text('resumesOn')}</dt><dd>{row.resumesOn ? calendarDateLabel(row.resumesOn) : text('indefinite')}</dd></div>}
    </dl>
    <FreezeHistory gymId={gymId} membershipId={row.id} revision={row.revision} client={client}/>
    {manage && <MembershipDiscount row={row} gymId={gymId} client={client} discounts={discounts} reload={reload}/>}
    {manage && row.status !== 'cancelled' && <fieldset disabled={busy} className="min-w-0 space-y-3">
      <div className="flex flex-col flex-wrap gap-2 sm:flex-row">
        {row.status === 'pending' && <Button onClick={() => void mutate('activateMembership', { revision: row.revision }, row.id)}>{text('activate')}</Button>}
        {/* Offered once the plans are loaded, so the dialog never reads a missing list as "no other plan". */}
        {plansReady && <Button variant="outline" onClick={() => { setChanging(true); setConfirmUndo(false); }}>{text('changePlan')}</Button>}
        <Button variant="outline" onClick={() => { setAction('edit'); setConfirm(false); setFormError(''); setBase(row); }}>{text('editPrice')}</Button>
        {['active', 'trial'].includes(row.status) && <Button variant="outline" onClick={() => { setAction('freeze'); setConfirm(false); }}>{text('freeze')}</Button>}
        {row.status === 'frozen' && <Button variant="outline" disabled={annual && !resumeEarliest} onClick={() => { setAction('resume'); setConfirm(false); }}>{text('resume')}</Button>}
        <Button variant="outline" onClick={() => { setConfirm(true); setAction(null); }}>{text('cancel')}</Button>
      </div>
      {confirm && <div className="space-y-2"><p>{text('confirmCancel')}</p><div className="flex flex-col gap-2 sm:flex-row"><Button onClick={async () => { if (await mutate('cancelMembership', { revision: row.revision }, row.id, closeStaleCancel)) setConfirm(false); }}>{text('confirm')}</Button><Button variant="outline" onClick={() => setConfirm(false)}>{text('back')}</Button></div></div>}
      {action === 'edit' && <form noValidate onSubmit={event => void edit(event)} className="space-y-3">
        {formError && <Alert variant="error" focusOnReveal role="alert">{formError}</Alert>}
        {/* A text field, so an entry the browser can't parse as a number is refused rather than read as blank. */}
        <Label className="block min-w-0">{text('price')} ({base.currency})<Input name="price" inputMode="decimal" autoComplete="off" placeholder={minorUnitsToInput(base.amountCents, base.currency)}/></Label>
        <p className="text-sm text-muted-foreground">{text('priceHelp')}</p>
        {scheduled && <Alert role="status">{text(priceOnly ? 'priceReplacesScheduled' : 'priceBlockedBySwitch', { date: scheduled.on })}</Alert>}
        <div className="flex flex-col gap-2 sm:flex-row"><Button type="submit">{text('save')}</Button><Button variant="outline" onClick={() => setAction(null)}>{text('back')}</Button></div>
      </form>}
      {(action === 'freeze' || action === 'resume') && <form onSubmit={event => void submit(event)} className="space-y-3">
        <p className="text-sm text-muted-foreground">{text(action === 'freeze' ? annual ? 'freezeHelpAnnual' : 'freezeHelp' : annual ? 'resumeHelpAnnual' : 'resumeHelp',
          { date: calendarDateLabel(action === 'resume' && resumeEarliest ? resumeEarliest : row.nextDueOn) })}</p>
        <Label className="block min-w-0">{text(action === 'freeze' ? 'resumesOn' : 'nextDueOn')}<Input type="date" name="date" required={action === 'resume' && !annual}
          {...(action === 'resume' && !annual ? { min: row.nextDueOn, defaultValue: row.nextDueOn } : action === 'resume' && resumeEarliest ? { min: resumeEarliest } : {})}/></Label>
        <div className="flex flex-col gap-2 sm:flex-row"><Button type="submit">{text('save')}</Button><Button variant="outline" onClick={() => setAction(null)}>{text('back')}</Button></div>
      </form>}
    </fieldset>}
    {changing && <ChangePlanDialog row={row} plans={plans} client={client} gymId={gymId} close={() => setChanging(false)} reload={reload}
      changed={result => { setChanging(false); changed(result); }}/>}
  </li>;
}
export function MembershipTab({ memberId }: ExtensionViewProps) {
  const bootstrap = useBootstrap();
  if (bootstrap.isPending) return <p role="status">{text('loading')}</p>;
  if (!memberId || !bootstrap.data?.session || !canStaff(bootstrap.data.session.roles, 'billing.read')) return null;
  return <MembershipPanel key={bootstrap.data.gym.id + memberId} gymId={bootstrap.data.gym.id} memberId={memberId} manage={canStaff(bootstrap.data.session.roles, 'plans.manage')}/>;
}
