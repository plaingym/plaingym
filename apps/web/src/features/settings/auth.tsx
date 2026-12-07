// SPDX-License-Identifier: AGPL-3.0-only
import { parseResponse } from '../../lib/response.js';
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { googleCallbackPath, googleLoginResponseSchema, type GoogleLogin } from '@plaingym/shared/contracts';
import { bootstrapKey } from '../../app/context.js';
import { api } from '../../lib/api.js';
import { t } from '../../lib/i18n.js';
import { Button } from '../../components/ui/button.js';
import { Dialog, DialogActions, DialogCancel } from '../../components/ui/dialog.js';
import { Alert, FormMessage, useRevealed } from '../../components/ui/alert.js';
import { ErrorState } from '../../components/ui/states.js';
import { useGymSettings } from './gym-settings.js';
import { Field } from '../setup/field.js';

export const googleLoginKey = ['settings', 'google-login'] as const;
const label = (key: string, values?: Record<string, string>) => t('auth/google:' + key, values);
type Message = { kind: 'status' | 'alert'; text: string };
type Reply = { response: { ok: boolean; status: number }; data?: unknown; error?: unknown };

async function fetchGoogleLogin(): Promise<GoogleLogin> {
  const result = await api.GET('/api/settings/integrations/google');
  if (!result.response.ok) throw new Error('The Google sign-in request failed');
  return parseResponse(googleLoginResponseSchema, result.data).data;
}
/** The gym's Google sign-in settings, shared by the section and the settings page's decision to list it. */
export function useGoogleLogin(enabled: boolean) {
  return useQuery({ queryKey: googleLoginKey, queryFn: fetchGoogleLogin, enabled, staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false, retryOnMount: false });
}
/** Whether the settings page lists the section: not where the gym can't have Google sign-in (no client, and none to enter). */
export const googleSectionListed = (google: GoogleLogin | undefined) => google !== undefined && (google.source !== 'none' || google.editable || google.installProblem !== undefined);
/** The server's refusal reason (`details` codes, never its message). */
const reasonOf = (body: unknown) => {
  const details = (body as { error?: { details?: Record<string, unknown> } } | undefined)?.error?.details;
  const first = details ? Object.values(details)[0] : undefined;
  return Array.isArray(first) && typeof first[0] === 'string' ? first[0] : null;
};
const refusals: Record<string, string> = { only_sign_in: 'onlySignIn', install_configured: 'installConfigured', not_configured: 'notConfigured', google_rejected: 'rejected' };
/** Split a value after each dot and slash with a zero-width break, without changing the text itself. */
function breakable(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let run = '';
  for (const character of text) {
    run += character;
    if (character === '.' || character === '/') {
      nodes.push(run);
      nodes.push(<wbr key={nodes.length}/>);
      run = '';
    }
  }
  if (run) nodes.push(run);
  return nodes;
}

/** The redirect URI the gym's OAuth client must list. The admin runs on the gym's canonical origin, the one Google returns to. */
export function GoogleRedirect() {
  return <div className="min-w-0 space-y-1">
    <p className="text-sm font-medium" id="google-redirect-label">{label('redirect')}</p>
    <code aria-labelledby="google-redirect-label" className="block wrap-anywhere rounded-md bg-muted px-3 py-2 text-sm">{breakable(window.location.origin + googleCallbackPath)}</code>
    <p className="text-sm text-muted-foreground">{label('redirectHelp')}</p>
  </div>;
}
/**
 * The client ID and secret fields, shared by this section and the setup wizard's Google page. Each checks its format as
 * the owner leaves it; `rejected` marks both when Google's token endpoint refused the pair. `refusalHidden` keeps that
 * line as the fields' description without showing it again beside a form alert, and `checks` turns off the format check
 * where only Google can decide the pair.
 */
export function GoogleClientFields({ idPrefix, rejected = false, refusalHidden = false, checks = true, onEdit }:
  { idPrefix: string; rejected?: boolean; refusalHidden?: boolean; checks?: boolean; onEdit?: () => void }) {
  const refusal = rejected ? idPrefix + '-rejected' : undefined;
  return <>
    <Field name="clientId" id={idPrefix + '-client-id'} label={label('clientId')} maxLength={512} invalid={rejected} describedBy={refusal}
      check={checks ? undefined : null} hint={checks ? undefined : label('checkedOnSave')} onEdit={onEdit}/>
    <Field name="clientSecret" type="password" id={idPrefix + '-client-secret'} label={label('clientSecret')} maxLength={512} hint={label('secretHint')}
      invalid={rejected} describedBy={refusal} check={checks ? undefined : null} onEdit={onEdit}/>
    {refusal && <p id={refusal} className={refusalHidden ? 'sr-only' : 'text-sm font-medium text-destructive'}>{label('rejected')}</p>}
  </>;
}
/** What a save's reply says of Google's check: accepted, or saved unchecked. Both name the one thing left to try. */
export const googleCheckText = (check: GoogleLogin['check']) => label(check === 'unknown' ? 'savedUnchecked' : 'savedChecked');

