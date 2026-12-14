// SPDX-License-Identifier: AGPL-3.0-only
import { formatCount } from '../../lib/count.js';
import { calendarDateLabel, instantLabel } from '../../lib/instant.js';
import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { type GoLiveSwitches, type GymSettings } from '@plaingym/shared/contracts';
import { api } from '../../lib/api.js';
import { SaveTimeoutError, useGymSettings, type SaveResult } from './gym-settings.js';
import { displayLocale, t } from '../../lib/i18n.js';
import { Button } from '../../components/ui/button.js';
import { Alert } from '../../components/ui/alert.js';
import { LoadingState } from '../../components/ui/states.js';
import { Badge } from '../../components/ui/table.js';
import { Dialog } from '../../components/ui/dialog.js';
import { HelpTip } from '../../components/ui/help-tip.js';
import { CheckboxField } from '../../components/ui/select.js';
import { goLiveKey, parseChecklist, useGoLiveChecklist, type Checklist } from './go-live-query.js';
import { hasRestoreModeNote } from './restore-mode-note.js';

const label = (key: string, values?: Record<string, string>) => t('settings/go-live:' + key, values);
function restoreStripeNote(items: Checklist['items']): 'reconcileStripeConnected' | 'reconcileStripeUnchecked' | 'reconcileWithoutStripe' {
  const stripe = items.find(item => item.id === 'stripe_ready');
  if (stripe?.status === 'ready') return 'reconcileStripeConnected';
  if (stripe?.status === 'needs_attention' && stripe.message === label('check.stripe_ready.read_failed')) return 'reconcileStripeUnchecked';
  return 'reconcileWithoutStripe';
}
const statusTone = { ready: 'success', needs_attention: 'warning', not_applicable: 'muted' } as const;
const switchNames = ['billingEnabled', 'memberEmailsEnabled', 'memberSmsEnabled'] as const;
/**
 * The restore check answers only once it has read every payment change since the snapshot from Stripe, which can take
 * minutes, so its save waits this long rather than the usual timeout. Saves from other sections wait behind it.
 */
export const reconcileTimeoutMs = 5 * 60_000;
/**
 * Whether the server refused a restore check with this code: `check_running` while one still runs for the restore, so a
 * second one never overlaps it, or `catchup_failed` while the app's last upgrade is still finishing.
 */
const checkRefused = (body: unknown, code: 'check_running' | 'catchup_failed') => {
  const codes = (body as { error?: { details?: { restoreId?: unknown } } } | undefined)?.error?.details?.restoreId;
  return Array.isArray(codes) && codes.includes(code);
};

