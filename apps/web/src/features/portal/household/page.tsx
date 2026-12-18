// SPDX-License-Identifier: AGPL-3.0-only
import { calendarDateLabel as date } from '../../../lib/instant.js';
import { PortalRecovery } from './recovery.js';
import { useEffect, useRef, useState, type ComponentProps, type FormEvent, type ReactNode } from 'react';
import { useDraft } from '../../../lib/use-draft.js';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { birthDateSchema, portalContracts as contracts, portalLeaderboardContracts, type PortalContext, type PortalEmergencyContact, type PortalHousehold, type PortalMember } from '@plaingym/shared/contracts';
import { useBootstrap } from '../../../app/context.js';
import { t } from '../../../lib/i18n.js';
import { cn } from '../../../lib/utils.js';
import { Button } from '../../../components/ui/button.js';
import { Alert } from '../../../components/ui/alert.js';
import { Dialog, DialogCancel } from '../../../components/ui/dialog.js';
import { Disclosure, disclosureClasses } from '../../../components/ui/disclosure.js';
import { ChevronDownIcon } from '../../../components/ui/icons.js';
import { Input } from '../../../components/ui/input.js';
import { Label } from '../../../components/ui/label.js';
import { PhoneInput } from '../../../components/ui/phone-input.js';
import { Card } from '../../../components/ui/card.js';
import { Page, PageHeader, PageSection } from '../../../components/ui/page.js';
import { Badge, StackedItem, StackedList } from '../../../components/ui/table.js';
import { EmptyState, ErrorState, LoadingState } from '../../../components/ui/states.js';
import { conflict, gymToday, knownMinor, usePortalContext, usePortalScope, type PortalScope } from './api.js';
import { samePhoneAs, SmsConsentControls, type SamePhone } from '../../members/sms-consent.js';
import { LeaderboardChoices } from '../../members/leaderboard.js';
import { useGymLanguage } from '../../account/language.js';
import { MemberLanguage } from './language.js';
import { resizeMemberPhoto } from '../../members/api.js';
import { useDemoSandbox } from '../../demo/notice.js';
import { ApiError } from '../../../lib/api.js';
import { portalSend } from '../shell/sends.js';

const text = (key: string, values?: Record<string, string | number>) => t('portal/household:' + key, values);

