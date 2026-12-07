// SPDX-License-Identifier: AGPL-3.0-only
import { formatCount } from '../../../lib/count.js';
import { useRef, useState } from 'react';
import type { ApplyPlanPriceChangeRequest, Plan, PlanPriceChangeMembership, PlanPriceChangePreview, PlanPriceChangeResult } from '@plaingym/shared/contracts';
import { addDays, isCalendarDate } from '@plaingym/shared/time';
import { Alert } from '../../../components/ui/alert.js';
import { Button } from '../../../components/ui/button.js';
import { Input } from '../../../components/ui/input.js';
import { Label } from '../../../components/ui/label.js';
import { StackedItem, StackedList, TableContainer } from '../../../components/ui/table.js';
import { minorUnitStep } from '@plaingym/shared/money';
import { ApiError } from '../../../lib/api.js';
import { applyPriceChange, previewPriceChange, type BillingClient } from './api.js';
import { money, say, selectClass, text } from './format.js';

/** The preview and apply refusals this screen words itself, by the `details.reason` the server sends; its message is never read. */
const refusalKeys = [['plan_not_found', 'pcPlanNotFound'], ['membership_not_found', 'pcMembershipNotFound'],
  ['price_change_invalid', 'pcRequestInvalid'], ['price_change_date_passed', 'pcDatePassed'], ['price_off_step', 'pcAmountStep']] as const;
/** The words for a price change refusal, or nothing for any other failure. */
export function priceRefusalText(failure: unknown, currency: string) {
  const key = failure instanceof ApiError ? refusalKeys.find(([reason]) => failure.reason.includes(reason))?.[1] : undefined;
  // Only the step refusal has placeholders; a plan's currency is its gym's.
  return key && say(key, { currency, step: minorUnitStep(currency) });
}

type Choice = 'new' | 'all' | 'chosen';
export type PriceChangeState = { plan: Plan; input: Record<string, unknown> } & (
  { kind: 'terms'; initial?: never } | { kind: 'price'; initial: PlanPriceChangePreview });
type Props = PriceChangeState & { client: BillingClient; onResult: (result: PlanPriceChangeResult) => void;
  cancel: () => void; reload: () => Promise<void>; done: () => Promise<void> };

export const planTermsChanged = (plan: Plan, input: Record<string, unknown>) =>
  (input.currency !== undefined && input.currency !== plan.currency) || (input.interval !== undefined && input.interval !== plan.interval);

/** Compare only intended edits; the price is applied separately and the revision is an optimistic lock. */
function otherEditsMatch(plan: Plan, input: Record<string, unknown>) {
  return Object.entries(input).every(([field, value]) => field === 'revision' || field === 'amountCents'
    || (field === 'taxRateIds' && Array.isArray(value)
      ? JSON.stringify([...value].sort()) === JSON.stringify([...plan.taxRateIds].sort())
      : value === plan[field as keyof Plan]));
}

async function savePlan(client: BillingClient, plan: Plan, input: Record<string, unknown>) {
  const matches = (fresh: Plan) => fresh.amountCents === input.amountCents && otherEditsMatch(fresh, input);
  if (matches(plan)) return plan;
  try { return (await client.call('updatePlan', input, { planId: plan.id })).data; }
  catch (failure) {
    // Recover a committed save only when every intended value, including the price, agrees.
    let fresh: Plan;
    try { fresh = (await client.call('getPlan', undefined, { planId: plan.id })).data; } catch { throw failure; }
    if (!matches(fresh)) throw failure;
    return fresh;
  }
}

/** A selection is independent of the visible filters; households are counted once, even with several memberships. */
export function priceChangeCounts(rows: readonly PlanPriceChangeMembership[]) {
  const homes = new Map(rows.map(row => [row.householdId, row.householdReach]));
  const count = (reach: PlanPriceChangeMembership['householdReach']) => [...homes.values()].filter(value => value === reach).length;
  return { reachable: count('ok'), noAddress: count('no_address'), erased: count('payer_erased'), suppressed: count('suppressed') };
}