/** Shows the billing and member-email switches with the readiness checklist from the go-live contract. */
export function GoLiveSettings() {
  const cache = useQueryClient();
  const reloadSeq = useRef(0);
  const [lastChecklist, rememberChecklist] = useState<Checklist | null>(null);
  const [ownRead, setOwnRead] = useState<'pending' | 'failed' | null>(null);
  const [saving, setBusy] = useState(false);
  const [message, setMessage] = useState<'error' | 'timeout' | 'changed' | 'justSaved' | 'smsProviderRequired'
    | 'smsProviderReadFailed' | 'paymentsReadFailed' | 'reconciliationNeeded' | 'testInstall' | null>(null);
  // The shared settings revision a refusal was answered at: a later revision may have changed what it says.
  const [messageRevision, setMessageRevision] = useState<number | null>(null);
  // The tick is kept as the past-due list it was given for, so it never counts for a list that has since changed.
  const [confirmBilling, setConfirmBilling] = useState(false), [confirmedKey, setConfirmedKey] = useState<string | null>(null);
  // Set when a failed read closed the dialog: the read alert then takes the focus the dialog would return to a disabled switch.
  const [readAlertFocus, setReadAlertFocus] = useState(false);
  // The heading acts on nothing, so it takes the focus when what held it goes away or would now change billing.
  const heading = useRef<HTMLHeadingElement>(null);
  const [headingFocus, setHeadingFocus] = useState(false);
  const switches = useRef<Partial<Record<keyof GoLiveSwitches, HTMLButtonElement | null>>>({});
  // Each switch's value last seen, so a change made elsewhere is told apart from this page's own save.
  const shown = useRef<Partial<Record<keyof GoLiveSwitches, boolean | undefined>>>({});
  // The page's alert: the plain one, or the read alert in its place.
  const messageBox = useRef<HTMLDivElement>(null);
  // The past-due dialog's own alert.
  const dialogBox = useRef<HTMLDivElement>(null);
  // Set when the plain alert takes the read alert's place while the focus is elsewhere, so it doesn't take the focus then.
  const [quietMessage, setQuietMessage] = useState(false), [shownRead, setShownRead] = useState(false);
  const [checking, setChecking] = useState(false), [checkError, setCheckError] = useState<'reconcileError' | 'reconcileTimeout' | 'reconcileBusy' | 'reconcileCatchup' | null>(null);
  // The switches save the gym revision that every section of the page shares, so another section's save doesn't stale them.
  const gym = useGymSettings(), settings = gym.settings;
  const query = useGoLiveChecklist(settings?.revision, gym.epoch);
  // Retain the displayed controls while a new revision or explicit reload is loading or failed; background focus reads keep controls enabled.
  const checklist = query.data ?? lastChecklist;
  const background = query.isFetching && query.data !== undefined && ownRead !== 'pending';
  const busy = saving || (query.isFetching && !background);
  const readError = query.isError && (query.data === undefined || ownRead === 'failed');
  const pastDueKey = (checklist?.pastDueMemberships ?? []).map(({ id, revision, nextDueOn }) => id + ':' + revision + ':' + nextDueOn).join('|');
  const confirmed = confirmedKey !== null && confirmedKey === pastDueKey;
  useEffect(() => { if (query.data) rememberChecklist(query.data); }, [query.data]);
  useEffect(() => { setOwnRead(null); }, [query.dataUpdatedAt]);
  useEffect(() => { if (ownRead === 'pending' && !query.isFetching) setOwnRead(query.isError ? 'failed' : null); }, [query.isFetching]);
  const reloadChecklist = () => {
    const seq = ++reloadSeq.current;
    setOwnRead('pending');
    void query.refetch().then(result => {
      if (seq !== reloadSeq.current) return;
      if (cache.isFetching({ queryKey: goLiveKey(settings?.revision, gym.epoch) }) > 0) return;
      setOwnRead(result.isError ? 'failed' : null);
    });
  };
  const setChecklist = (next: ReturnType<typeof parseChecklist>) => {
    void cache.cancelQueries({ queryKey: goLiveKey(settings?.revision, gym.epoch) });
    cache.setQueryData(goLiveKey(settings?.revision, gym.epoch), next);
    cache.setQueryData(goLiveKey(next.revision, gym.epoch), next);
  };
  const adopt = (data: unknown, current: GymSettings): GymSettings => {
    const { revision, billingEnabled, memberEmailsEnabled, memberSmsEnabled } = parseChecklist(data);
    return { ...current, revision, billingEnabled, memberEmailsEnabled, memberSmsEnabled };
  };
  // The readiness items follow the settings: fetch the checklist again when another section's save moved the revision.
  // Until it arrives the switches and past-due dates on screen are older than the revision they would save, so they wait.
  // While a read has failed the switches wait for the retry: a save would be refused, and its own alert would sit beside the read's.
  // A checklist read that failed leaves the one on screen (if any) older than the settings, or older than a refused switch.
  const behind = !!settings && !!checklist && settings.revision > checklist.revision, locked = busy || behind || gym.failed || readError;
  const checklistFailed = readError, readFailed = gym.failed || checklistFailed;
  // A refusal, a timed-out save or an unchecked Stripe whose follow-up read failed says what became of the save, in the read
  // failure's own alert.
  const refusedUnread = readFailed && (message === 'changed' || message === 'justSaved' || message === 'timeout'
    || message === 'paymentsReadFailed' || message === 'smsProviderRequired' || message === 'smsProviderReadFailed'
    || message === 'reconciliationNeeded' || message === 'testInstall') ? message : null;
  // Read while rendering, before the read alert is replaced, so it tells whether that alert held the focus.
  if (shownRead !== readFailed) {
    setShownRead(readFailed);
    if (!readFailed) setQuietMessage(!messageBox.current?.contains(document.activeElement));
  }
  useEffect(() => { if (behind) void query.refetch(); }, [behind, settings?.revision, query.refetch]);
  // A reason whose alert holds the focus (the page's, or the past-due dialog's) is kept, since the owner is reading it,
  // and dated to the revision it was kept at, so a later move made with the focus elsewhere drops it; otherwise any move
  // of the revision, back too, may have changed what it says.
  useEffect(() => {
    if (messageRevision === null || !settings || settings.revision === messageRevision) return;
    if (messageBox.current?.contains(document.activeElement) || dialogBox.current?.contains(document.activeElement)) {
      setMessageRevision(settings.revision); return;
    }
    setMessage(null); setMessageRevision(null);
  }, [messageRevision, settings?.revision]);
  // The past-due dialog is modal, so it closes once no save is running if a read failed (the page's retry is behind it),
  // billing is already on (a save that timed out may have turned it on, leaving nothing to confirm), or the list it asks
  // about is empty. Closing for billing on or for an emptied list moves the focus off the opener, which then changes
  // billing at once, to the heading, unless a message stays to take it.
  useEffect(() => {
    if (confirmBilling && !busy && (readFailed || checklist?.billingEnabled || !checklist?.pastDueMemberships.length)) {
      setConfirmBilling(false); setConfirmedKey(null);
      if (readFailed) setReadAlertFocus(true);
      if (!readFailed && (message === null || (message === 'paymentsReadFailed' && checklist?.billingEnabled))) setHeadingFocus(true);
    }
  }, [confirmBilling, busy, readFailed, checklist, message]);
  useEffect(() => { if (!readFailed) setReadAlertFocus(false); }, [readFailed]);
  // A refusal that asks to turn billing on is put away once billing is on, with or without the dialog.
  useEffect(() => {
    if (message !== 'paymentsReadFailed' || busy || readFailed || !checklist?.billingEnabled) return;
    if (messageBox.current?.contains(document.activeElement) || dialogBox.current?.contains(document.activeElement)) setHeadingFocus(true);
    setMessage(null); setMessageRevision(null);
  }, [message, busy, readFailed, checklist]);
  // Runs after a closing dialog has returned the focus to its opener.
  useEffect(() => {
    if (!headingFocus) return;
    setHeadingFocus(false);
    heading.current?.focus();
  }, [headingFocus]);
  // A change made elsewhere relabels the switch that holds the focus, so the heading, which acts on nothing, takes it.
  // While a save is running the switches are disabled and a read may show that save's own value, so nothing moves.
  useEffect(() => {
    for (const name of switchNames) {
      const value = checklist?.[name], before = shown.current[name];
      shown.current[name] = value;
      if (before === undefined || value === undefined || before === value || confirmBilling || busy) continue;
      if (document.activeElement === switches.current[name]) heading.current?.focus();
    }
  }, [checklist?.billingEnabled, checklist?.memberEmailsEnabled, checklist?.memberSmsEnabled]);
  // Read while rendering, before a swap between the two alerts can move the focus: a reason the settings have moved past,
  // with the owner working elsewhere, is about to be dropped, so the plain alert must not take the focus for it first.
  const leftBehind = messageRevision !== null && settings?.revision !== messageRevision
    && !messageBox.current?.contains(document.activeElement);
  /**
   * A refused or conflicting save. A shared revision past the checklist's refetches it through `behind`, once; when the
   * settings did not move past it (their reload failed, or the server's revision went back), nothing else will.
   */
  function conflict(result: SaveResult, read: number) {
    setConfirmBilling(false); setConfirmedKey(null);
    // A save refused unsent because another section of this page saved first is not another user's change.
    setMessage(result.refused === 'saved' ? 'justSaved' : 'changed'); setQuietMessage(false); setMessageRevision(result.settings.revision);
    if (result.settings.revision <= read) reloadChecklist();
  }
  /** Retries every read that failed: the shared settings, and the checklist. */
  function retry() {
    setMessage(null); setMessageRevision(null); setReadAlertFocus(false);
    if (gym.failed) gym.reload();
    if (checklistFailed || query.isError) reloadChecklist();
  }
  async function toggle(name: keyof GoLiveSwitches, confirmDates = false) {
    if (!checklist || !settings || locked) return;
    if (name === 'billingEnabled' && !checklist.billingEnabled && checklist.pastDueMemberships.length && !confirmDates) {
      // Opening the dialog is a press, so an old message is put away: the dialog never opens showing it, and Cancel
      // doesn't bring it back.
      setMessage(null); setMessageRevision(null);
      setConfirmedKey(null); setConfirmBilling(true); return;
    }
    setBusy(true); setMessage(null); setMessageRevision(null);
    try {
      const result = await gym.save((revision, signal) => api.PATCH('/api/settings/go-live', { signal, body: { revision,
        // The dialog's confirm only ever turns billing on, whatever a reload since it opened shows.
        [name]: name === 'billingEnabled' && confirmDates ? true : !checklist[name],
        ...(confirmDates ? { confirmedPastDueDates: checklist.pastDueMemberships.map(({ id, revision, nextDueOn }) => ({ id, revision, nextDueOn })) } : {}),
      } }), { adopt, readAt: checklist.revision });
      const details = (result.error as { error?: { details?: { memberSmsEnabled?: unknown; billingEnabled?: unknown } } } | undefined)?.error?.details;
      const smsReasons = details?.memberSmsEnabled, billingReasons = details?.billingEnabled;
      // A local test install keeps every switch off: say why, not that settings changed.
      if (result.status === 409 && details && Object.values(details).some(reasons => Array.isArray(reasons) && reasons.includes('test_install'))) {
        setConfirmBilling(false); setConfirmedKey(null);
        setMessage('testInstall'); setQuietMessage(false); setMessageRevision(result.settings.revision); reloadChecklist(); return;
      }
      if (result.status === 409 && Array.isArray(smsReasons) && smsReasons.includes('no_provider')) {
        setMessage('smsProviderRequired'); setQuietMessage(false); setMessageRevision(result.settings.revision); reloadChecklist(); return;
      }
      // A restored gym's payments need checking in the current Stripe mode first: say so, not that settings changed.
      if (result.status === 409 && Array.isArray(billingReasons) && billingReasons.includes('reconciliation_needed')) {
        setConfirmBilling(false); setConfirmedKey(null);
        setMessage('reconciliationNeeded'); setQuietMessage(false); setMessageRevision(result.settings.revision); reloadChecklist(); return;
      }
      if (result.status === 409) { conflict(result, checklist.revision); return; }
      if (result.status === 503 && Array.isArray(smsReasons) && smsReasons.includes('read_failed')) {
        setMessage('smsProviderReadFailed'); setQuietMessage(false); setMessageRevision(result.settings.revision); reloadChecklist(); return;
      }
      if (result.status === 503 && Array.isArray(billingReasons) && billingReasons.includes('read_failed')) {
        setMessage('paymentsReadFailed'); setQuietMessage(false); setMessageRevision(result.settings.revision); reloadChecklist(); return;
      }
      if (result.status >= 300) throw new Error();
      const next = parseChecklist(result.data);
      for (const each of switchNames) shown.current[each] = next[each];
      setChecklist(next);
      setConfirmBilling(false); setConfirmedKey(null);
      // The dialog gives the focus back to an opener that is still disabled, so the heading takes it.
      if (confirmDates) setHeadingFocus(true);
    } catch (error) { setMessage(error instanceof SaveTimeoutError ? 'timeout' : 'error'); setQuietMessage(false); setMessageRevision(null); }
    finally { setBusy(false); }
  }
  async function rerunReconciliation() {
    if (!checklist?.restoreReconciliation || !settings || locked) return;
    setBusy(true); setChecking(true); setCheckError(null); setMessage(null); setMessageRevision(null);
    try {
      const restoreId = checklist.restoreReconciliation.restoreId;
      const result = await gym.check((revision, signal) => api.POST('/api/settings/go-live/reconciliation', { signal, body: { revision, restoreId } }),
        { readAt: checklist.revision, timeoutMs: reconcileTimeoutMs });
      // A check already running for this restore (another tab, or one this page stopped waiting for) is left to finish.
      if (result.status === 409 && checkRefused(result.error, 'check_running')) { setCheckError('reconcileBusy'); reloadChecklist(); return; }
      if (result.status === 503 && checkRefused(result.error, 'catchup_failed')) { setCheckError('reconcileCatchup'); reloadChecklist(); return; }
      if (result.status === 409) { conflict(result, checklist.revision); return; }
      if (result.status >= 300) throw new Error();
      setChecklist(parseChecklist(result.data));
    } catch (error) {
      // A check the page stopped waiting for may still be running on the server: say so rather than that it failed.
      setCheckError(error instanceof SaveTimeoutError ? 'reconcileTimeout' : 'reconcileError'); reloadChecklist();
    }
    finally { setBusy(false); setChecking(false); }
  }
  return <section className="space-y-4" aria-label={label('title')}>
    <h2 ref={heading} tabIndex={-1} className="text-lg font-semibold focus:outline-none focus-visible:ring-2 focus-visible:ring-ring">{label('title')}</h2>
    <p className="text-sm text-muted-foreground">{label('help')}</p>
    {readFailed ? <Alert ref={messageBox} variant="error" focusOnReveal={readAlertFocus}>{refusedUnread && label(refusedUnread + 'Unread') + ' '}{label('error')}
      <Button variant="outline" className="mt-3 sm:ml-3 sm:mt-0" onClick={retry}>{label('retry')}</Button></Alert>
      : message && <Alert ref={messageBox} variant="error" focusOnReveal={!confirmBilling && !leftBehind && !quietMessage}>{label(message)}</Alert>}
    {!checklist || !settings ? (busy || gym.loading) && <LoadingState label={label('loading')}/> : <>
      <ul className="space-y-3">{switchNames.map((name) => {
        const on = checklist[name], action = label(on ? 'turnOff' : 'turnOn');
        // A local test install refuses to turn a switch on (the checklist's first item says why); turning one off still works.
        const held = !on && checklist.items.some(item => item.id === 'test_install');
        return <li key={name} className="flex flex-col gap-3 rounded-lg border border-border p-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0">
            <div className="flex items-center gap-1">
              <p className="font-medium">{label(name)}: <span>{label(on ? 'on' : 'off')}</span></p>
              {name === 'memberSmsEnabled' && <HelpTip label={label(name)} className="-my-2"><p>{label('memberSmsCapHelp')}</p></HelpTip>}
            </div>
            <p className="text-sm text-muted-foreground">{label(name === 'billingEnabled' ? 'billingHelp' : name === 'memberEmailsEnabled' ? 'memberEmailsHelp' : 'memberSmsHelp')}</p></div>
          <Button ref={(element) => { switches.current[name] = element; }} className="shrink-0" variant={on ? 'outline' : 'default'} disabled={locked || held} aria-pressed={on}
            aria-label={label('toggleNamed', { action, name: label(name) })} onClick={() => void toggle(name)}>{action}</Button>
        </li>;
      })}</ul>
      {busy && <p role="status" className="text-sm text-muted-foreground">{label(checking ? 'reconcileRunning' : 'saving')}</p>}
      <h3 className="font-semibold">{label('checklist')}</h3>
      <ul className="divide-y divide-border rounded-lg border border-border">{checklist.items.map((item) => <li key={item.id} className="flex flex-col items-start gap-2 p-3 sm:flex-row sm:justify-between sm:gap-3">
        <span className="min-w-0"><span className="block font-medium">{label('item.' + item.id)}</span><span role={hasRestoreModeNote(item) ? 'note' : undefined} className="block text-sm text-muted-foreground">{item.message}</span></span>
        <Badge tone={statusTone[item.status]} className="shrink-0">{label('status.' + item.status)}</Badge>
      </li>)}</ul>
      {checklist.restoreReconciliation && <div className="space-y-3 rounded-lg border border-border p-3" aria-label={label('reconcileTitle')}>
        <h3 className="font-semibold">{label('reconcileTitle')}</h3>
        <p className="text-sm text-muted-foreground">{label('reconcileHelp')}</p>
        <p role="status" className="text-sm">{checklist.restoreReconciliation.checkedAt
          ? label(checklist.restoreReconciliation.stripeConfigured === false ? 'reconcileStoredResult' : 'reconcileResult', {
            at: instantLabel(checklist.restoreReconciliation.checkedAt, settings?.timezone),
            inspected: checklist.restoreReconciliation.inspected === null ? label('unknown') : formatCount(checklist.restoreReconciliation.inspected),
            unresolved: checklist.restoreReconciliation.unresolved === null ? label('unknown') : formatCount(checklist.restoreReconciliation.unresolved) })
          : label('reconcilePending')}</p>
        {checklist.restoreReconciliation.stripeConfigured === false && <p className="text-sm">
          {label(restoreStripeNote(checklist.items))}</p>}
        {checkError && <Alert variant="error" focusOnReveal>{label(checkError)}</Alert>}
        {checklist.billingEnabled && <p className="text-sm text-muted-foreground">{label('reconcilePause')}</p>}
        <Button variant="outline" disabled={locked || checklist.billingEnabled || !checklist.restoreReconciliation.snapshotAt}
          onClick={() => void rerunReconciliation()}>{label('reconcileRerun')}</Button>
      </div>}
      {!!checklist.pastDueMemberships.length && <div className="space-y-3" aria-label={label('pastDueTitle')}>
        <h3 className="font-semibold">{label('pastDueTitle')}</h3>
        <p className="text-sm text-muted-foreground">{label('pastDueHelp')}</p>
        <PastDueList memberships={checklist.pastDueMemberships}/>
      </div>}
      {confirmBilling && <Dialog title={label('confirmTitle')} description={label('pastDueHelp')} closeLabel={label('close')}
        dismissible={!busy}
        onClose={() => { if (!busy) { setConfirmBilling(false); setConfirmedKey(null); } }}>
        <div className="space-y-4">
          <PastDueList memberships={checklist.pastDueMemberships}/>
          <CheckboxField label={label('confirmDates')} checked={confirmed} disabled={busy}
            onChange={(event) => setConfirmedKey(event.target.checked ? pastDueKey : null)}/>
          {/* The dialog is modal: the page's alert behind it can't be seen, so a failed save shows here too. */}
          {(message === 'error' || message === 'paymentsReadFailed' || message === 'timeout')
            && <Alert ref={dialogBox} variant="error" focusOnReveal>{label(message)}</Alert>}
          <div className="flex flex-col gap-3 sm:flex-row sm:justify-end">
            <Button variant="outline" disabled={busy} onClick={() => setConfirmBilling(false)}>{label('cancel')}</Button>
            <Button disabled={locked || !confirmed} onClick={() => void toggle('billingEnabled', true)}>{label('confirmEnable')}</Button>
          </div>
        </div>
      </Dialog>}
    </>}
  </section>;
}

/** A due date in the page's locale; English with no country keeps the calendar date as written. */
const dueDate = (value: string) => displayLocale() === 'en' ? value : calendarDateLabel(value);
function PastDueList({ memberships }: { memberships: Checklist['pastDueMemberships'] }) {
  return <ul className="divide-y divide-border rounded-lg border border-border">{memberships.map(membership => <li key={membership.id}
    className="space-y-1 p-3">
    <p className="font-medium">{membership.memberName}</p><p className="text-sm">{membership.planName}</p>
    <p className="text-sm text-muted-foreground">{label('nextDueOn', { date: dueDate(membership.nextDueOn) })}</p>
  </li>)}</ul>;
}