/** Reads the open household once; everything below is keyed by it and checks each answer was for it. */
export function PortalHousehold() {
  const scope = usePortalScope(), context = usePortalContext(scope);
  if (!context.data) return context.isPending || scope.settling ? <LoadingState /> : <ErrorState onRetry={() => void context.refetch()} />;
  return <PortalHouseholdPage key={JSON.stringify(scope.key)} context={context.data} scope={scope} />;
}
function PortalHouseholdPage({ context, scope }: { context: PortalContext; scope: PortalScope }) {
  const bootstrap = useBootstrap(), cache = useQueryClient(), { ready, own } = scope, payer = context.role === 'payer';
  const gymName = bootstrap.data?.gym.name ?? '', leaderboardOn = bootstrap.data?.gym.leaderboardEnabled === true;
  const { switcher } = useGymLanguage();
  const [editingId, setEditingId] = useState<string | null>(null), [saved, setSaved] = useState<'saved' | 'unchanged' | null>(null);
  // One pending flag per member, shared by their consent controls and editor. The ref guards
  // handlers before React Query publishes the new pending state.
  const [pendingMembers, setPendingMembers] = useState<ReadonlySet<string>>(() => new Set());
  const pendingMembersRef = useRef(new Set<string>());
  function startMemberAction(memberId: string) {
    if (pendingMembersRef.current.has(memberId)) return false;
    pendingMembersRef.current.add(memberId);
    setPendingMembers(current => new Set(current).add(memberId));
    return true;
  }
  function finishMemberAction(memberId: string) {
    pendingMembersRef.current.delete(memberId);
    setPendingMembers(current => {
      if (!current.has(memberId)) return current;
      const next = new Set(current); next.delete(memberId);
      return next;
    });
  }
  const household = useQuery({ queryKey: [...scope.key, 'household', 'details'], enabled: ready && payer, queryFn: async () => own(await scope.call(contracts.household)).data });
  const members = useQuery({ queryKey: [...scope.key, 'household', 'members'], enabled: ready, queryFn: async () => payer
    ? own(await scope.call(contracts.members, undefined, {}, { limit: 100, offset: 0 })).data
    : [own(await scope.call(contracts.profile, undefined, { memberId: context.memberId! })).data] });
  // The editor follows its member's latest read so a save uses the current revision.
  const editing = editingId ? members.data?.find(member => member.id === editingId) : undefined;
  useEffect(() => {
    if (editingId && members.data && !editing) setEditingId(null);
  }, [editingId, members.data, editing]);
  const timezone = bootstrap.data?.gym.timezone ?? 'UTC', today = gymToday(timezone);
  const editable = (member: PortalMember) => payer && (member.id === context.memberId || knownMinor(member.dateOfBirth, today));
  /** Saves one leaderboard switch for a member, then reads the household again. */
  async function changeLeaderboard(member: PortalMember, contract: typeof portalLeaderboardContracts[keyof typeof portalLeaderboardContracts], input: unknown) {
    if (!startMemberAction(member.id)) return;
    try {
      own(await scope.call(contract, input, { memberId: member.id }));
      await cache.invalidateQueries({ queryKey: [...scope.key, 'household'] });
    } finally { finishMemberAction(member.id); }
  }
  return <Page className="max-w-3xl"><PortalRecovery moving={scope.moving}>
    <PageHeader title={text(payer ? 'title' : 'profileTitle')} description={text(payer ? 'description' : 'profileDescription')} />
    {/* A failed refetch keeps its data, so the form and its draft stay. */}
    {payer && (household.data ? <HouseholdForm key={household.data.id} household={household.data} scope={scope} gymName={gymName}
      timezone={timezone} samePhone={householdSamePhone(household.data, members.data)} saved={saved} setSaved={setSaved} refetch={() => household.refetch({ throwOnError: true })} />
      : household.isPending || scope.settling ? <LoadingState /> : <ErrorState onRetry={() => void household.refetch()} />)}
    <PageSection title={text(payer ? 'members' : 'profile')}>
      {members.isPending || (!members.data && scope.settling) ? <LoadingState /> : !members.data && <ErrorState onRetry={() => void members.refetch()} />}
      {members.data?.length === 0 && <EmptyState title={text('noMembers')} />}
      {!!members.data?.length && <StackedList>{members.data.map(member => {
        const pending = pendingMembers.has(member.id), self = member.id === context.memberId, name = `${member.firstName} ${member.lastName}`;
        const role = self ? (payer ? 'role_payer' : 'role_you') : knownMinor(member.dateOfBirth, today) ? 'role_child' : member.dateOfBirth ? 'role_adult' : 'role_member';
        // A phone shows each person as their name and role, the one action and their SMS consent (consent text is never
        // in a closed disclosure), and the rest behind a disclosure.
        return <StackedItem key={member.id} className="gap-3">
          <div className="flex items-center gap-3">
            {member.photoKey && <img className="size-12 shrink-0 rounded-full object-cover" alt={text('photoAlt', { name })} src={`/api/portal/members/${member.id}/photo?revision=${member.revision}`} />}
            <div className="min-w-0 flex-1">
              <p className="font-semibold">{name}</p>
              <p className="text-sm text-muted-foreground">{text(role)}</p>
            </div>
            <Badge className="shrink-0" tone={member.status === 'active' ? 'success' : 'muted'}>{text('status_' + member.status)}</Badge>
          </div>
          {payer && !self && member.dateOfBirth === null && <p className="text-sm text-muted-foreground">{text('smsNeedsBirthDate', { name })}</p>}
          {editable(member) && <Button variant="outline" className="w-full sm:w-auto sm:self-start" disabled={pending} onClick={() => setEditingId(member.id)}>{text('edit')}</Button>}
          {(self || editable(member)) && <SmsConsentControls sms={member.sms} gymName={gymName} disabled={pending}
            timezone={timezone} samePhone={samePhoneAs(member, household.data, { other: 'household' })}
            onChange={async (kind, consent) => {
              if (!startMemberAction(member.id)) return;
              try {
                own(await scope.call(contracts.changeMemberSmsConsent, { kind, consent, revision: member.revision }, { memberId: member.id }));
                await cache.invalidateQueries({ queryKey: [...scope.key, 'household'] });
              } finally { finishMemberAction(member.id); }
            }}/>}
          <PersonDetails name={name} startOpen={members.data.length === 1} pending={pending}>
            {member.dateOfBirth && <p className="text-sm text-muted-foreground">{text('born', { date: date(member.dateOfBirth) })}</p>}
            {(member.email || member.phone) && <p className="break-all text-sm">{[member.email, member.phone].filter(Boolean).join(' · ')}</p>}
            <MemberPhoto member={member} scope={scope} self={self} pending={pending}
              start={() => startMemberAction(member.id)} finish={() => finishMemberAction(member.id)} />
            {member.emergencyContacts.length > 0 && <div className="text-sm"><p className="font-medium">{text('contacts')}</p>
              <ul className="space-y-1">{member.emergencyContacts.map((item, index) => <li key={index}>{item.name}
                {item.relationship && <span className="text-muted-foreground"> · {item.relationship}</span>} · {item.phone}{item.email && ` · ${item.email}`}</li>)}</ul></div>}
            <Memberships memberId={member.id} scope={scope} />
            {/* An adult decides their own choices, the payer each child's; another adult's show without switches. Offered only while the gym shows its leaderboard. */}
            {leaderboardOn && <LeaderboardChoices hidden={member.leaderboardHidden ?? false} showPhoto={member.leaderboardPhoto ?? false}
              readOnly={member.manageable !== true} disabled={pending} name={self ? undefined : name}
              onHiddenChange={hidden => changeLeaderboard(member, portalLeaderboardContracts.changeMemberHidden, { hidden, revision: member.revision })}
              onPhotoChange={showPhoto => changeLeaderboard(member, portalLeaderboardContracts.changeMemberPhoto, { showPhoto, revision: member.revision })}/>}
            {/* The same rule picks who sets a language: an adult their own, the payer each child's. Hidden while the gym has the switcher off. */}
            {switcher && member.manageable === true && <MemberLanguage member={member} scope={scope} self={self}
              pending={pending} start={() => startMemberAction(member.id)} finish={() => finishMemberAction(member.id)} />}
          </PersonDetails>
        </StackedItem>;
      })}</StackedList>}
      <Disclosure summary={text('editRules')}><p>{text(payer ? 'adultNote' : 'memberNote')}</p></Disclosure>
    </PageSection>
    {editing && <EditMember key={editing.id} member={editing} scope={scope} pending={pendingMembers.has(editing.id)}
      start={() => startMemberAction(editing.id)} finish={() => finishMemberAction(editing.id)} close={() => setEditingId(null)} />}
  </PortalRecovery></Page>;
}
/**
 * A person's details and choices, below their name, role and edit action. Closed by default, so a household's cards
 * stay short on a phone; open from the start when the page lists one person. It stays open while the person has a
 * save running, so the save's error never lands in a closed card.
 */
