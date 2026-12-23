// SPDX-License-Identifier: AGPL-3.0-only
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { canStaff, listedLanguage, type StaffRole } from '@plaingym/shared';
import * as c from '@plaingym/shared/contracts';
import { useBootstrap } from '../../app/context.js';
import { ApiError } from '../../lib/api.js';
import { createRegistries } from '../../lib/registries.js';
import { t } from '../../lib/i18n.js';
import { calendarDateLabel } from '../../lib/instant.js';
import { formatCount } from '../../lib/count.js';
import { localDate } from '@plaingym/shared/time';
import { Badge } from '../../components/ui/table.js';
import { birthdayAge, memberAge } from './birthday.js';
import { cn } from '../../lib/utils.js';
import { Alert, useRevealed } from '../../components/ui/alert.js';
import { Button } from '../../components/ui/button.js';
import { scrollCurrentTab, Tab, tabListClass } from '../../components/ui/tabs.js';
import { Input } from '../../components/ui/input.js';
import { Label } from '../../components/ui/label.js';
import { Page, PageHeader } from '../../components/ui/page.js';
import { CheckboxField, Select, Textarea } from '../../components/ui/select.js';
import { Dialog, DialogCancel } from '../../components/ui/dialog.js';
import { ErrorState, LoadingState } from '../../components/ui/states.js';
import { memberRequest, resizeMemberPhoto } from './api.js';
import { ErrorMessage, MemberReadNotice, Panel, StatusBadge, text, useDraft, useMemberSave } from './common.js';
import { MemberForm } from './member-form.js';
import { HouseholdDetails } from './households.js';
import { MemberTabActivity } from './tab-activity.js';
import { samePhoneAs, StaffSmsConsent } from './sms-consent.js';
import { AnnouncementOptOut } from './announcement-opt-out.js';
import { StaffLeaderboardChoices } from './leaderboard.js';
import { defaultLanguageLabel, languageName, useGymLanguage } from '../account/language.js';
import { MemberCredentialWarnings, refreshCredentials } from '../credentials/warning-badge.js';
import { credentialClient, credentialKeys } from '../credentials/api.js';

function tabFromHash() {
  try { return decodeURIComponent(window.location.hash.slice(1)) || undefined; } catch { return undefined; }
}