/**
 * Settings → Google sign-in (owners only). When the install's configuration sets the OAuth client, the section says so
 * and offers no form. On a single-gym install without it, the owner stores the gym's own client: the client ID is shown,
 * the secret only as set, and a save replaces both or removes them. Multi-gym installs without an install client, and
 * demos, have nothing to show, and the settings page hides the empty section.
 */
export function GoogleLoginSettings() {
  const cache = useQueryClient(), gym = useGymSettings();
  const query = useGoogleLogin(true);
  const [busy, setBusy] = useState<'save' | 'remove' | null>(null), [message, setMessage] = useState<Message | null>(null), [open, setOpen] = useState(false);
  const [rejected, setRejected] = useState(false), [confirming, setConfirming] = useState(false);
  const removing = useRef(false);
  // Set when the settings couldn't be read after a 409: the time of the values still held, so any later read ends it,
  // and the refusal to word then. Until then the values shown may be old, and nothing is saved over them.
  const [unread, setUnread] = useState<{ at: number; status: number; reason: string | null } | null>(null);
  const stale = unread !== null && query.dataUpdatedAt === unread.at;
  const staleBox = useRevealed<HTMLDivElement>(stale);
  const failure = (status: number, reason: string | null) =>
    setMessage({ kind: 'alert', text: label(reason && refusals[reason] ? refusals[reason] : status === 409 ? 'conflict' : 'error') });
  useEffect(() => {
    if (!unread || query.dataUpdatedAt === unread.at) return;
    setUnread(null); failure(unread.status, unread.reason);
  }, [unread, query.dataUpdatedAt]);
  if (query.isError && !query.data) return <ErrorState message={label('loadError')} onRetry={() => void query.refetch()} retryLabel={label('reload')}/>;
  const google = query.data;
  if (!google || !googleSectionListed(google)) return null;

  /** `unreadAt` is set when a 409's reread failed: the time of the values still held. */
  type Outcome = { status: number; reason: string | null; check?: GoogleLogin['check']; unreadAt?: number };
  /** Goes through the settings page's save queue with its one gym revision; the reply's revision is adopted. */
  async function change(send: (revision: number, signal: AbortSignal) => Promise<Reply>): Promise<Outcome> {
    const saved = await gym.save(async (revision, signal) => {
      const reply = await send(revision, signal);
      return { response: reply.response, data: reply.response.ok ? reply.data : reply.error };
    }, { adopt: (data, current) => ({ ...current, revision: parseResponse(googleLoginResponseSchema, data).data.revision }) });
    if (saved.status < 300) {
      const { check, ...stored } = parseResponse(googleLoginResponseSchema, saved.data).data;
      cache.setQueryData(googleLoginKey, stored);
      // The login page offers Google from the bootstrap, which now says otherwise.
      await cache.invalidateQueries({ queryKey: bootstrapKey });
      return { status: saved.status, reason: null, check };
    }
    const refused = { status: saved.status, reason: reasonOf(saved.data) };
    if (saved.status !== 409) return refused;
    const reread = await query.refetch();
    return reread.isError ? { ...refused, unreadAt: reread.dataUpdatedAt } : refused;
  }
  /** A failed reread is said in the section's own error box, with its retry, in place of the refusal. */
  const refuse = ({ status, reason, unreadAt }: Outcome) =>
    unreadAt === undefined ? failure(status, reason) : setUnread({ at: unreadAt, status, reason });
  function retry() {
    if (gym.failed) gym.reload();
    void query.refetch();
  }
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setMessage(null); setRejected(false);
    const form = new FormData(event.currentTarget), field = (name: string) => String(form.get(name) ?? '').trim();
    setBusy('save');
    try {
      const reply = await change((revision, signal) => api.PUT('/api/settings/integrations/google', { signal, body: { revision, clientId: field('clientId'), clientSecret: field('clientSecret') } }));
      if (reply.status < 300) { setMessage({ kind: 'status', text: googleCheckText(reply.check) }); setOpen(false); }
      else { setRejected(reply.reason === 'google_rejected'); refuse(reply); }
    } catch { setMessage({ kind: 'alert', text: label('error') }); }
    finally { setBusy(null); }
  }
  async function remove() {
    if (removing.current) return;
    removing.current = true;
    setMessage(null); setBusy('remove');
    try {
      const reply = await change((revision, signal) => api.DELETE('/api/settings/integrations/google', { signal, body: { revision } }));
      if (reply.status < 300) setMessage({ kind: 'status', text: label('removed') });
      else refuse(reply);
    } catch { setMessage({ kind: 'alert', text: label('error') }); }
    finally { removing.current = false; setBusy(null); }
  }
  const formOpen = google.editable && (google.source === 'none' || open);
  return <div className="min-w-0 space-y-3">
    <h2 className="text-lg font-semibold">{label('title')}</h2>
    {google.source === 'none' ? <p className="text-sm">{label('off')}</p> : <p className="text-sm">{label('on')}</p>}
    {google.source === 'install' && <p className="text-sm text-muted-foreground">{label('source')}</p>}
    {google.source === 'gym' && <div className="min-w-0 space-y-1 text-sm">
      <p>{label('sourceGym')}</p>
      <p className="wrap-anywhere">{breakable(label('clientIdShown', { clientId: google.clientId ?? '' }))}</p>
      <p>{label('secretSet')}</p>
    </div>}
    {google.installProblem && <Alert variant={google.source === 'gym' ? 'info' : 'error'} role="note">{label('installProblem.' + google.installProblem.reason, { variable: google.installProblem.variable })}</Alert>}
    {google.unreadable && <p role="alert" className="text-sm">{label('unreadable')}</p>}
    <FormMessage message={message}/>
    {stale && <div ref={staleBox} tabIndex={-1} className="rounded-xl focus:outline-none focus-visible:ring-2 focus-visible:ring-ring">
      <ErrorState message={label('conflictReloadFailed')} onRetry={retry} retryDisabled={query.isFetching}/>
    </div>}
    {!stale && gym.failed && google.editable && <ErrorState message={label('error')} onRetry={gym.reload}/>}
    <GoogleRedirect/>
    {(google.source === 'gym' || google.unreadable) && <div className="grid min-w-0 gap-2">
      {google.removeBlocked && <p className="text-sm text-muted-foreground">{label('onlySignIn')}</p>}
      <div className="flex flex-col items-start gap-3 sm:flex-row">
        {!formOpen && <Button type="button" variant="outline" disabled={busy !== null} onClick={() => { setMessage(null); setRejected(false); setOpen(true); }}>{label('replace')}</Button>}
        <Button type="button" variant="outline" disabled={busy !== null || google.removeBlocked || gym.failed || stale}
          onClick={() => { setMessage(null); setRejected(false); setConfirming(true); }}>{label(busy === 'remove' ? 'removing' : 'remove')}</Button>
      </div>
    </div>}
    {formOpen && <form onSubmit={(event) => void save(event)} aria-label={label(google.source === 'gym' ? 'replace' : 'setUp')}>
      <fieldset disabled={busy !== null} className="grid min-w-0 gap-4">
        <p className="text-sm text-muted-foreground">{label('setupHelp')}</p>
        <GoogleClientFields idPrefix="settings-google" rejected={rejected} refusalHidden checks={false}
          onEdit={() => { if (rejected) { setRejected(false); setMessage(null); } }}/>
        <div className="flex flex-col items-start gap-3 sm:flex-row">
          <Button type="submit" disabled={gym.failed || stale}>{label(busy === 'save' ? 'saving' : 'save')}</Button>
          {google.source === 'gym' && <Button type="button" variant="outline" onClick={() => { setRejected(false); setOpen(false); }}>{label('cancel')}</Button>}
        </div>
      </fieldset>
    </form>}
    {confirming && <Dialog title={label('turnOffTitle')} closeLabel={label('close')} onClose={() => setConfirming(false)}>
      <div className="space-y-3">
        <p>{label('turnOffBody')}</p>
        <p>{label('turnOffSecret')}</p>
      </div>
      <DialogActions>
        <Button variant="destructive" disabled={gym.failed || stale} onClick={() => { setConfirming(false); void remove(); }}>{label('remove')}</Button>
        <DialogCancel variant="outline">{label('cancel')}</DialogCancel>
      </DialogActions>
    </Dialog>}
  </div>;
}