function PersonDetails({ name, startOpen, pending, children }: { name: string; startOpen: boolean; pending: boolean; children: ReactNode }) {
  // Only the first render decides, so a refetch that changes the list never closes what a person opened.
  const [open] = useState(startOpen);
  return <details className={disclosureClasses.root} open={open || undefined}>
    <summary className={disclosureClasses.summary} aria-label={text('detailsFor', { name })} onClick={event => {
      if (pending && (event.currentTarget.parentElement as HTMLDetailsElement).open) event.preventDefault();
    }}>
      <ChevronDownIcon className={disclosureClasses.icon} />{text('details')}</summary>
    <div className="space-y-3 pt-1">{children}</div>
  </details>;
}
type PhotoStatus = 'photoSaved' | 'photoRemoved' | 'photoInvalid' | 'photoChanged' | 'photoFailed';
/** Thrown in place of the resize's own error, so a file the browser can't read isn't mistaken for a failed request. */
const unreadablePhoto = new Error('Unreadable photo');
/**
 * For a member this login decides for (an adult themselves, the payer each child), the controls to choose or remove
 * their photo; a child's own login reads who manages theirs. The demo shows the control disabled; the server refuses there too.
 */
function MemberPhoto({ member, scope, self, pending, start, finish }: {
  member: PortalMember; scope: PortalScope; self: boolean; pending: boolean; start(): boolean; finish(): void;
}) {
  const cache = useQueryClient(), demo = useDemoSandbox();
  const [status, setStatus] = useState<PhotoStatus | null>(null);
  const name = `${member.firstName} ${member.lastName}`, manageable = member.manageable === true;
  // The photo itself shows beside the name, at the top of the person's card.
  if (!manageable && !(self && member.photoKey)) return null;
  async function change(action: () => Promise<unknown>, done: PhotoStatus) {
    if (!start()) return;
    setStatus(null);
    try {
      await portalSend(cache, action);
      await cache.invalidateQueries({ queryKey: [...scope.key, 'household'] });
      setStatus(done);
    } catch (error) {
      // A file the browser can't resize, or one the server refuses, is the file's fault; anything else (offline, a server error) may pass on retry.
      setStatus(conflict(error) ? 'photoChanged' : error === unreadablePhoto || error instanceof ApiError && error.status === 400 ? 'photoInvalid' : 'photoFailed');
    } finally { finish(); }
  }
  const disabled = pending || demo;
  return <div className="space-y-2">
    {manageable && (member.photoKey ? <Button variant="outline" className="w-full sm:w-auto" disabled={disabled}
      onClick={() => void change(async () => scope.own(await scope.call(contracts.removeMemberPhoto, { revision: member.revision }, { memberId: member.id })), 'photoRemoved')}>
      {text(self ? 'photoRemove' : 'photoRemoveFor', { name })}</Button>
      : <p className="text-sm text-muted-foreground">{text('photoNone')}</p>)}
    {manageable && <Label className="grid min-w-0 gap-2">{text(self ? 'photoUpload' : 'photoUploadFor', { name })}
      <Input type="file" accept="image/jpeg,image/png,image/webp" className="min-w-0 py-2" disabled={disabled} onChange={event => {
        const file = event.target.files?.[0];
        event.target.value = '';
        if (file) void change(async () => scope.own(await scope.call(contracts.uploadMemberPhoto,
          { revision: member.revision, contentType: 'image/jpeg', base64: await resizeMemberPhoto(file).catch(() => { throw unreadablePhoto; }) }, { memberId: member.id })), 'photoSaved');
      }} /></Label>}
    {manageable && <p className="text-sm text-muted-foreground">{text(demo ? 'photoDemo' : 'photoHint')}</p>}
    {!manageable && self && <p className="text-sm text-muted-foreground">{text('photoChildNote')}</p>}
    {status && (status === 'photoSaved' || status === 'photoRemoved' ? <Alert role="status">{text(status)}</Alert>
      : <Alert variant="error" role="alert">{text(status)}</Alert>)}
  </div>;
}
/** Memberships are shown for reference; the gym makes every membership change. */
function Memberships({ memberId, scope }: { memberId: string; scope: PortalScope }) {
  const [open, setOpen] = useState(false);
  const rows = useQuery({ queryKey: [...scope.key, 'household', 'memberships', memberId], enabled: open,
    queryFn: async () => scope.own(await scope.call(contracts.memberships, undefined, { memberId }, { limit: 50, offset: 0 })).data });
  return <div className="space-y-2">
    <Button variant="ghost" className="px-0" aria-expanded={open} onClick={() => setOpen(!open)}>{text(open ? 'hideMemberships' : 'showMemberships')}</Button>
    {open && (rows.isPending || (!rows.data && scope.settling) ? <LoadingState /> : !rows.data ? <ErrorState onRetry={() => void rows.refetch()} />
      : rows.data.length === 0 ? <p className="text-sm text-muted-foreground">{text('noMemberships')}</p>
      : <ul className="space-y-1 text-sm">{rows.data.map(row => <li key={row.id} className="rounded-lg bg-muted/50 p-3">
        <span className="font-medium">{text('interval_' + row.interval)}</span> · {text('membershipStatus_' + row.status)}
        <span className="block text-muted-foreground">{text('started', { date: date(row.startsOn) })}
          {['active', 'trial'].includes(row.status) && ` · ${text('nextDue', { date: date(row.nextDueOn) })}`}</span></li>)}</ul>)}
    {open && <p className="text-sm text-muted-foreground">{text('membershipNote')}</p>}
  </div>;
}
const addressFields = ['line1', 'line2', 'city', 'region', 'postalCode', 'countryCode'] as const;
const normalizeAddress = (address: PortalHousehold['address']) => Object.fromEntries(addressFields
  .map(field => [field, field === 'countryCode' ? address[field]?.trim().toUpperCase() : address[field]?.trim()])
  .filter(([, value]) => value)) as PortalHousehold['address'];
