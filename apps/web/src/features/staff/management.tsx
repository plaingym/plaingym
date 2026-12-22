// SPDX-License-Identifier: AGPL-3.0-only
import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentType, type FormEvent, type ReactNode } from 'react';
import { QueryClientContext } from '@tanstack/react-query';
import { canStaff, type StaffRole } from '@plaingym/shared';
import type { StaffProfile, StaffRoleRecord, StaffProfileListResponse, AssignableStaffRole } from '@plaingym/shared/contracts';
import { Input } from '../../components/ui/input.js';
import { Button } from '../../components/ui/button.js';
import { Pager } from '../../components/ui/pager.js';
import { Alert } from '../../components/ui/alert.js';
import { Dialog } from '../../components/ui/dialog.js';
import { HelpTip } from '../../components/ui/help-tip.js';
import { Label } from '../../components/ui/label.js';
import { Page, PageHeader, PageSection } from '../../components/ui/page.js';
import { CheckboxField, Select, Textarea } from '../../components/ui/select.js';
import { EmptyState, LoadingState } from '../../components/ui/states.js';
import { Badge, StackedItem, StackedList } from '../../components/ui/table.js';
import { t } from '../../lib/i18n.js';
import { useSendGeneration } from '../../lib/send-generation.js';
import { ApiError } from '../../lib/api.js';
import { createStaffClient, StaffRequestError, type ProfileLinks, type StaffClient } from './client.js';
import { resizeStaffPhoto } from './photo.js';
import { CredentialMovePicker, useCredentialMoves } from './credential-moves.js';
import { PersonPicker } from './person-picker.js';
import { refreshCredentials, StaffCredentialWarnings, warningBatch } from '../credentials/warning-badge.js';
const client = createStaffClient();
const label = (key: string) => t('staff/profiles:' + key);
const value = (form: FormData, key: string) => String(form.get(key) ?? '').trim();
function Field({ text, children, className }: { text: string; children: ReactNode; className?: string }) {
  return <Label className={'grid min-w-0 gap-2 ' + (className ?? '')}>{text}{children}</Label>;
}
function RoleSelect({ initial = 'coach' }: { initial?: AssignableStaffRole }) {
  return <Field text={label('role')}><Select name="role" defaultValue={initial}>
    {(['admin', 'coach', 'front_desk'] as const).map((role) => <option key={role} value={role}>{label(role)}</option>)}
  </Select></Field>;
}
function Notice({ message }: { message: string }) {
  return message ? <p role="status" className="rounded-md border border-border bg-muted p-3 text-sm print:hidden">{message}</p> : null;
}
export function canResetStaffPassword(actorRoles: readonly StaffRole[], target: StaffRole) {
  return target !== 'owner' && (actorRoles.includes('owner') || (actorRoles.includes('admin') && ['coach', 'front_desk'].includes(target)));
}
/** What the form says about the staff notes that saving the profile (none yet for a new one) with other links opens to its user (`opensStaffNotes`). */
function useOpensNotes(services: StaffClient, profile: StaffProfile | null, next: ProfileLinks, timezone: string): 'checking' | readonly string[] {
  const { userId, memberId } = next, links = useMemo(() => ({ userId: profile?.userId ?? null, memberId: profile?.memberId ?? null }), [profile]);
  const changed = links.userId !== userId || links.memberId !== memberId;
  const key = changed && ((links.userId && links.memberId) || (userId && memberId)) ? JSON.stringify([links, userId, memberId]) : null;
  const [answer, setAnswer] = useState<{ key: string; says: readonly string[] } | null>(null);
  useEffect(() => {
    if (!key) return;
    let active = true;
    const settle = (...says: string[]) => { if (active) setAnswer({ key, says }); };
    void services.opensStaffNotes(links, { userId, memberId }, timezone)
      .then(opened => settle(...opened.linked ? ['linkOpensNotes'] : [], ...opened.others ? ['linkOpensOthers'] : []), () => settle('linkNotesUnknown'));
    return () => { active = false; };
  }, [key, links, userId, memberId, services, timezone]);
  return !key ? [] : answer?.key === key ? answer.says : 'checking';
}
/** Shown below a saved profile's form, such as the profile's credentials. */
export type StaffProfileSection = ComponentType<{ staffProfileId: string }>;
export function StaffManagement({ roles: actorRoles, passwordEnabled, timezone = 'UTC', services = client, profileSection: ProfileSection }: { roles: readonly StaffRole[]; passwordEnabled: boolean; timezone?: string; services?: StaffClient; profileSection?: StaffProfileSection }) {
  // The profile page on screen, with the offset and search it was read with.
  const [profiles, setProfiles] = useState<(StaffProfileListResponse & { asked: { offset: number; search: string } }) | null>(null), [roles, setRoles] = useState<StaffRoleRecord[]>([]);
  const [totalRoles, setTotalRoles] = useState(0), [roleOffset, setRoleOffset] = useState(0), [search, setSearch] = useState('');
  // The profile page read, which follows the search box once typing pauses.
  const [filter, setFilter] = useState({ offset: 0, search: '' });
  // Reads have flags of their own: `busy` is an action's, and a read ending must not re-enable its buttons.
  const [searching, setSearching] = useState(false), [readingRoles, setReadingRoles] = useState(false);
  // Only the latest read of each list is shown.
  const profileTurn = useRef(0), roleTurn = useRef(0);
  // What an action reads again when it ends: what is on the screen then, not when it started.
  const shown = useRef({ offset: 0, search: '', roleOffset: 0 });
  useLayoutEffect(() => {
    const term = search.trim();
    shown.current = { offset: term === filter.search ? filter.offset : 0, search: term, roleOffset };
  }, [filter, search, roleOffset]);
  const [editing, setEditing] = useState<StaffProfile | null>(null), [creating, setCreating] = useState(false);
  // The links chosen in the open form; one not touched is the saved profile's.
  const [chosen, setChosen] = useState<Partial<ProfileLinks>>({});
  const notes = useOpensNotes(services, editing, { userId: editing?.userId ?? null, memberId: editing?.memberId ?? null, ...chosen }, timezone);
  const moves = useCredentialMoves(services, editing, chosen.memberId === undefined ? editing?.memberId ?? null : chosen.memberId);
  const [message, setMessage] = useState(''), [busy, setBusy] = useState(false), [invitationUrl, setInvitationUrl] = useState('');
  const inviteSend = useSendGeneration('staff-invitation'), { uncertain } = inviteSend;
  const [revoking, setRevoking] = useState<string | null>(null);
  const [grantUserId, setGrantUserId] = useState(''), [grantPicker, setGrantPicker] = useState(0);
  const allowed = canStaff(actorRoles, 'staff.manage');
  // The page also renders without the app's query client (a bare component test); there is no cache to refresh then.
  const cache = useContext(QueryClientContext);
  function error(e: unknown) {
    if (e instanceof StaffRequestError && e.reason.includes('existing_login')) { setMessage(label('existingLogin')); return; }
    if (e instanceof StaffRequestError && e.reason.includes('credentials_changed')) { moves.refuse(); return; }
    setMessage(label((e instanceof StaffRequestError || e instanceof ApiError) && e.status === 409 ? 'conflict' : 'error'));
  }
  async function readProfiles(offset: number, term: string) {
    const turn = ++profileTurn.current;
    setSearching(true);
    try { const page = await services.profiles(offset, term); if (turn === profileTurn.current) setProfiles({ ...page, asked: { offset, search: term } }); }
    catch (e) { if (turn === profileTurn.current) throw e; }
    finally { if (turn === profileTurn.current) setSearching(false); }
  }
  async function readRoles(offset: number) {
    const turn = ++roleTurn.current;
    setReadingRoles(true);
    try {
      const page = await services.roles(offset);
      if (turn === roleTurn.current) { setRoles(page.data); setTotalRoles(page.pagination.total); }
    } catch (e) { if (turn === roleTurn.current) throw e; }
    finally { if (turn === roleTurn.current) setReadingRoles(false); }
  }
  async function load() {
    await Promise.all([readProfiles(shown.current.offset, shown.current.search), readRoles(shown.current.roleOffset)]);
  }
  useEffect(() => {
    const term = search.trim();
    const timer = setTimeout(() => setFilter((current) => current.search === term ? current : { offset: 0, search: term }), 250);
    return () => clearTimeout(timer);
  }, [search]);
  useEffect(() => {
    if (!allowed) return;
    void readProfiles(filter.offset, filter.search).catch(error);
  }, [allowed, filter, services]);
  useEffect(() => {
    if (!allowed) return;
    void readRoles(roleOffset).catch(error);
  }, [allowed, roleOffset, services]);
  async function action(work: () => Promise<void>) {
    setBusy(true); setMessage(''); inviteSend.reset();
    try { await work(); await load(); setMessage(label('saved')); } catch (e) { error(e); }
    finally { setBusy(false); }
  }
  function submit(event: FormEvent<HTMLFormElement>, work: (data: FormData, form: HTMLFormElement) => Promise<void>) {
    event.preventDefault(); const form = event.currentTarget, data = new FormData(form);
    void action(async () => { try { await work(data, form); } finally { form.querySelectorAll<HTMLInputElement>('input[type="password"]').forEach((input) => { input.value = ''; }); } });
  }
  const closeEditor = () => { setEditing(null); setCreating(false); setChosen({}); };
  if (!allowed) return <Page><Alert variant="error">{label('forbidden')}</Alert></Page>;
  // One credential warnings read for the listed profiles, prepared once for the rows.
  const warnings = warningBatch(profiles?.data.map((item) => item.id));
  const nameFor = (role: StaffRoleRecord) => role.displayName || profiles?.data.find((profile) => profile.userId === role.userId)?.displayName || label('unknownAccount');
  return <Page>
    <PageHeader className="print:hidden" title={label('title')} actions={<Button variant="outline" disabled={busy}
      onClick={() => void action(async () => { closeEditor(); setRevoking(null); })}>{label('reload')}</Button>}/>
    {!(creating || editing || uncertain) && <Notice message={message}/>}
    <PageSection title={label('invite')} className="print:space-y-0"><div className="space-y-4 rounded-xl border border-border bg-card p-4 sm:p-6">
      <form className="print:hidden" onSubmit={(event) => submit(event, async (data) => {
        setInvitationUrl(''); const request = { email: value(data, 'email'), role: value(data, 'role') as AssignableStaffRole };
        const email = value(data, 'delivery') === 'email';
        if (uncertain && email) inviteSend.resend();
        const result = await services.invite(email ? { ...request, delivery: 'email', sendGeneration: inviteSend.generation(request) } : { ...request, delivery: 'print' });
        if (result.delivery === 'email') inviteSend.settle(result);
        if (result.delivery === 'print') setInvitationUrl(result.invitationUrl);
      })}><fieldset disabled={busy} className="grid gap-3 sm:grid-cols-2 sm:items-end lg:grid-cols-[2fr_1fr_1.5fr_auto]">
        <Field text={label('email')} className="sm:col-span-2 lg:col-span-1"><Input name="email" type="email" required autoComplete="email"/></Field><RoleSelect/>
        <Field text={label('delivery')}><Select name="delivery" defaultValue="print"><option value="print">{label('printLink')}</option><option value="email">{label('sendEmail')}</option></Select></Field>
        <Button type="submit">{label(uncertain ? 'sendAgain' : 'invite')}</Button></fieldset></form>
      {uncertain && <Alert>{label('sendUncertain')}</Alert>}
      {invitationUrl && <div className="space-y-3 border-t border-border pt-4">
        <Field text={label('invitationUrl')}><Textarea className="break-all font-mono text-sm" rows={4} readOnly value={invitationUrl} onFocus={(event) => event.currentTarget.select()}/></Field>
        <p className="text-sm">{label('printHelp')}</p>
        <div className="grid grid-cols-2 gap-2 sm:flex print:hidden"><Button onClick={() => window.print()}>{label('print')}</Button><Button variant="outline" onClick={() => setInvitationUrl('')}>{label('dismiss')}</Button></div>
      </div>}
    </div></PageSection>
    <PageSection className="print:hidden" title={label('profiles')} actions={<Button variant="outline" disabled={busy} onClick={() => { setMessage(''); setEditing(null); setCreating(true); }}>{label('addProfile')}</Button>}>
      <div role="search" aria-label={label('filters')} className="grid gap-3 sm:grid-cols-3">
        <Field text={label('search')}><Input name="search" type="search" value={search} onChange={(event) => setSearch(event.target.value)}/></Field></div>
      {!profiles ? searching && <LoadingState label={label('loading')}/> : profiles.data.length === 0
        ? <EmptyState title={label(profiles.asked.search ? 'empty' : 'noProfiles')} description={label(profiles.asked.search ? 'emptyHelp' : 'noProfilesHelp')}/>
        : <StackedList>{profiles.data.map((profile) => <StackedItem key={profile.id} className="flex-row items-center justify-between gap-3">
          <div className="min-w-0"><p className="font-medium">{profile.displayName}</p>
            <p className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">{profile.rank}{profile.isPublic && <Badge tone="muted">{label('public')}</Badge>}
              <StaffCredentialWarnings staffProfileId={profile.id} batch={warnings}/></p></div>
          <Button variant="outline" disabled={busy} aria-label={label('edit') + ' ' + profile.displayName} onClick={() => { setMessage(''); setEditing(profile); setCreating(false); }}>{label('edit')}</Button>
        </StackedItem>)}</StackedList>}
      {profiles && <Pager offset={profiles.asked.offset} total={profiles.pagination.total} limit={25} disabled={busy || searching} onChange={(offset) => setFilter((current) => ({ ...current, offset }))} previousLabel={label('previous')} nextLabel={label('next')}/>}
    </PageSection>
    {(creating || editing) && <Dialog title={label(creating ? 'addProfile' : 'editProfile')} description={editing?.displayName} closeLabel={label('closeDialog')} dismissible={!busy} onClose={closeEditor}>
      <form key={editing?.id ?? 'new'} className="space-y-4" onSubmit={(event) => submit(event, async (data, form) => {
        const photoInput = form.elements.namedItem('photo');
        const file = photoInput instanceof HTMLInputElement ? photoInput.files?.[0] : undefined;
        const photo = file instanceof File && file.size > 0 ? await resizeStaffPhoto(file) : null;
        const input = { displayName: value(data, 'displayName'), bio: value(data, 'bio') || null, rank: value(data, 'rank') || null, ...(data.has('removePhoto') ? { photoKey: null } : {}), memberId: value(data, 'memberId') || null, userId: value(data, 'userId') || null, isPublic: data.has('isPublic') };
        const saved = editing ? await services.updateProfile(editing.id, { ...input, ...(moves.choice && { credentials: moves.choice }), revision: editing.revision }) : await services.createProfile(input);
        // A link to a member made or undone changes which credential types apply to both.
        if ((editing?.memberId ?? null) !== saved.memberId) refreshCredentials(cache);
        // Keep the saved identity/revision if the separate storage request fails, so retrying cannot create a duplicate.
        setEditing(saved); setCreating(false);
        if (photo) await services.uploadPhoto(saved.id, saved.revision, photo);
        closeEditor();
      })}>
        <Notice message={message}/>
        <fieldset disabled={busy} className="grid gap-4 sm:grid-cols-2">
          <Field text={label('displayName')} className="sm:col-span-2"><Input name="displayName" defaultValue={editing?.displayName} required/></Field>
          <Field text={label('bio')} className="sm:col-span-2"><Textarea name="bio" defaultValue={editing?.bio ?? ''}/></Field>
          <Field text={label('rank')} className="sm:col-span-2"><Input name="rank" defaultValue={editing?.rank ?? ''}/></Field>
          <PersonPicker name="memberId" kind="member" initialId={editing?.memberId ?? ''} services={services} onChange={(id) => setChosen((links) => ({ ...links, memberId: id || null }))}/>
          <PersonPicker name="userId" kind="staff" initialId={editing?.userId ?? ''} services={services} onChange={(id) => setChosen((links) => ({ ...links, userId: id || null }))}/>
          {editing?.photoKey && <img className="size-24 rounded-lg object-cover" src={'/api/staff/profiles/' + encodeURIComponent(editing.id) + '/photo'} alt={editing.displayName}/>}
          <div className="space-y-2 sm:col-span-2"><Field text={label('photo')}><Input name="photo" type="file" accept="image/jpeg,image/png,image/webp" className="py-2"/></Field>
            <p className="text-sm text-muted-foreground">{label('photoHelp')}</p>
            {editing?.photoKey && <CheckboxField name="removePhoto" label={label('removePhoto')}/>}</div>
          <CheckboxField className="sm:col-span-2" name="isPublic" defaultChecked={editing?.isPublic} label={label('public')}/>
        </fieldset>
        {notes !== 'checking' && notes.map((message) => <Alert key={message}>{label(message)}</Alert>)}
        <CredentialMovePicker moves={moves} disabled={busy}/>
        <div className="flex flex-col gap-2 sm:flex-row"><Button type="submit" disabled={busy || notes === 'checking' || !moves.ready}>{label('save')}</Button><Button variant="outline" disabled={busy} onClick={closeEditor}>{label('cancel')}</Button></div>
      </form>
      {editing && ProfileSection && <div className="mt-6"><ProfileSection staffProfileId={editing.id}/></div>}
    </Dialog>}
    <PageSection className="print:hidden">
      <div className="flex items-center gap-1"><h2 className="text-lg font-semibold">{label('access')}</h2>
        <HelpTip label={label('access')}>{label('accessMore')}</HelpTip></div>
      <p className="text-sm text-muted-foreground">{label('accessHelp')}</p>
      <form onSubmit={(event) => submit(event, async (data) => {
        if (!grantUserId) return;
        await services.grantRole(grantUserId, value(data, 'role') as AssignableStaffRole);
        setGrantUserId(''); setGrantPicker((key) => key + 1);
      })}
        className="rounded-xl border border-border bg-card p-4 sm:p-6"><fieldset disabled={busy} className="min-w-0 space-y-3">
        <PersonPicker key={grantPicker} name="userId" kind="account" services={services} onChange={setGrantUserId}/>
        <div className="flex flex-col gap-3 sm:flex-row sm:items-end"><div className="sm:w-64"><RoleSelect/></div><Button type="submit" disabled={!grantUserId}>{label('grantRole')}</Button></div></fieldset></form>
      {roles.length > 0 && <StackedList>{roles.map((role) => <StackedItem key={role.id} className="gap-3">
        <h3 className="flex flex-wrap items-center gap-2 font-semibold"><span>{nameFor(role)}</span><Badge>{label(role.role)}</Badge></h3>
        {role.role !== 'owner' && (role.role !== 'admin' || actorRoles.includes('owner')) && <><form key={role.revision} onSubmit={(event) => submit(event, (data) => services.changeRole(role.id, value(data, 'role') as AssignableStaffRole, role.revision))}>
          <fieldset disabled={busy} className="flex flex-col gap-2 sm:flex-row sm:items-end"><div className="sm:w-56"><RoleSelect initial={role.role}/></div><Button type="submit" variant="outline">{label('changeRole')}</Button></fieldset></form>
          {revoking !== role.id ? <Button variant="outline" className="self-start" disabled={busy} onClick={() => setRevoking(role.id)}>{label('revoke')}</Button>
            : <div role="group" aria-label={label('revoke')} className="space-y-2 rounded-lg border border-destructive/40 bg-destructive/5 p-3"><p className="text-sm">{label('revokeConfirm')}</p>
              <div className="grid grid-cols-2 gap-2 sm:flex"><Button variant="destructive" disabled={busy} onClick={() => void action(async () => { await services.revokeRole(role.id, role.revision); setRevoking(null); })}>{label('confirmRevoke')}</Button>
                <Button variant="outline" onClick={() => setRevoking(null)}>{label('cancel')}</Button></div></div>}</>}
        {passwordEnabled && canResetStaffPassword(actorRoles, role.role) && <form onSubmit={(event) => submit(event, (data) => services.resetPassword(role.userId, String(data.get('password') ?? '')))} className="space-y-1">
          <fieldset disabled={busy} className="flex flex-col gap-2 sm:flex-row sm:items-end"><Field text={label('newPassword')} className="flex-1"><Input name="password" type="password" minLength={12} maxLength={128} required autoComplete="new-password"/></Field>
            <Button type="submit" variant="outline">{label('resetPassword')}</Button></fieldset><p className="text-sm text-muted-foreground">{label('resetHelp')}</p></form>}
      </StackedItem>)}</StackedList>}
      <Pager offset={roleOffset} total={totalRoles} limit={25} disabled={busy || readingRoles} onChange={setRoleOffset} previousLabel={label('previous')} nextLabel={label('next')}/>
    </PageSection>
  </Page>;
}
