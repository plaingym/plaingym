// SPDX-License-Identifier: AGPL-3.0-only
import { instantLabel } from '../../lib/instant.js';
import { useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { canStaff } from '@plaingym/shared';
import type { Promotion } from '@plaingym/shared/contracts';
import { useBootstrap } from '../../app/context.js';
import type { ExtensionViewProps } from '../../lib/registries.js';
import { ApiError } from '../../lib/api.js';
import { Alert } from '../../components/ui/alert.js';
import { Button } from '../../components/ui/button.js';
import { Input } from '../../components/ui/input.js';
import { Select } from '../../components/ui/select.js';
import { EmptyState, ErrorState, LoadingState } from '../../components/ui/states.js';
import { Badge } from '../../components/ui/table.js';
import { ranksClient, type RanksClient } from './api.js';
import { Criteria, Field } from './page.js';
import { text } from './rank-editor.js';
import { MemberCredentialWarnings } from '../credentials/warning-badge.js';
import { CredentialRequirementError, RequirementOverride, type RequirementRefusal } from '../credentials/requirements.js';

export function MemberRanksPanel({ gymId, memberId, promote, client = ranksClient, timezone }: {
  timezone: string; gymId: string; memberId: string; promote: boolean; client?: RanksClient;
}) {
  const cache = useQueryClient(), key = ['ranks', gymId];
  const [programChoice, setProgram] = useState(''), [rankChoice, setRank] = useState('');
  const [message, setMessage] = useState(''), [busy, setBusy] = useState(false);
  // Capture the revision and values read when opening Edit so a background refetch cannot silently overwrite another staff edit.
  const [editing, setEditing] = useState<Pick<Promotion, 'id' | 'revision' | 'certificateNumber' | 'notes'> | null>(null);
  const [editMessage, setEditMessage] = useState<{ kind: 'status' | 'conflict' | 'error'; text: string } | null>(null);
  const staleEdit = editMessage?.kind === 'conflict';
  // A credential requirement's refusal of the last promotion: the form then asks for a reason to record it anyway.
  const [refusal, setRefusal] = useState<RequirementRefusal | null>(null);
  const catalog = useQuery({ queryKey: [...key, 'profile-catalog'], queryFn: async () => {
    const [programs, systems] = await Promise.all([client.programs(), client.systems()]);
    const ranks = (await Promise.all(systems.map((system) => client.ranks(system.id)))).flat();
    return { programs, systems, ranks };
  } });
  const history = useQuery({ queryKey: [...key, 'history', memberId], queryFn: () => client.history(memberId) });
  // A program whose rank system has no ranks yet has nothing to promote to.
  const programs = catalog.data?.programs.filter((program) => program.active && catalog.data.ranks.some((rank) => rank.rankSystemId === program.rankSystemId)) ?? [];
  const programId = programs.some((program) => program.id === programChoice) ? programChoice : programs[0]?.id ?? '';
  const program = programs.find((item) => item.id === programId);
  const ranks = catalog.data?.ranks.filter((rank) => rank.rankSystemId === program?.rankSystemId) ?? [];
  const rankId = ranks.some((rank) => rank.id === rankChoice) ? rankChoice : ranks[0]?.id ?? '';
  const rank = ranks.find((item) => item.id === rankId);
  const progress = useQuery({ queryKey: [...key, 'profile-eligibility', memberId, programId, rankId], enabled: promote && !!programId && !!rankId,
    queryFn: async () => (await client.eligibility(programId, rankId, false)).find((item) => item.memberId === memberId) ?? null });
  // The sub-rank follows the answer until staff choose one, and a choice holds only for the rank it was made on.
  const [subChoice, setSubChoice] = useState<{ rankId: string; subRank: number } | null>(null);
  const subRank = subChoice?.rankId === rankId ? subChoice.subRank : progress.data?.subRank ?? 0;
  // After a failed read the sub-rank to offer isn't known: a rank that has any is recorded only once staff choose one.
  const unknownSubRank = progress.isError && !!rank?.subRanks.length && subChoice?.rankId !== rankId;
  // A program's current rank is its latest promotion (the history comes latest first), and it counts on the whole rank system.
  const onSystem = history.data?.filter((entry) => ranks.some((item) => item.id === entry.rankId)) ?? [];
  const held = !!rank && onSystem.some((entry, index) => onSystem.findIndex((other) => other.programId === entry.programId) === index
    && (ranks.find((item) => item.id === entry.rankId)!.position > rank.position || (entry.rankId === rank.id && entry.subRank >= subRank)));
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!program?.rankSystemId || !rank || unknownSubRank) return;
    const element = event.currentTarget, form = new FormData(element); setBusy(true); setMessage('');
    // Sent only once a credential requirement refused this promotion and staff gave a reason.
    const overrideReason = refusal ? String(form.get('overrideReason') ?? '').trim() : '';
    try {
      await client.call('promote', { memberId, programId, rankId, rankSystemId: program.rankSystemId,
        subRank, promotedAt: new Date(String(form.get('promotedAt'))).toISOString(),
        certificateNumber: String(form.get('certificateNumber') ?? '').trim() || null,
        notes: String(form.get('notes') ?? '').trim() || null,
        ...(overrideReason ? { overrideReason } : {}) });
      // The sub-rank moves on to the next step, so the emptied date keeps a second press from recording that one too.
      for (const name of ['promotedAt', 'certificateNumber', 'notes']) (element.elements.namedItem(name) as HTMLInputElement).value = '';
      setSubChoice(null); setRefusal(null);
      await cache.invalidateQueries({ queryKey: key }); setMessage(text('saved'));
    } catch (error) {
      if (error instanceof CredentialRequirementError) setRefusal(error.refusal);
      else setMessage(text(error instanceof ApiError && error.status === 409 ? 'conflict' : 'error'));
    }
    finally { setBusy(false); }
  }
  async function saveEdit(target: Pick<Promotion, 'id' | 'revision' | 'certificateNumber' | 'notes'>, event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (staleEdit) return;
    const form = new FormData(event.currentTarget);
    // Send only the fields staff changed, so an untouched field keeps its stored value (a one-line input drops
    // line breaks) and an edit of the other field by someone else isn't overwritten.
    const shown = (value: string | null) => (value ?? '').replace(/[\r\n]/g, '');
    const certificateNumber = String(form.get('certificateNumber') ?? ''), notes = String(form.get('notes') ?? '');
    const changes = {
      ...(certificateNumber !== shown(target.certificateNumber) ? { certificateNumber: certificateNumber.trim() || null } : {}),
      ...(notes !== shown(target.notes) ? { notes: notes.trim() || null } : {}),
    };
    if (!Object.keys(changes).length) { setEditing(null); setEditMessage(null); return; }
    setBusy(true); setEditMessage(null);
    try {
      await client.call('updatePromotion', { ...changes, revision: target.revision }, target.id);
      setEditing(null);
      await cache.invalidateQueries({ queryKey: key }); setEditMessage({ kind: 'status', text: text('saved') });
    } catch (error) {
      // Only a stale revision is fixed by reloading; another 409 (an anonymized member) keeps the generic conflict text.
      const status = error instanceof ApiError ? error.status : 0;
      const stale = error instanceof ApiError && status === 409 && error.reason.includes('revision_conflict');
      setEditMessage(stale ? { kind: 'conflict', text: text('editConflict') }
        : { kind: 'error', text: text(status === 409 ? 'conflict' : 'error') });
    } finally { setBusy(false); }
  }
  const cancelEdit = () => { setEditing(null); setEditMessage(null); };
  const reloadEdit = async () => { setEditing(null); setEditMessage(null); await cache.invalidateQueries({ queryKey: key }); };
  const retry = () => void cache.invalidateQueries({ queryKey: key });
  if (history.isPending || catalog.isPending) return <LoadingState label={text('loading')}/>;
  if (!history.data || !catalog.data) return <ErrorState message={text('loadFailed')} onRetry={retry}/>;
  // A promotion needs an active program with ranks; a gym may run without any.
  const noRankedPrograms = <EmptyState title={text('noRankedProgramsTitle')} description={text('noRankedPrograms')}/>;
  if (!programs.length && !history.data.length) return noRankedPrograms;
  return <section className="grid items-start gap-6 lg:grid-cols-2">
    <div className="min-w-0 space-y-4">
      <h2 className="text-lg font-semibold">{text('history')}</h2>
      {editMessage?.kind === 'status' && <p role="status" className="rounded-md border border-border bg-muted p-3 text-sm">{editMessage.text}</p>}
      {!history.data.length && <p className="text-sm text-muted-foreground">{text('noHistory')}</p>}
      <ol className="space-y-3">{history.data.map((entry) => {
        const entryProgram = catalog.data.programs.find((item) => item.id === entry.programId)?.name ?? '';
        const entryRank = catalog.data.ranks.find((item) => item.id === entry.rankId);
        const subName = entry.subRank > 0 ? entryRank?.subRanks[entry.subRank - 1]?.name ?? String(entry.subRank) : '';
        const heading = `${entryProgram} — ${entryRank?.name ?? ''}${subName ? ' ' + subName : ''}`;
        return <li key={entry.id} className="space-y-2 rounded-lg border border-border p-3" data-rank-system={entry.rankSystemId}>
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0 flex-1 space-y-1">
              <p className="font-medium wrap-anywhere">{heading}</p>
              <p className="text-sm text-muted-foreground">{text('system')}: {catalog.data.systems.find((item) => item.id === entry.rankSystemId)?.name}</p>
              <p className="text-sm"><time dateTime={entry.promotedAt}>{instantLabel(entry.promotedAt, timezone)}</time></p>
            </div>
            {promote && editing?.id !== entry.id && <Button type="button" variant="outline" size="sm" className="shrink-0" disabled={busy}
              aria-label={text('edit') + ' ' + heading}
              onClick={() => { setEditMessage(null); setEditing({ id: entry.id, revision: entry.revision, certificateNumber: entry.certificateNumber, notes: entry.notes }); }}>{text('edit')}</Button>}
          </div>
          {editing?.id === entry.id ? <form key={editing.id + ':' + editing.revision} onSubmit={(event) => void saveEdit(editing, event)} className="space-y-3 border-t border-border pt-3">
            {editMessage && editMessage.kind !== 'status' && <Alert variant="error" focusOnReveal>{editMessage.text}</Alert>}
            <fieldset disabled={busy} className="min-w-0 space-y-3">
              <Field label={text('certificateNumber')}><Input name="certificateNumber" maxLength={100} defaultValue={editing.certificateNumber ?? ''}/></Field>
              <Field label={text('notes')}><Input name="notes" defaultValue={editing.notes ?? ''}/></Field>
              <div className="flex flex-wrap gap-2">
                <Button type="submit" className="w-full sm:w-auto" disabled={staleEdit}>{text('save')}</Button>
                <Button type="button" variant="outline" className="w-full sm:w-auto" onClick={staleEdit ? () => void reloadEdit() : cancelEdit}>{text(staleEdit ? 'reload' : 'cancel')}</Button>
              </div>
            </fieldset>
          </form> : <>
            {entry.certificateNumber && <p className="text-sm wrap-anywhere"><span className="text-muted-foreground">{text('certificateNumber')}: </span><span className="font-mono">{entry.certificateNumber}</span></p>}
            {entry.notes && <p className="whitespace-pre-wrap wrap-anywhere">{entry.notes}</p>}
          </>}
        </li>;
      })}</ol>
    </div>
    {!programs.length ? noRankedPrograms : promote ? <form onSubmit={(event) => void submit(event)} className="min-w-0 space-y-4 rounded-xl border border-border bg-card p-4 sm:p-6">
      <h3 className="text-lg font-semibold">{text('promote')}</h3><p className="text-sm text-muted-foreground">{text('manualHelp')}</p>
      <MemberCredentialWarnings memberId={memberId}/>
      {message && <p role="status" className="rounded-md border border-border bg-muted p-3 text-sm">{message}</p>}
      <fieldset disabled={busy} className="min-w-0 space-y-4">
        <Field label={text('program')}><Select value={programId} onChange={(event) => { setProgram(event.target.value); setRank(''); setSubChoice(null); setRefusal(null); }}>
          {programs.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
        </Select></Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label={text('targetRank')}><Select value={rankId} onChange={(event) => { setRank(event.target.value); setSubChoice(null); setRefusal(null); }}>
            {ranks.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </Select></Field>
          <Field label={text('subRank')}><Select value={unknownSubRank ? '' : subRank} onChange={(event) => setSubChoice({ rankId, subRank: Number(event.target.value) })}>
            {/* Shown instead of the base rank, so choosing the base rank is a choice too. */}
            {unknownSubRank && <option value="" disabled>{text('chooseSubRank')}</option>}
            <option value="0">{text('baseRank')}</option>{rank?.subRanks.map((item, index) => <option key={item.id} value={index + 1}>{item.name}</option>)}
          </Select></Field>
        </div>
        {held && <p className="rounded-md border border-border bg-muted p-3 text-sm">{text('alreadyHeld')}</p>}
        {progress.isFetching && <LoadingState label={text('loading')}/>}{progress.isError && <ErrorState message={text('loadFailed')} onRetry={retry}/>}
        {progress.data && <div className="space-y-2"><Badge tone={progress.data.eligible ? 'success' : 'muted'}>{text(progress.data.eligible ? 'eligible' : 'notEligible')}</Badge>
          <Criteria criteria={progress.data.criteria}/></div>}
        {/* A credential is judged on the promotion's day, so another date is judged afresh. */}
        <Field label={text('promotedAt')}><Input name="promotedAt" type="datetime-local" required onChange={() => setRefusal(null)}/></Field>
        <Field label={text('certificateNumber')}><Input name="certificateNumber" maxLength={100}/></Field>
        <Field label={text('notes')}><Input name="notes"/></Field>
        {refusal && <RequirementOverride refusal={refusal} kind="promotion"/>}
        {/* Until the first answer the sub-rank isn't known yet. */}
        <Button type="submit" className="w-full sm:w-auto" disabled={!programId || !rankId || progress.isLoading || unknownSubRank}>{text('promote')}</Button>
      </fieldset>
    </form> : message && <p role="status">{message}</p>}
  </section>;
}
export function MemberRanksTab({ memberId }: ExtensionViewProps) {
  const bootstrap = useBootstrap();
  if (!memberId || !bootstrap.data?.session || !canStaff(bootstrap.data.session.roles, 'members.read')) return null;
  return <MemberRanksPanel timezone={bootstrap.data.gym.timezone} key={bootstrap.data.gym.id + ':' + memberId} gymId={bootstrap.data.gym.id} memberId={memberId}
    promote={canStaff(bootstrap.data.session.roles, 'promotions.manage')}/>;
}