const normalizedPhone = (phone: PortalHousehold['phone']) => phone?.trim() || null;
const householdContact = ({ name, email, phone, address }: PortalHousehold) => ({ name, email, phone, address });
const normalizeHousehold = (value: ReturnType<typeof householdContact>) => ({
  name: value.name.trim(), email: value.email?.trim() || null, phone: normalizedPhone(value.phone), address: normalizeAddress(value.address),
});
/** The billing phone's panel names the first listed member whose own phone is the same number. */
function householdSamePhone(household: PortalHousehold, members: readonly PortalMember[] | undefined) {
  const member = members?.find(item => samePhoneAs(household, item, { other: 'member' }));
  return member && samePhoneAs(household, member, { other: 'member', name: `${member.firstName} ${member.lastName}` });
}
function HouseholdForm({ household, scope, gymName, timezone, samePhone, saved, setSaved, refetch }: {
  household: PortalHousehold; scope: PortalScope; gymName: string; timezone: string; samePhone: SamePhone | undefined; saved: 'saved' | 'unchanged' | null;
  setSaved(value: 'saved' | 'unchanged' | null): void; refetch(): Promise<unknown>;
}) {
  const cache = useQueryClient();
  const draft = useDraft(householdContact(household), normalizeHousehold);
  const country = useBootstrap().data?.gym.country;
  const [resets, setResets] = useState(0);
  const phoneInputs = useRef(0), phoneInputsAtSubmit = useRef(0);
  const phoneChanged = normalizedPhone(draft.values.phone) !== normalizedPhone(household.phone);
  const refreshHousehold = () => cache.invalidateQueries({ queryKey: [...scope.key, 'household'] });
  // The ref guards handlers before React Query publishes the new pending state.
  const actionPending = useRef(false);
  const finishAction = () => { actionPending.current = false; };
  const save = useMutation({ mutationFn: async () => {
    const changes = draft.changes();
    if (!Object.keys(changes).length) return null;
    const { data } = scope.own(await scope.call(contracts.updateHousehold, { ...changes, revision: household.revision }));
    return { changes, data };
  }, onSuccess: async result => {
    if (result) {
      await refreshHousehold();
      const refetched = cache.getQueryState<PortalHousehold>([...scope.key, 'household', 'details']);
      // A failed refetch falls back to the saved household, so retained edits rebase on the new revision once it loads.
      draft.reconcileSaved(result.changes, householdContact(refetched?.status === 'success' && refetched.data ? refetched.data : result.data));
    } else draft.reset();
    if (phoneInputs.current === phoneInputsAtSubmit.current) setResets(count => count + 1);
    setSaved(result ? 'saved' : 'unchanged');
  }, onSettled: finishAction });
  const discard = useMutation({
    mutationFn: refetch,
    onSuccess: () => { draft.reset(); setResets(count => count + 1); save.reset(); },
    onSettled: finishAction,
  });
  const changeConsent = useMutation({
    mutationFn: async (consent: boolean) => {
      scope.own(await scope.call(contracts.changeHouseholdSmsConsent, { consent, revision: household.revision }));
      await refreshHousehold();
    },
    onSettled: finishAction,
  });
  const busy = save.isPending || discard.isPending || changeConsent.isPending;
  const hasConflict = save.isError && conflict(save.error);
  function startAction() {
    if (busy || actionPending.current) return false;
    actionPending.current = true;
    return true;
  }
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!startAction()) return;
    setSaved(null);
    discard.reset();
    phoneInputsAtSubmit.current = phoneInputs.current;
    save.mutate();
  }
  return <><Card className="p-4 sm:p-6"><form className="space-y-4" onSubmit={submit} aria-labelledby="household-contact">
    <h2 id="household-contact" className="text-lg font-semibold">{text('contactTitle')}</h2>
    {save.isError && <Alert variant="error" focusOnReveal role="alert">
      <p>{text(hasConflict ? 'contactConflict' : 'failed')}</p>
      {hasConflict && discard.isError && <p>{text('failed')}</p>}
      {hasConflict && <Button type="button" variant="outline" disabled={busy} onClick={() => {
        if (startAction()) discard.mutate();
      }}>{text('discardEdits')}</Button>}
    </Alert>}
    {saved && <Alert role="status">{text(saved)}</Alert>}
    <div className="grid gap-4 sm:grid-cols-2">
      <Field name="name" label={text('householdName')} value={draft.values.name} onChange={event => draft.set('name', event.target.value)} required />
      <Field name="email" label={text('email')} value={draft.values.email ?? ''} onChange={event => draft.set('email', event.target.value)} type="email" autoComplete="email" />
      {/* The phone field is two controls tall, so it takes a row of its own rather than leaving a gap beside it. */}
      <div className="min-w-0 sm:col-span-2"><PhoneInput id="household-phone" label={text('phone')} value={draft.values.phone ?? ''} onChange={value => { phoneInputs.current += 1; draft.set('phone', value); }} defaultCountry={country} resetKey={resets} /></div>
      {addressFields.map(field => <Field key={field} name={field} label={text('address_' + field)} value={draft.values.address[field] ?? ''}
        onChange={event => draft.set('address', { ...draft.values.address, [field]: event.target.value })}
        // A two-letter code gets a short field on a row of its own.
        {...(field === 'countryCode' ? { maxLength: 2, pattern: '[A-Za-z]{2}', autoCapitalize: 'characters', wrapperClassName: 'sm:col-span-2', className: 'w-24 uppercase' } : {})} />)}
    </div>
    <p className="text-sm text-muted-foreground">{text('billingNote')}</p>
    <Button type="submit" disabled={busy}>{text('save')}</Button>
  </form></Card>
    <SmsConsentControls sms={household.sms} gymName={gymName} disabled={busy} timezone={timezone} samePhone={samePhone} {...(phoneChanged ? { grantBlockedHint: text('savePhoneBeforeConsent') } : {})}
      onChange={async (_kind, consent) => {
        if (startAction()) await changeConsent.mutateAsync(consent);
      }}/>
  </>;
}
function Field({ name, label, value, prefix = 'household', wrapperClassName, ...props }: { name: string; label: string; value: string; prefix?: string; wrapperClassName?: string }
  & Omit<ComponentProps<typeof Input>, 'name' | 'value' | 'defaultValue' | 'prefix'>) {
  return <div className={cn('min-w-0', wrapperClassName)}><Label htmlFor={`${prefix}-${name}`}>{label}</Label><Input id={`${prefix}-${name}`} name={name} value={value} {...props} /></div>;
}
function EditMember({ member, scope, close, pending, start, finish }: {
  member: PortalMember; scope: PortalScope; close(): void; pending: boolean; start(): boolean; finish(): void;
}) {
  const cache = useQueryClient();
  const gym = useBootstrap().data?.gym, country = gym?.country;
  const draft = useDraft({ firstName: member.firstName, lastName: member.lastName, email: member.email,
    phone: member.phone, dateOfBirth: member.dateOfBirth, emergencyContacts: member.emergencyContacts }, value => ({
    firstName: value.firstName.trim(), lastName: value.lastName.trim(), email: value.email?.trim() || null,
    phone: value.phone?.trim() || null, dateOfBirth: value.dateOfBirth || null,
    emergencyContacts: value.emergencyContacts.map(item => ({ name: item.name.trim(), relationship: item.relationship?.trim() || null,
      phone: item.phone.trim(), ...(item.email?.trim() ? { email: item.email.trim() } : {}) })),
  }));
  const { emergencyContacts: contacts } = draft.values;
  const setContacts = (value: PortalEmergencyContact[]) => draft.set('emergencyContacts', value);
  const [changed, setChanged] = useState(false);
  const [birthDateRefused, setBirthDateRefused] = useState(false);
  const save = useMutation({ mutationFn: async () => {
    const changes = draft.changes();
    if (!Object.keys(changes).length) return false;
    scope.own(await scope.call(contracts.updateMember, { ...changes, revision: member.revision }, { memberId: member.id }));
    return true;
  }, onSuccess: async changed => { if (changed) await cache.invalidateQueries({ queryKey: [...scope.key, 'household'] }); close(); }, onSettled: finish });
  const update = (index: number, field: keyof PortalEmergencyContact, value: string) => {
    setChanged(true); setContacts(contacts.map((item, position) => position === index ? { ...item, [field]: value } : item));
  };
  return <Dialog title={text('editTitle', { name: member.firstName })} closeLabel={text('close')} onClose={close} dismissible={!save.isPending} unsavedChanges={changed} size="wide">
    <form className="space-y-4" onChange={() => setChanged(true)} onSubmit={event => {
      event.preventDefault();
      // Only a date this save would send: a stored date before 1900 or after the gym's today stays while other fields are edited.
      const born = draft.values.dateOfBirth;
      if (born && born !== member.dateOfBirth && (!birthDateSchema.safeParse(born).success || (gym && born > gymToday(gym.timezone)))) {
        setBirthDateRefused(true); (event.currentTarget.elements.namedItem('dateOfBirth') as HTMLInputElement).focus();
        return;
      }
      if (!start()) return;
      save.mutate();
    }}>
      {save.isError && <Alert variant="error" focusOnReveal role="alert">{text(conflict(save.error) ? 'changed' : 'failed')}</Alert>}
      <div className="grid gap-4 sm:grid-cols-2">
        <Field prefix="member" name="firstName" label={text('firstName')} value={draft.values.firstName} onChange={event => draft.set('firstName', event.target.value)} required autoComplete="off" />
        <Field prefix="member" name="lastName" label={text('lastName')} value={draft.values.lastName} onChange={event => draft.set('lastName', event.target.value)} required autoComplete="off" />
        <Field prefix="member" name="email" label={text('email')} value={draft.values.email ?? ''} onChange={event => draft.set('email', event.target.value)} type="email" wrapperClassName="sm:col-span-2" />
        <div className="min-w-0 sm:col-span-2"><PhoneInput id="member-phone" label={text('phone')} value={draft.values.phone ?? ''} onChange={value => draft.set('phone', value)} defaultCountry={country} /></div>
        <div className="min-w-0 space-y-2">
          <Field prefix="member" name="dateOfBirth" label={text('dateOfBirth')} value={draft.values.dateOfBirth ?? ''} type="date" aria-invalid={birthDateRefused || undefined}
            aria-describedby={birthDateRefused ? 'member-dateOfBirth-error' : undefined} onChange={event => { setBirthDateRefused(false); draft.set('dateOfBirth', event.target.value); }} />
          {birthDateRefused && <p id="member-dateOfBirth-error" role="alert" className="text-sm font-semibold text-destructive">{text('dateOfBirthRefused')}</p>}
        </div>
      </div>
      <fieldset className="space-y-3"><legend className="font-semibold">{text('contacts')}</legend>
        {contacts.map((item, index) => <div key={index} className="grid gap-3 rounded-lg border border-border p-3 sm:grid-cols-2">
          {(['name', 'relationship', 'phone', 'email'] as const).map(field => <div key={field} className="min-w-0">
            <Label htmlFor={`contact-${index}-${field}`}>{text('contact_' + field)}</Label>
            <Input id={`contact-${index}-${field}`} type={field === 'email' ? 'email' : field === 'phone' ? 'tel' : 'text'} required={field === 'name' || field === 'phone'}
              value={item[field] ?? ''} onChange={event => update(index, field, event.target.value)} />
          </div>)}
          <Button type="button" variant="outline" className="sm:col-span-2 sm:justify-self-start" onClick={() => { setChanged(true); setContacts(contacts.filter((_, position) => position !== index)); }}>{text('removeContact')}</Button>
        </div>)}
        <Button type="button" variant="outline" onClick={() => { setChanged(true); setContacts([...contacts, { name: '', relationship: '', phone: '' }]); }}>{text('addContact')}</Button>
      </fieldset>
      <div className="flex flex-wrap gap-3"><Button type="submit" disabled={save.isPending || pending}>{text('save')}</Button>
        <DialogCancel variant="outline" disabled={save.isPending}>{text('close')}</DialogCancel></div>
    </form>
  </Dialog>;
}