/** Calls a tab's `listed` hook in a component of its own, so the hooks called never depend on which tabs are permitted. */
function ListedProbe({ id, useListed, report }: { id: string; useListed: () => boolean; report(id: string, listed: boolean): void }) {
  const listed = useListed();
  useEffect(() => { report(id, listed); }, [id, listed, report]);
  return null;
}
export function MemberTabs({ memberId, roles, enabledModules, overview, registries = createRegistries() }: { memberId: string; roles: readonly StaffRole[]; enabledModules: ReadonlySet<string>; overview?: ReactNode; registries?: ReturnType<typeof createRegistries> }) {
  // A tab with a `listed` hook shows once the hook says so; until then it stays out, so nothing appears and then vanishes.
  const [listed, setListed] = useState<ReadonlySet<string>>(() => new Set());
  const report = useCallback((id: string, shown: boolean) => setListed((current) => {
    if (current.has(id) === shown) return current;
    const next = new Set(current);
    if (shown) next.add(id); else next.delete(id);
    return next;
  }), []);
  const permitted = registries.memberTabs.forModules(enabledModules).filter((entry) => entry.enabled && entry.permission.kind === 'staff' && canStaff(roles, entry.permission.capability));
  const probes = permitted.flatMap((entry) => entry.listed ? [<ListedProbe key={entry.id} id={entry.id} useListed={entry.listed} report={report}/>] : []);
  const entries = [...(overview ? [{ id: 'memberTabs.profile', labelKey: 'members/members:profile', component: () => null }] : []),
    ...permitted.filter((entry) => !entry.listed || listed.has(entry.id))];
  // A link may name the tab to open (`#memberTabs.portal-access`), such as the dashboard's confirmation shortlist.
  const [activeId, setActive] = useState<string | undefined>(tabFromHash);
  useEffect(() => {
    // Other in-page anchors, such as the skip link, keep the open tab.
    const followHash = () => { const id = tabFromHash(); if (id?.startsWith('memberTabs.')) setActive(id); };
    window.addEventListener('hashchange', followHash);
    return () => window.removeEventListener('hashchange', followHash);
  }, []);
  const active = entries.some((entry) => entry.id === activeId) ? activeId : entries[0]?.id;
  // Below the desktop breakpoint the tabs are one row that scrolls inside its own box. The open tab (a link's, say) is
  // scrolled into that box, without moving the page; a tab listed later can push it out again.
  const strip = useRef<HTMLDivElement>(null), shownTabs = entries.map((entry) => entry.id).join(' ');
  useLayoutEffect(() => { scrollCurrentTab(strip.current); }, [active, shownTabs]);
  if (!entries.length) return probes.length ? <>{probes}</> : null;
  return <div className="space-y-4">{probes}<div ref={strip} role="tablist" aria-label={text('profileTabs')} className={cn(tabListClass, '-mx-1 overflow-x-auto px-1 pt-1 lg:flex-wrap')}>{entries.map((entry) => <Tab key={entry.id} current={active === entry.id} role="tab" id={'tab-' + entry.id} aria-controls={'panel-' + entry.id} aria-selected={active === entry.id} className="shrink-0 whitespace-nowrap" onClick={() => setActive(entry.id)}>{t(entry.labelKey)}</Tab>)}</div>
    {entries.map((entry) => { const Component = entry.component; return <section role="tabpanel" id={'panel-' + entry.id} aria-labelledby={'tab-' + entry.id} hidden={active !== entry.id} key={entry.id} className="min-w-0"><MemberTabActivity value={active === entry.id}>{entry.id === 'memberTabs.profile' ? overview : <Component memberId={memberId}/>}</MemberTabActivity></section>; })}</div>;
}
export function MemberProfile({ memberId }: { memberId: string }) {
  const bootstrap = useBootstrap();
  if (bootstrap.isPending) return <Page><LoadingState label={text('loading')}/></Page>;
  if (bootstrap.isError && !bootstrap.data) return <Page><ErrorState message={text('loadFailed')} onRetry={() => void bootstrap.refetch()}/></Page>;
  if (!bootstrap.data.session || !canStaff(bootstrap.data.session.roles, 'members.read')) return <Page><Alert variant="error">{text('noAccess')}</Alert></Page>;
  // Keyed by member, so switching profiles never carries one member's drafts to another.
  return <Profile key={memberId} memberId={memberId} gymId={bootstrap.data.gym.id} timezone={bootstrap.data.gym.timezone} roles={bootstrap.data.session.roles} enabledModules={new Set(bootstrap.data.gym.enabledModules)}/>;
}
function Profile({ memberId, gymId, timezone, roles, enabledModules }: { memberId: string; gymId: string; timezone: string; roles: readonly StaffRole[]; enabledModules: ReadonlySet<string> }) {
  const client = useQueryClient();
  // The gym's today, for the member's age and the birthday mark.
  const today = localDate(new Date(), timezone);
  const query = useQuery({ queryKey: ['members', gymId, memberId], queryFn: ({ signal }) => memberRequest(c.memberResponseSchema, `/api/members/${memberId}`, 'GET', undefined, signal) });
  const member = query.data?.data, manage = canStaff(roles, 'members.manage'), householdId = member?.householdId;
  // The same cached read HouseholdDetails shows, so the member's panel can say when the number is also the billing phone.
  const household = useQuery({ queryKey: ['members', gymId, 'household', householdId], enabled: manage && !!householdId,
    queryFn: ({ signal }) => memberRequest(c.householdResponseSchema, `/api/households/${householdId}`, 'GET', undefined, signal) });
  // Set when the member's read after a save failed: the screen shows the member from before it. It clears when those reads work again.
  const [unread, setUnread] = useState(false);
  const readFailed = () => [['members', gymId, memberId], ['members', gymId, 'household', householdId]].some((key) => client.getQueryState(key)?.status === 'error');
  useEffect(() => { if (!query.isError && !household.isError) setUnread(false); }, [query.isError, household.isError]);
  const reread = async () => { await client.invalidateQueries({ queryKey: ['members', gymId] }); setUnread(readFailed()); };
  const [justErased, setJustErased] = useState(false);
  // The destructive sections close the Profile tab, below everything else; an erased member has no tabs, so they follow the header.
  const dataSection = member && (canStaff(roles, 'members.delete') || (!member.anonymizedAt && canStaff(roles, 'members.anonymize'))) &&
    <section aria-label={text('memberData')} className="space-y-4 border-t border-destructive/30 pt-6">
      <h2 className="text-lg font-semibold">{text('memberData')}</h2>
      {!member.anonymizedAt && canStaff(roles, 'members.anonymize') && <Anonymize gymId={gymId} member={member} onErased={() => setJustErased(true)}/>}
      {canStaff(roles, 'members.delete') && <DeleteMember gymId={gymId} member={member}/>}
    </section>;
  return <MemberReadNotice.Provider value={() => setUnread(readFailed())}><Page>
    <Link to="/admin/members" className="-my-2 inline-flex min-h-11 items-center gap-1 text-sm font-medium underline underline-offset-4"><span aria-hidden="true">‹</span>{text('backToMembers')}</Link>
    {query.isPending ? <LoadingState label={text('loading')}/> : !query.data ? <ErrorState message={text('loadFailed')} onRetry={() => void query.refetch()}/> : member && <>
      <PageHeader title={`${member.firstName} ${member.lastName}`} description={member.anonymizedAt ? undefined : <span className="flex flex-wrap items-center gap-1"><StatusBadge status={member.status}/>
        <BirthdayMark dateOfBirth={member.dateOfBirth} today={today}/><MemberCredentialWarnings memberId={member.id}/></span>}
        actions={<Button variant="outline" onClick={() => void client.invalidateQueries({ queryKey: ['members', gymId] })}>{text('refresh')}</Button>}/>
      {unread && <ErrorState title={text('savedUnread')} message={text('savedUnreadHelp')} onRetry={() => void reread()}/>}
      {member.anonymizedAt && <Alert>{text('anonymized')}</Alert>}
      {member.anonymizedAt && canStaff(roles, 'portal_access.manage') && <ErasedLoginNotice householdId={member.householdId} memberId={member.id} erasedAt={member.anonymizedAt} justErased={justErased}/>}
      <MemberTabs memberId={memberId} roles={roles} enabledModules={enabledModules} overview={!member.anonymizedAt && <div className="space-y-6"><div className="grid items-start gap-6 lg:grid-cols-2"><div className="min-w-0 space-y-6">
        <Panel title={text('profile')}>{manage ? <MemberForm member={member} householdId={member.householdId}/> : <>
          <dl className="grid gap-3 sm:grid-cols-2">{(['status', 'email', 'phone', 'dateOfBirth'] as const).map((field) => <div key={field} className="min-w-0"><dt className="text-sm text-muted-foreground">{text(field)}</dt>
            <dd>{field === 'status' ? text('status.' + member.status) : field === 'dateOfBirth' && member.dateOfBirth ? <BirthDate dateOfBirth={member.dateOfBirth} today={today}/> : member[field] || '—'}</dd></div>)}<MemberLanguage language={member.language ?? null} fallback={member.leadLanguage ?? null}/></dl>
          <h3 className="font-medium">{text('emergencyContacts')}</h3>
          {member.emergencyContacts.length ? <ul className="space-y-2">{member.emergencyContacts.map((contact, index) => <li key={index} className="rounded-lg border border-border p-3">
            <p className="font-medium">{contact.name}{contact.relationship && <span className="font-normal text-muted-foreground"> · {contact.relationship}</span>}</p>
            <p className="text-sm">{contact.phone}{contact.email && ' · ' + contact.email}</p></li>)}</ul>
            : <p className="text-sm text-muted-foreground">{text('noContacts')}</p>}
        </>}</Panel>
        <AnnouncementOptOut member={member} manage={manage}/>
        {manage && <StaffSmsConsent record={member} samePhone={samePhoneAs(member, household.data?.data, { other: 'household' })}/>}
        {manage && <StaffLeaderboardChoices member={member}/>}
        <Photo member={member} manage={manage}/><MemberTags gymId={gymId} memberId={memberId} manage={canStaff(roles, 'tags.manage')}/>
      </div><div className="min-w-0 space-y-6">{manage && <HouseholdDetails key={member.householdId} gymId={gymId} householdId={member.householdId} member={member} pricing={canStaff(roles, 'plans.manage')}/>}
        <StaffNotes gymId={gymId} memberId={memberId} manage={manage}/>
        {canStaff(roles, 'medical.read') && <MedicalNotes gymId={gymId} memberId={memberId} manage={manage}/>}
      </div></div>{dataSection}</div>}/>
      {member.anonymizedAt && dataSection}
    </>}
  </Page></MemberReadNotice.Provider>;
}
const portalAccessHash = '#memberTabs.portal-access';
/**
 * An erasure removes the logins that name the erased member, and every login with the household's last member. A payer
 * login that names nobody stays while others remain, and may be the erased person's: joining online makes one. Names and
 * addresses can't settle whose it is, so nothing is removed for staff: they are told to look. One made after the erasure
 * is left out: it is usually the payer's who was invited again (`docs/security-model.md` has the exception). Keyed under
 * the Portal access tab's reads, so removing the login or naming its user there updates this.
 */