export function PriceChange(props: Props) {
  const { plan, input, client, cancel, reload, done, onResult } = props;
  const newOnly = props.kind === 'terms';
  // A terms edit offers only a plan save, so it needs no membership preview or effective date.
  const [opening] = useState<PlanPriceChangePreview>(() => props.kind === 'price' ? props.initial : {
    plan, amountCents: Number(input.amountCents), effectiveOn: '', today: '', memberships: [],
    total: 0, households: 0, householdsWithoutAddress: 0, householdsPayerErased: 0, householdsSuppressed: 0,
    change: 'none', canEmail: false, switchesToPlan: 0 });
  const [preview, setPreview] = useState(opening), [date, setDate] = useState(opening.effectiveOn);
  const [choice, setChoice] = useState<Choice>('new'), [include, setInclude] = useState(false);
  const [ticks, setTicks] = useState(() => new Set(opening.memberships.filter(row => row.tickedByDefault).map(row => row.id)));
  const [notify, setNotify] = useState(true), [confirmed, setConfirmed] = useState(false), [review, setReview] = useState(false);
  const [search, setSearch] = useState(''), [status, setStatus] = useState(''), [commitment, setCommitment] = useState(false), [custom, setCustom] = useState(false);
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [conflict, setConflict] = useState(false);
  const [result, setResult] = useState<PlanPriceChangeResult>();
  // Persist both the updated revision and the entire immutable command across an ambiguous apply failure.
  const command = useRef<ApplyPlanPriceChangeRequest | undefined>(undefined);
  const requestKey = useRef<string | undefined>(undefined);
  const touched = useRef(new Set<string>());
  const [attempted, setAttempted] = useState(false);
  const selected = preview.memberships.filter(row => !row.skipReason && (choice === 'all' ? include || row.includedByAll : ticks.has(row.id)));
  const counts = priceChangeCounts(selected), sendNotice = notify && preview.canEmail;
  const warning = choice !== 'new' && preview.change === 'increase' && (date < addDays(preview.today, 30) || !sendNotice);
  const dateReady = isCalendarDate(date) && date >= preview.today && date === preview.effectiveOn;
  const tooMany = preview.total > preview.memberships.length;
  const visible = preview.memberships.filter(row => row.memberName.toLocaleLowerCase().includes(search.toLocaleLowerCase())
    && (!status || row.status === status) && (!commitment || row.inCommitment) && (!custom || row.customPrice));
  const locked = busy || attempted;
  const selection = (row: PlanPriceChangeMembership) => <Label className="flex min-h-11 items-center gap-3">
    <input type="checkbox" className="size-5 shrink-0" aria-label={say('pcSelect', { name: row.memberName })}
      checked={!row.skipReason && (choice === 'all' ? include || row.includedByAll : ticks.has(row.id))}
      disabled={locked || choice !== 'chosen' || Boolean(row.skipReason)} onChange={event => {
        const checked = event.target.checked;
        touched.current.add(row.id);
        setTicks(current => { const next = new Set(current); if (checked) next.add(row.id); else next.delete(row.id); return next; });
      }}/><span>{row.memberName}</span>
  </Label>;
  const details = (row: PlanPriceChangeMembership) => <>
    <p>{money(row.amountCents, row.currency)} / {text(row.interval)}</p>
    <p>{text('pcCommitmentEnd')}: {row.commitmentEndsOn ?? text('pcNone')}</p>
    <p>{text('pcCustom')}: {text(row.customPrice ? 'pcYes' : 'pcNo')}</p>
    <p>{text('pcStatus_' + row.status)}</p>
    {row.skipReason && <p className="font-medium">{text('pcSkip_' + row.skipReason)}</p>}
  </>;
  async function refreshDate() {
    setBusy(true); setError('');
    try {
      const fresh = await previewPriceChange(client, plan.id, opening.amountCents, date);
      if (fresh.plan.revision !== plan.revision) { setConflict(true); setError(text('pcConflict')); return; }
      setPreview(fresh); setConfirmed(false);
      // Keep explicit choices; newly eligible rows use their default tick.
      setTicks(current => new Set(fresh.memberships.filter(row => !row.skipReason && (touched.current.has(row.id)
        ? current.has(row.id) : row.tickedByDefault)).map(row => row.id)));
    } catch (failure) { setError(priceRefusalText(failure, plan.currency) ?? text('error')); } finally { setBusy(false); }
  }
  async function apply() {
    if (busy || conflict || (choice !== 'new' && (!dateReady || !selected.length || (warning && !confirmed)))) return;
    setBusy(true); setError('');
    try {
      if (choice === 'new') {
        await savePlan(client, plan, input);
        await done(); return;
      }
      setAttempted(true);
      requestKey.current ??= crypto.randomUUID();
      if (!command.current) {
        // Save other edits first, keeping the current price until the apply endpoint changes it.
        const updated = await savePlan(client, plan, { ...input, amountCents: plan.amountCents });
        command.current = { requestKey: requestKey.current, planRevision: updated.revision, amountCents: opening.amountCents,
          effectiveOn: date, notify: sendNotice, memberships: selected.map(row => ({ id: row.id, revision: row.revision })) };
      }
      const applied = await applyPriceChange(client, plan.id, command.current);
      setResult(applied); onResult(applied);
    } catch (failure) {
      // Cancel is gone once the attempt started, so every error also offers the reload (a lasting failure must not trap staff).
      if (failure instanceof ApiError && failure.status === 409) {
        setConflict(true); setError(text(failure.reason.includes('request_reused') ? 'pcReused' : 'pcConflict'));
      } else setError(priceRefusalText(failure, plan.currency) ?? text('error'));
    } finally { setBusy(false); }
  }
  async function reloadPlan() {
    setBusy(true); setError('');
    try { await reload(); } catch { setError(text('error')); } finally { setBusy(false); }
  }
  const name = (id: string) => preview.memberships.find(row => row.id === id)?.memberName ?? id;
  return <div className="min-w-0 space-y-4">
      <p>{say('pcPrice', { name: plan.name, amount: money(Number(input.amountCents ?? opening.amountCents), String(input.currency ?? plan.currency)) })}</p>
      {newOnly && !result && <p role="note">{text('pcTermsNewOnly')}</p>}
      {error && <Alert variant="error" focusOnReveal role="alert" className="space-y-3"><p>{error}</p>{(conflict || attempted) && <Button disabled={busy} onClick={() => void reloadPlan()}>{text('pcReload')}</Button>}</Alert>}
      {result ? <>
        <p role="status">{say('pcScheduled', { count: formatCount(result.scheduled.length), date: result.effectiveOn })}</p>
        <p>{text('pcCycles')}</p>
        <p>{say('pcNoticesQueued', { count: formatCount(result.householdsNotified) })}</p>
        <p>{say('pcNoAddress', { count: formatCount(result.householdsWithoutAddress) })}</p>
        <p>{say('pcSuppressed', { count: formatCount(result.householdsSuppressed) })}</p>
        <p>{say('pcErased', { count: formatCount(result.householdsPayerErased) })}</p>
        {!command.current?.notify && <p>{text('pcNoNotices')}</p>}
        <h3 className="font-semibold">{text('pcMoved')}</h3>
        <ul className="list-disc pl-5">{result.scheduled.map(id => <li key={id}>{name(id)}</li>)}</ul>
        <h3 className="font-semibold">{text('pcSkipped')}</h3>
        {!result.skipped.length && <p>{text('pcNone')}</p>}
        <ul className="list-disc pl-5">{result.skipped.map(row => <li key={row.id}>{name(row.id)}: {text('pcSkip_' + row.reason)}</li>)}</ul>
        <Button disabled={busy} onClick={() => { setBusy(true); void done().catch(() => { setError(text('error')); setBusy(false); }); }}>{text('pcDone')}</Button>
      </> : <>
        {!review && <>
          <fieldset disabled={locked || conflict} className="space-y-2"><legend className="font-semibold">{text('pcWho')}</legend>
            {(['new', 'all', 'chosen'] as const).filter(value => !newOnly || value === 'new').map(value => <Label key={value} className="flex min-h-11 items-center gap-3">
              <input type="radio" name="price-choice" className="size-5 shrink-0" value={value} checked={choice === value} onChange={() => { setChoice(value); setConfirmed(false); }}/>{text('pcChoice_' + value)}
            </Label>)}
          </fieldset>
          {choice !== 'new' && <>
            {tooMany && <Alert variant="error" focusOnReveal role="alert">{text('pcLimit')}</Alert>}
            <fieldset disabled={locked || conflict} className="space-y-3">
              <Label className="block">{text('pcDate')}<Input type="date" min={preview.today} value={date} onChange={event => { setDate(event.target.value); setConfirmed(false); }}/></Label>
              {date !== preview.effectiveOn && <Button variant="outline" disabled={!isCalendarDate(date) || date < preview.today} onClick={() => void refreshDate()}>{text('pcRefresh')}</Button>}
              <Label className="flex min-h-11 items-center gap-3"><input type="checkbox" className="size-5 shrink-0" checked={sendNotice} disabled={!preview.canEmail}
                onChange={event => { setNotify(event.target.checked); setConfirmed(false); }}/>{text('pcNotify')}</Label>
              {!preview.canEmail && <p role="note">{text('pcEmailOff')}</p>}
              {choice === 'all' && <>
                <p>{say('pcFrozen', { count: formatCount(selected.filter(row => row.status === 'frozen').length) })}</p>
                <p>{say('pcExceptions', { commitments: formatCount(preview.memberships.filter(row => !row.skipReason && row.inCommitment).length),
                  custom: formatCount(preview.memberships.filter(row => !row.skipReason && row.customPrice).length) })}</p>
                <Label className="flex min-h-11 items-center gap-3"><input type="checkbox" className="size-5 shrink-0" checked={include} onChange={event => setInclude(event.target.checked)}/>{text('pcInclude')}</Label>
              </>}
            </fieldset>
            <fieldset className="grid min-w-0 gap-3 sm:grid-cols-2"><legend className="font-semibold">{text('pcFilters')}</legend>
              <Label className="block">{text('pcSearch')}<Input value={search} onChange={event => setSearch(event.target.value)}/></Label>
              <Label className="block">{text('pcStatus')}<select className={selectClass} value={status} onChange={event => setStatus(event.target.value)}><option value="">{text('pcAnyStatus')}</option>
                {[...new Set(preview.memberships.map(row => row.status))].map(value => <option key={value} value={value}>{text('pcStatus_' + value)}</option>)}
              </select></Label>
              <Label className="flex min-h-11 items-center gap-3"><input type="checkbox" className="size-5" checked={commitment} onChange={event => setCommitment(event.target.checked)}/>{text('pcCommitment')}</Label>
              <Label className="flex min-h-11 items-center gap-3"><input type="checkbox" className="size-5" checked={custom} onChange={event => setCustom(event.target.checked)}/>{text('pcCustom')}</Label>
            </fieldset>
            <p>{say('pcSelection', { count: formatCount(selected.length), visible: formatCount(visible.length) })}</p>
            <StackedList className="md:hidden">{visible.map(row => <StackedItem key={row.id}>{selection(row)}{details(row)}</StackedItem>)}</StackedList>
            <TableContainer label={text('pcMembers')} className="hidden md:block"><table className="w-full text-left text-sm"><thead><tr>
              {['pcMember', 'pcCurrent', 'pcCommitmentEnd', 'pcCustom', 'pcStatus'].map(key => <th key={key} className="p-3">{text(key)}</th>)}
            </tr></thead><tbody>{visible.map(row => <tr key={row.id} className="border-t"><td className="min-w-48 p-3">{selection(row)}{row.skipReason && <p>{text('pcSkip_' + row.skipReason)}</p>}</td>
              <td className="p-3 whitespace-nowrap">{money(row.amountCents, row.currency)} / {text(row.interval)}</td><td className="p-3">{row.commitmentEndsOn ?? text('pcNone')}</td>
              <td className="p-3">{text(row.customPrice ? 'pcYes' : 'pcNo')}</td><td className="p-3">{text('pcStatus_' + row.status)}</td></tr>)}</tbody></table></TableContainer>
            {!visible.length && <p>{text('pcNoMatches')}</p>}
          </>}
        </>}
        {review && <section aria-label={text('pcSummary')} className="space-y-3">
          <h3 className="text-lg font-semibold">{text('pcSummary')}</h3>
          {choice === 'new' ? <p>{text('pcNewSummary')}</p> : <>
            <p>{say('pcScheduled', { count: formatCount(selected.length), date })}</p><p>{text('pcCycles')}</p>
            <p>{say('pcNoticeCount', { count: formatCount(sendNotice ? counts.reachable : 0) })}</p>
            <p>{say('pcNoAddress', { count: formatCount(counts.noAddress) })}</p><p>{say('pcSuppressed', { count: formatCount(counts.suppressed) })}</p><p>{say('pcErased', { count: formatCount(counts.erased) })}</p>
            {!sendNotice && <p>{text('pcNoNotices')}</p>}
            {choice === 'all' && <>
              <p>{say('pcFrozen', { count: formatCount(selected.filter(row => row.status === 'frozen').length) })}</p>
              <p>{say('pcStaying', { commitments: formatCount(preview.memberships.filter(row => !row.skipReason && row.inCommitment && !include).length),
                custom: formatCount(preview.memberships.filter(row => !row.skipReason && row.customPrice && !include).length) })}</p>
            </>}
            {preview.switchesToPlan > 0 && <p>{say('pcIncoming', { count: formatCount(preview.switchesToPlan) })}</p>}
            {warning && <Alert role="note"><p>{text('pcWarning')}</p><Label className="flex min-h-11 items-center gap-3"><input type="checkbox" className="size-5 shrink-0" checked={confirmed}
              disabled={locked} onChange={event => setConfirmed(event.target.checked)}/>{text('pcConfirmWarning')}</Label></Alert>}
          </>}
        </section>}
        <div className="flex flex-col gap-2 sm:flex-row">
          {review ? <>
            <Button disabled={busy || conflict || (warning && !confirmed)} onClick={() => void apply()}>{text(busy ? 'saving' : attempted ? 'pcRetry' : 'pcApply')}</Button>
            {!attempted && <Button variant="outline" disabled={busy} onClick={() => setReview(false)}>{text('pcBack')}</Button>}
          </> : <Button disabled={busy || conflict || (choice !== 'new' && (!dateReady || !selected.length || (choice === 'all' && tooMany)))} onClick={() => setReview(true)}>{text('pcReview')}</Button>}
          {!attempted && <Button variant="outline" disabled={busy} onClick={cancel}>{text('cancel')}</Button>}
        </div>
      </>}
    </div>;
}
