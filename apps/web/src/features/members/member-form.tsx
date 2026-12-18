// SPDX-License-Identifier: AGPL-3.0-only
import { useId, useRef, useState, type FormEvent } from 'react';
import * as c from '@plaingym/shared/contracts';
import { localDate } from '@plaingym/shared/time';
import { Button } from '../../components/ui/button.js';
import { HelpTip } from '../../components/ui/help-tip.js';
import { Input } from '../../components/ui/input.js';
import { Label } from '../../components/ui/label.js';
import { Legend } from '../../components/ui/legend.js';
import { PhoneInput } from '../../components/ui/phone-input.js';
import { useBootstrap } from '../../app/context.js';
import { t } from '../../lib/i18n.js';
import { CheckboxField, Select } from '../../components/ui/select.js';
import { memberRequest } from './api.js';
import { LanguageSelect } from '../account/language.js';
import { ErrorMessage, Field, text, useDraft, useMemberSave } from './common.js';
import { memberAge } from './birthday.js';
import { formatCount } from '../../lib/count.js';

export function MemberForm({ member, householdId, onSaved }: { member?: c.Member; householdId: string; onSaved?: (member: c.Member) => void }) {
  const statusId = useId();
  const dateOfBirthId = useId();
  const dateOfBirthErrorId = useId();
  const dateOfBirthInput = useRef<HTMLInputElement>(null);
  const [birthDateRefused, setBirthDateRefused] = useState(false);
  const draft = useDraft({ firstName: member?.firstName ?? '', lastName: member?.lastName ?? '', email: member?.email ?? '',
    phone: member?.phone ?? '', dateOfBirth: member?.dateOfBirth ?? '', status: member?.status ?? ('prospect' as c.MemberStatus),
    emailOptOut: member?.emailOptOut ?? false, emergencyContacts: member?.emergencyContacts ?? ([] as c.EmergencyContact[]),
    // Empty follows the gym's language.
    language: member?.language ?? '' });
  const state = useMemberSave(), { values, set } = draft, contacts = values.emergencyContacts;
  const gym = useBootstrap().data?.gym, country = gym?.country;
  // The age on the gym's today, beside the birth date being edited.
  const age = gym ? memberAge(values.dateOfBirth, localDate(new Date(), gym.timezone)) : null;
  // Counts resets, so the phone field drops a country chosen with no number even when the reset leaves its value unchanged.
  const [resets, setResets] = useState(0);
  function submit(event: FormEvent) {
    event.preventDefault();
    // Only a date this save would send: a stored date before 1900 or after the gym's today stays while other fields are edited.
    const born = values.dateOfBirth;
    if (born && born !== member?.dateOfBirth && (!c.birthDateSchema.safeParse(born).success || (gym && born > localDate(new Date(), gym.timezone)))) {
      setBirthDateRefused(true); dateOfBirthInput.current?.focus();
      return;
    }
    void state.save(async () => {
      // Empty text inputs clear optional fields.
      const changed = member ? draft.changes() : values;
      if (member && !Object.keys(changed).length) return;
      const { email, phone, dateOfBirth, language, ...rest } = changed;
      const fields = { ...rest, ...(email === undefined ? {} : { email: email || null }), ...(phone === undefined ? {} : { phone: phone || null }),
        ...(dateOfBirth === undefined ? {} : { dateOfBirth: dateOfBirth || null }),
        // A new member follows the gym's language; staff set another on the member's page.
        ...(member && language !== undefined ? { language: language || null } : {}) };
      const result = member ? await memberRequest(c.memberResponseSchema, `/api/members/${member.id}`, 'PATCH', c.updateMemberRequestSchema.parse({ ...fields, revision: member.revision }))
        : await memberRequest(c.memberResponseSchema, '/api/members', 'POST', c.createMemberRequestSchema.parse({ ...fields, householdId }));
      onSaved?.(result.data);
    }, () => { draft.reset(); setResets((count) => count + 1); });
  }
  return <form className="space-y-4" onSubmit={submit}><ErrorMessage error={state.error}/>
    <div className="grid gap-3 sm:grid-cols-2"><Field name="firstName" value={values.firstName} onChange={(value) => set('firstName', value)} required/><Field name="lastName" value={values.lastName} onChange={(value) => set('lastName', value)} required/>
      <div className="min-w-0 sm:col-span-2"><Field name="email" type="email" value={values.email} onChange={(value) => set('email', value)}/></div><div className="min-w-0 sm:col-span-2"><PhoneInput id="member-phone" label={text('phone')} value={values.phone} onChange={(value) => set('phone', value)} defaultCountry={country}
        resetKey={resets} {...(country ? {} : { hint: t('shell/phone:noGymCountry') })}/></div>
      <div className="min-w-0 space-y-2"><div className="flex items-center gap-1"><Label htmlFor={dateOfBirthId}>{text('dateOfBirth')}</Label>
        <HelpTip label={text('dateOfBirth')}>{text('dateOfBirthHint')}</HelpTip></div>
        <Input id={dateOfBirthId} type="date" ref={dateOfBirthInput} aria-invalid={birthDateRefused || undefined}
          aria-describedby={birthDateRefused ? dateOfBirthErrorId : undefined} value={values.dateOfBirth}
          onChange={(event) => { setBirthDateRefused(false); set('dateOfBirth', event.target.value); }}/>
        {birthDateRefused && <p id={dateOfBirthErrorId} role="alert" className="text-sm font-semibold text-destructive">{text('dateOfBirthRefused')}</p>}
        {!birthDateRefused && age !== null && <p className="text-sm text-muted-foreground">{t('members/members:age', { count: age, age: formatCount(age) })}</p>}</div>
      <div className="min-w-0 space-y-2"><div className="flex items-center gap-1"><Label htmlFor={statusId}>{text('status')}</Label>
        <HelpTip label={text('status')}>{text('statusHelp')}</HelpTip></div>
        <Select id={statusId} value={values.status} onChange={(event) => set('status', c.memberStatusSchema.parse(event.target.value))}>{c.memberStatusSchema.options.map((value) => <option key={value} value={value}>{text('status.' + value)}</option>)}</Select></div>
      {member && <LanguageSelect label={t('shell/language:label')} value={values.language || null} fallback={member.leadLanguage ?? null} onChange={(language) => set('language', language ?? '')}/>}
    </div><CheckboxField label={text('emailOptOut')} checked={values.emailOptOut} onChange={(event) => set('emailOptOut', event.target.checked)}/>
    <fieldset className="min-w-0 space-y-3"><Legend>{text('emergencyContacts')}</Legend>{contacts.map((contact, index) => {
      const change = (key: keyof c.EmergencyContact, value: string) => set('emergencyContacts', contacts.map((entry, position) => position === index ? { ...entry, [key]: value || (key === 'name' || key === 'phone' ? '' : null) } : entry));
      return <div key={index} className="grid gap-3 rounded-lg border border-border p-3 sm:grid-cols-2">{(['name', 'relationship', 'phone', 'email'] as const).map((key) => <Field key={key} name={'contact.' + key} value={contact[key] ?? ''} required={key === 'name' || key === 'phone'} type={key === 'email' ? 'email' : 'text'} onChange={(value) => change(key, value)}/>)}<Button type="button" variant="outline" className="sm:col-span-2 sm:justify-self-start" onClick={() => set('emergencyContacts', contacts.filter((_, position) => position !== index))}>{text('removeContact')}</Button></div>;
    })}<Button type="button" variant="outline" className="w-full sm:w-auto" onClick={() => set('emergencyContacts', [...contacts, { name: '', phone: '', email: null, relationship: null }])}>{text('addContact')}</Button></fieldset>
    <Button type="submit" className="w-full sm:w-auto" disabled={state.busy}>{text(member ? 'save' : 'createMember')}</Button>
  </form>;
}