function ErasedLoginNotice({ householdId, memberId, erasedAt, justErased }: { householdId: string; memberId: string; erasedAt: string; justErased: boolean }) {
  const query = useQuery({ queryKey: ['portal-access', householdId, 'erased', memberId], staleTime: 0,
    queryFn: ({ signal }) => memberRequest(c.householdUserListResponseSchema, `/api/households/${householdId}/users?limit=100`, 'GET', undefined, signal) });
  const remains = !!query.data?.data.some((login) => login.scope === 'payer' && !login.memberId && Date.parse(login.createdAt) <= Date.parse(erasedAt));
  // Erasing is at the foot of a long profile, so the notice is then brought into view. A later visit keeps its place and focus.
  const ref = useRevealed<HTMLDivElement>(justErased && remains);
  if (!query.data) return query.isError ? <ErrorState message={text('erasedLoginUnread')} retryBusy={query.isFetching} onRetry={() => void query.refetch()}/> : null;
  // The tabs follow the address's hash, which doesn't change when it already names this one.
  const reopen = () => { if (window.location.hash === portalAccessHash) window.dispatchEvent(new HashChangeEvent('hashchange')); };
  return remains ? <Alert ref={ref} tabIndex={-1} variant="warning" className="space-y-3"><p>{text('erasedLoginRemains')}</p>
    <Button asChild variant="outline" className="w-full sm:w-auto"><a href={portalAccessHash} onClick={reopen}>{text('openPortalAccess')}</a></Button></Alert> : null;
}
/**
 * The member's own language among their details, in its own name; one who saved none follows the gym's, or the one their
 * lead chose on a public form (`fallback`). A tag no pack has reads as the gym's default, which their messages go out in,
 * and a saved one still outranks the lead's.
 */
