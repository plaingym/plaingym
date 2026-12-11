// SPDX-License-Identifier: AGPL-3.0-only
// A credential type's promotion and coaching requirements, each off by default, with the class tags coaching covers.
import { useId, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import * as c from '@plaingym/shared/contracts';
import { Alert } from '../../../components/ui/alert.js';
import { Button } from '../../../components/ui/button.js';
import { Label } from '../../../components/ui/label.js';
import { CheckboxField, Select } from '../../../components/ui/select.js';
import { ApiError } from '../../../lib/api.js';
import { memberRequest } from '../../members/api.js';
import type { CredentialTypeOptionProps } from '../options.js';
import { requirementsText as text } from '../requirements.js';

export const order = 50;

/** Every class tag of the gym, a page at a time. */
async function readTags(signal?: AbortSignal): Promise<c.ClassTag[]> {
  const tags: c.ClassTag[] = [];
  for (let offset = 0; ; ) {
    const page = await memberRequest(c.classTagListResponseSchema, `/api/schedule/tags?limit=100&offset=${offset}`, 'GET', undefined, signal);
    tags.push(...page.data); offset += page.data.length;
    if (!page.data.length || offset >= page.pagination.total) return tags;
  }
}

export default function RequirementsOption({ type: given, saved }: CredentialTypeOptionProps) {
  // The type a save returned, until the reloaded types catch up, so a second save sends the new revision.
  const [returned, setReturned] = useState<c.CredentialType | null>(null);
  const type = returned && returned.id === given.id && returned.revision > given.revision ? returned : given;
  const [promotion, setPromotion] = useState(type.requiredForPromotion);
  const [coach, setCoach] = useState(type.requiredToCoach), [tagIds, setTagIds] = useState<readonly string[]>(type.classTagIds);
  const [busy, setBusy] = useState(false), [notice, setNotice] = useState<{ kind: 'status' | 'alert'; text: string } | null>(null);
  const coachId = useId(), tagsId = useId();
  const holdsMembers = type.holders !== 'staff', holdsStaff = type.holders !== 'members';
  const tags = useQuery({ queryKey: ['credentials', 'class-tags'], queryFn: ({ signal }) => readTags(signal), enabled: holdsStaff && coach === 'tags' });
  // A tag deleted since the type was read drops out once the gym's tags are known.
  const chosen = coach === 'tags' ? tagIds.filter(id => !tags.data || tags.data.some(tag => tag.id === id)) : [];
  const unchanged = promotion === type.requiredForPromotion && coach === type.requiredToCoach
    && [...chosen].sort().join() === [...(type.requiredToCoach === 'tags' ? type.classTagIds : [])].sort().join();
  async function save() {
    if (coach === 'tags' && !chosen.length) { setNotice({ kind: 'alert', text: text('tagsRequired') }); return; }
    setBusy(true); setNotice(null);
    try {
      const response = await memberRequest(c.credentialTypeResponseSchema, `/api/credentials/types/${encodeURIComponent(type.id)}/requirements`, 'PUT',
        c.credentialTypeRequirementsRequestSchema.parse({ revision: type.revision, requiredForPromotion: promotion, requiredToCoach: coach, classTagIds: chosen }));
      setReturned(response.data);
      setNotice({ kind: 'status', text: text('saved') });
      saved();
    } catch (error) {
      setNotice({ kind: 'alert', text: text(error instanceof ApiError && error.status === 409 ? 'conflict' : 'failed') });
    } finally { setBusy(false); }
  }
  const change = (apply: () => void) => { apply(); setNotice(null); };
  return <fieldset className="min-w-0 space-y-3">
    <legend className="font-semibold">{text('option')}</legend>
    {holdsMembers ? <div className="space-y-1">
      <CheckboxField checked={promotion} disabled={busy} onChange={event => change(() => setPromotion(event.target.checked))} label={text('promotion')}/>
      <p className="text-sm text-muted-foreground">{text('promotionHelp')}</p>
    </div> : <p className="text-sm text-muted-foreground">{text('promotionNeedsMembers')}</p>}
    {holdsStaff ? <div className="space-y-2">
      <Label htmlFor={coachId}>{text('coach')}</Label>
      <Select id={coachId} value={coach} disabled={busy} className="sm:max-w-sm"
        onChange={event => change(() => setCoach(c.credentialCoachRequirementSchema.parse(event.target.value)))}>
        <option value="off">{text('coachOff')}</option>
        <option value="all">{text('coachAll')}</option>
        <option value="tags">{text('coachTags')}</option>
      </Select>
      <p className="text-sm text-muted-foreground">{text('coachHelp')}</p>
      {coach === 'tags' && <fieldset aria-labelledby={tagsId} className="min-w-0 space-y-1">
        <p id={tagsId} className="text-sm font-medium">{text('tags')}</p>
        {tags.data && !tags.data.length && <p className="text-sm text-muted-foreground">{text('noTags')}</p>}
        {tags.isError && <Alert variant="error">{text('failed')}</Alert>}
        <div className="grid gap-x-4 sm:grid-cols-2">{tags.data?.map(tag => <CheckboxField key={tag.id} label={tag.name} disabled={busy}
          checked={tagIds.includes(tag.id)} onChange={event => change(() => setTagIds(event.target.checked ? [...tagIds, tag.id] : tagIds.filter(id => id !== tag.id)))}/>)}</div>
      </fieldset>}
    </div> : <p className="text-sm text-muted-foreground">{text('coachNeedsStaff')}</p>}
    {type.restricted && <p className="text-sm text-muted-foreground">{text('restrictedHelp')}</p>}
    {notice?.kind === 'alert' && <Alert variant="error" focusOnReveal role="alert">{notice.text}</Alert>}
    {notice?.kind === 'status' && <p role="status" className="text-sm">{notice.text}</p>}
    <Button type="button" variant="outline" disabled={busy || unchanged} onClick={() => void save()}>{text('save')}</Button>
  </fieldset>;
}