function MemberLanguage({ language, fallback }: { language: string | null; fallback: string | null }) {
  const { gymLanguage } = useGymLanguage(), own = listedLanguage(language);
  return <div className="min-w-0"><dt className="text-sm text-muted-foreground">{t('shell/language:label')}</dt>
    <dd>{own ? <span lang={own}>{languageName(own)}</span>
      : defaultLanguageLabel(gymLanguage, language ? null : listedLanguage(fallback))}</dd></div>;
}
function Photo({ member, manage }: { member: c.Member; manage: boolean }) {
  const state = useMemberSave();
  return <Panel title={text('photo')}>{member.photoKey ? <img className="size-40 rounded-lg object-cover" src={`/api/members/${member.id}/photo?revision=${member.revision}`} alt={text('photo')}/>
    : <p className="text-sm text-muted-foreground">{text('noPhoto')}</p>}
    {manage && <div className="space-y-3"><Label className="grid gap-2">{text('uploadPhoto')}<Input type="file" accept="image/jpeg,image/png,image/webp" className="py-2" disabled={state.busy} onChange={(event) => {
      const file = event.target.files?.[0]; if (file) void state.save(async () => memberRequest(c.memberResponseSchema, `/api/members/${member.id}/photo`, 'POST', { revision: member.revision, contentType: 'image/jpeg', base64: await resizeMemberPhoto(file) }));
      event.target.value = '';
    }}/></Label>{member.photoKey && <Button variant="outline" disabled={state.busy} onClick={() => void state.save(() => memberRequest(c.memberResponseSchema, `/api/members/${member.id}`, 'PATCH', { revision: member.revision, photoKey: null }))}>{text('removePhoto')}</Button>}</div>}
    <ErrorMessage error={state.error}/>
  </Panel>;
}
function MedicalNotes({ gymId, memberId, manage }: { gymId: string; memberId: string; manage: boolean }) {
  const query = useQuery({ queryKey: ['members', gymId, memberId, 'medical'], queryFn: ({ signal }) => memberRequest(c.memberMedicalNotesResponseSchema, `/api/members/${memberId}/medical-notes`, 'GET', undefined, signal) });
  return <Panel title={text('medicalNotes')}><ErrorMessage error={query.error}/>{query.isPending && <LoadingState label={text('loading')}/>}{query.data && <MedicalForm notes={query.data.data} manage={manage}/>}</Panel>;
}
function MedicalForm({ notes, manage }: { notes: c.MemberMedicalNotes; manage: boolean }) {
  const draft = useDraft({ medicalNotes: notes.medicalNotes ?? '' }), state = useMemberSave(), value = draft.values.medicalNotes;
  if (!manage) return value ? <p className="whitespace-pre-wrap">{value}</p> : <p className="text-sm text-muted-foreground">{text('noMedicalNotes')}</p>;
  return <form className="space-y-3" onSubmit={(event) => { event.preventDefault(); void state.save(async () => {
    const { medicalNotes } = draft.changes();
    if (medicalNotes === undefined) return;
    await memberRequest(c.memberMedicalNotesResponseSchema, `/api/members/${notes.id}/medical-notes`, 'PATCH', c.updateMemberMedicalNotesRequestSchema.parse({ revision: notes.revision, medicalNotes: medicalNotes || null }));
  }, draft.reset); }}>
    <Label className="grid gap-2">{text('medicalNotes')}<Textarea className="min-h-32" value={value} onChange={(event) => draft.set('medicalNotes', event.target.value)}/></Label>
    <Button type="submit" className="w-full sm:w-auto" disabled={state.busy}>{text('save')}</Button><ErrorMessage error={state.error}/></form>;
}
/** The birth date with the age beside it, in completed years on the gym's today. */
function BirthDate({ dateOfBirth, today }: { dateOfBirth: string; today: string }) {
  const age = memberAge(dateOfBirth, today);
  return <>{calendarDateLabel(dateOfBirth)}{age !== null && <span className="text-muted-foreground"> · {t('members/members:age', { count: age, age: formatCount(age) })}</span>}</>;
}
/** A small mark beside the member's status on their birthday (the gym's today). */
function BirthdayMark({ dateOfBirth, today }: { dateOfBirth: string | null; today: string }) {
  const age = birthdayAge(dateOfBirth, today);
  return age === null ? null : <Badge tone="success" className="shrink-0">{t('members/members:birthdayTurns', { count: age, age: formatCount(age) })}</Badge>;
}
/**
 * Staff-only notes: every staff role reads them, member editors change them. A coach or front desk user is refused the
 * ones on their own member, and the panel says why instead of showing an error.
 */
function StaffNotes({ gymId, memberId, manage }: { gymId: string; memberId: string; manage: boolean }) {
  const query = useQuery({ queryKey: ['members', gymId, memberId, 'staff-notes'], queryFn: ({ signal }) => memberRequest(c.memberStaffNotesResponseSchema, `/api/members/${memberId}/staff-notes`, 'GET', undefined, signal) });
  if (query.error instanceof ApiError && query.error.reason.includes('own_staff_notes')) return <Panel title={text('staffNotes')}><p className="text-sm text-muted-foreground">{text('staffNotesOwn')}</p></Panel>;
  return <Panel title={text('staffNotes')}><p className="text-sm text-muted-foreground">{text('staffNotesHelp')}</p><ErrorMessage error={query.error}/>
    {query.isPending && <LoadingState label={text('loading')}/>}{query.data && <StaffNotesForm notes={query.data.data} manage={manage}/>}</Panel>;
}
function StaffNotesForm({ notes, manage }: { notes: c.MemberStaffNotes; manage: boolean }) {
  const draft = useDraft({ staffNotes: notes.staffNotes ?? '' }), state = useMemberSave(), value = draft.values.staffNotes, hintId = useId();
  if (!manage) return value ? <p className="whitespace-pre-wrap">{value}</p> : <p className="text-sm text-muted-foreground">{text('noStaffNotes')}</p>;
  return <form className="space-y-3" onSubmit={(event) => { event.preventDefault(); void state.save(async () => {
    const { staffNotes } = draft.changes();
    if (staffNotes === undefined) return;
    await memberRequest(c.memberStaffNotesResponseSchema, `/api/members/${notes.id}/staff-notes`, 'PATCH', c.updateMemberStaffNotesRequestSchema.parse({ revision: notes.revision, staffNotes: staffNotes || null }));
  }, draft.reset); }}>
    <Label className="grid gap-2">{text('staffNotes')}<Textarea className="min-h-32" maxLength={c.STAFF_NOTES_MAX_LENGTH} aria-describedby={hintId} value={value} onChange={(event) => draft.set('staffNotes', event.target.value)}/></Label>
    <p id={hintId} className="text-sm text-muted-foreground">{t('members/members:staffNotesLimit', { count: formatCount(c.STAFF_NOTES_MAX_LENGTH) })}</p>
    <Button type="submit" className="w-full sm:w-auto" disabled={state.busy}>{text('save')}</Button><ErrorMessage error={state.error}/></form>;
}
function MemberTags({ gymId, memberId, manage }: { gymId: string; memberId: string; manage: boolean }) {
  const assigned = useQuery({ queryKey: ['members', gymId, memberId, 'tags'], queryFn: ({ signal }) => memberRequest(c.memberAssignedTagsResponseSchema, `/api/members/${memberId}/tags`, 'GET', undefined, signal) });
  const available = useQuery({ queryKey: ['members', gymId, 'tags'], enabled: manage, queryFn: ({ signal }) => memberRequest(c.memberTagListResponseSchema, '/api/member-tags?limit=100', 'GET', undefined, signal) });
  const state = useMemberSave(), [tagId, setTag] = useState('');
  const choices = available.data?.data.filter((tag) => !assigned.data?.data.some((entry) => entry.id === tag.id)) ?? [];
  return <Panel title={text('tags')}><ErrorMessage error={assigned.error || state.error}/>
    {assigned.data?.data.length === 0 && <p className="text-sm text-muted-foreground">{text('noTags')}</p>}
    <ul className="flex flex-wrap gap-2">{assigned.data?.data.map((tag) => <li key={tag.id} className={cn('flex min-h-11 items-center gap-2 rounded-full border border-border pl-3', !manage && 'pr-3')}>
      <span aria-hidden="true" className="size-3 rounded-full border border-border" style={{ backgroundColor: tag.color ?? undefined }}/>{tag.name}
      {manage && <Button variant="ghost" size="icon" className="rounded-full" aria-label={text('removeTag') + ' ' + tag.name} disabled={state.busy}
        onClick={() => void state.save(() => memberRequest(c.membersContracts.removeTag.response, `/api/members/${memberId}/tags/${tag.id}`, 'DELETE'))}><span aria-hidden="true">×</span></Button>}</li>)}</ul>
    {manage && <form className="flex flex-col gap-2 sm:flex-row sm:items-end" onSubmit={(event) => { event.preventDefault(); void state.save(() => memberRequest(c.memberTagLinkResponseSchema, `/api/members/${memberId}/tags`, 'POST', c.addMemberTagRequestSchema.parse({ tagId })), () => setTag('')); }}>
      <Label className="grid flex-1 gap-2">{text('tags')}<Select value={tagId} onChange={(event) => setTag(event.target.value)} required><option value="">{text('chooseTag')}</option>{choices.map((tag) => <option key={tag.id} value={tag.id}>{tag.name}</option>)}</Select></Label>
      <Button type="submit" disabled={state.busy || !tagId}>{text('addTag')}</Button></form>}
  </Panel>;
}
function Anonymize({ gymId, member, onErased }: { gymId: string; member: c.Member; onErased: () => void }) {
  const [confirmedFor, setConfirmedFor] = useState<boolean | null>(null), state = useMemberSave(), client = useQueryClient();
  // Credential records go with the member, so the warning names them once the gym has a type (archived ones count).
  const types = useQuery({ queryKey: credentialKeys.types(gymId, true), retry: false, staleTime: 60_000,
    queryFn: ({ signal }) => credentialClient.types(true, signal) });
  const hasTypes = (types.data?.length ?? 0) > 0;
  // Until that read answers, the warning can't say whether credentials go too, so erasing waits for it.
  const unread = !types.isSuccess || (types.isFetching && !types.isFetchedAfterMount);
  // The tick holds for the wording it was given under: a first type appearing on a later read asks again.
  const confirmed = confirmedFor === hasTypes;
  // An erased member holds no credentials: every cached warning of theirs, and of a coach linked to them, goes.
  // The erasure removes portal logins too, which the Portal access tab, mounted beside this one, has already read.
  const anonymize = async () => { await memberRequest(c.memberResponseSchema, `/api/members/${member.id}/anonymize`, 'POST', { revision: member.revision }); onErased(); refreshCredentials(client, gymId);
    void client.invalidateQueries({ queryKey: ['portal-access', member.householdId] }); };
  return <Panel title={text('anonymize')}><p className="text-sm">{text('anonymizeWarning')}{hasTypes && ' ' + text('anonymizeWarningCredentials')}</p>{types.isError && <ErrorState message={text('anonymizeTypesFailed')} retryBusy={types.isFetching} onRetry={() => void types.refetch()}/>}
    <CheckboxField label={text(hasTypes ? 'confirmAnonymizeCredentials' : 'confirmAnonymize')} checked={confirmed} disabled={unread} onChange={(event) => setConfirmedFor(event.target.checked ? hasTypes : null)}/>
    <Button variant="outline" className="w-full border-destructive text-destructive sm:w-auto" disabled={unread || !confirmed || state.busy} onClick={() => void state.save(anonymize)}>{text('anonymize')}</Button><ErrorMessage error={state.error}/></Panel>;
}
/** Compares names the way a person types them: case, and spaces between or around words, don't matter. */
const folded = (name: string) => name.trim().replace(/\s+/g, ' ').toLocaleLowerCase();
const sameName = (left: string, right: string) => folded(left) === folded(right);
function DeleteMember({ gymId, member }: { gymId: string; member: c.Member }) {
  const [open, setOpen] = useState(false);
  return <Panel title={text('deleteMember')}><p className="text-sm">{text('deleteMemberWarning')}</p>
    <Button variant="outline" className="w-full border-destructive text-destructive sm:w-auto" onClick={() => setOpen(true)}>{text('deleteMember')}</Button>
    {open && <DeleteMemberDialog gymId={gymId} member={member} onClose={() => setOpen(false)}/>}</Panel>;
}
function DeleteMemberDialog({ gymId, member, onClose }: { gymId: string; member: c.Member; onClose: () => void }) {
  const name = `${member.firstName} ${member.lastName}`, [typed, setTyped] = useState(''), state = useMemberSave();
  const navigate = useNavigate(), client = useQueryClient(), matches = sameName(typed, name);
  return <Dialog title={text('deleteMemberTitle')} closeLabel={text('closeDialog')} onClose={onClose} dismissible={!state.busy}>
    <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); if (matches) void state.save(async () => {
      await memberRequest(c.membersContracts.deleteMember.response, `/api/members/${member.id}`, 'DELETE', { revision: member.revision });
      // The profile is gone: leave it first, so no mounted observer asks for it again, then drop it before the list reloads.
      await navigate({ to: '/admin/members' });
      client.removeQueries({ queryKey: ['members', gymId, member.id] });
      refreshCredentials(client, gymId);
    }); }}>
      <p className="text-sm">{text('deleteMemberWarning')}</p>
      <Label className="grid gap-2">{t('members/members:deleteMemberConfirm', { name })}<Input value={typed} autoComplete="off" onChange={(event) => setTyped(event.target.value)}/></Label>
      <ErrorMessage error={state.error}/>
      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <DialogCancel variant="outline" disabled={state.busy}>{text('cancel')}</DialogCancel>
        <Button type="submit" variant="destructive" disabled={!matches || state.busy}>{text('deleteMember')}</Button>
      </div>
    </form>
  </Dialog>;
}
