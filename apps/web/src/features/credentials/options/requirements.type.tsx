// SPDX-License-Identifier: AGPL-3.0-only
// A credential type's promotion and coaching requirements, each off by default, with the class tags coaching covers.
import { useEffect, useId, useRef, useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import * as c from '@plaingym/shared/contracts';
import { Alert } from '../../../components/ui/alert.js';
import { Button } from '../../../components/ui/button.js';
import { useDialogSaved } from '../../../components/ui/dialog.js';
import { Input } from '../../../components/ui/input.js';
import { Label } from '../../../components/ui/label.js';
import { CheckboxField, Select } from '../../../components/ui/select.js';
import { ApiError } from '../../../lib/api.js';
import { memberRequest } from '../../members/api.js';
import type { CredentialTypeOptionProps } from '../options.js';
import { requirementsText as text } from '../requirements.js';
import { useTypeDraft } from '../type-draft.js';

export const order = 50;

const tagPageSize = 100;
// Typing pauses this long before the gym's tags are searched.
const searchDelayMs = 250;

function readTagPage(offset: number, search: string, signal?: AbortSignal) {
  const query = new URLSearchParams({ limit: String(tagPageSize), offset: String(offset), ...(search ? { search } : {}) });
  return memberRequest(c.classTagListResponseSchema, `/api/schedule/tags?${query.toString()}`, 'GET', undefined, signal);
}
/**
 * The first page of the gym's class tags, and as many more as it takes to name every tag in `chosen`. `complete` when that
 * is every tag the gym has; the rest are found by searching.
 */
async function readTags(chosen: readonly string[], signal?: AbortSignal) {
  const tags: c.ClassTag[] = [];
  for (;;) {
    const page = await readTagPage(tags.length, '', signal);
    tags.push(...page.data);
    const complete = !page.data.length || tags.length >= page.pagination.total;
    if (complete || chosen.every(id => tags.some(tag => tag.id === id))) return { tags, complete };
  }
}

interface Draft { promotion: boolean; coach: c.CredentialType['requiredToCoach']; tagIds: readonly string[] }
const draftOf = (type: c.CredentialType): Draft => ({ promotion: type.requiredForPromotion, coach: type.requiredToCoach, tagIds: type.classTagIds });
const tagKey = (coach: Draft['coach'], ids: readonly string[]) => coach === 'tags' ? [...ids].sort().join() : '';
const same = (left: Draft, right: Draft) => left.promotion === right.promotion && left.coach === right.coach
  && tagKey(left.coach, left.tagIds) === tagKey(right.coach, right.tagIds);

export default function RequirementsOption({ type: given, saved }: CredentialTypeOptionProps) {
  const { type, draft: { promotion, coach, tagIds }, setDraft, revision, saved: setReturned } = useTypeDraft(given, draftOf, same);
  const [busy, setBusy] = useState(false), [notice, setNotice] = useState<{ kind: 'status' | 'alert'; text: string } | null>(null);
  const coachId = useId(), tagsId = useId();
  const holdsMembers = type.holders !== 'staff', holdsStaff = type.holders !== 'members';
  const picking = holdsStaff && coach === 'tags';
  const tags = useQuery({ queryKey: ['credentials', 'class-tags', [...type.classTagIds].sort().join()],
    queryFn: ({ signal }) => readTags(type.classTagIds, signal), enabled: picking, placeholderData: keepPreviousData });
  const [term, setTerm] = useState(''), [search, setSearch] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setSearch(term.trim()), searchDelayMs);
    return () => clearTimeout(timer);
  }, [term]);
  const matches = useQuery({ queryKey: ['credentials', 'class-tags', 'search', search], enabled: picking && Boolean(search),
    queryFn: ({ signal }) => readTagPage(0, search, signal), placeholderData: keepPreviousData });
  // Tags ticked here, so one found by searching stays listed when the search changes.
  const [ticked, setTicked] = useState<readonly c.ClassTag[]>([]);
  const markSaved = useDialogSaved(), panel = useRef<HTMLFieldSetElement>(null);
  const all = tags.data?.tags ?? [];
  // While not every tag is listed, the chosen ones missing from the pages read are still chosen; a tag the gym no longer
  // has drops out once all of its tags are known.
  const chosen = coach === 'tags' ? tagIds.filter(id => !tags.data?.complete || all.some(tag => tag.id === id) || ticked.some(tag => tag.id === id)) : [];
  // The search applies only while its box shows: once every tag is listed, there is nothing left to search for.
  const searching = Boolean(search) && tags.data?.complete === false;
  const found = searching ? matches.data : undefined;
  const kept = [...all.filter(tag => tagIds.includes(tag.id) || type.classTagIds.includes(tag.id)), ...ticked];
  const listed = [...new Map([...(searching ? found?.data ?? [] : all), ...kept].map(tag => [tag.id, tag])).values()];
  const more = searching ? Boolean(found && found.pagination.total > found.data.length) : tags.data?.complete === false;
  const unchanged = promotion === type.requiredForPromotion && coach === type.requiredToCoach
    && tagKey(coach, chosen) === tagKey(type.requiredToCoach, type.classTagIds);
  async function save() {
    if (coach === 'tags' && !chosen.length) { setNotice({ kind: 'alert', text: text('tagsRequired') }); return; }
    setBusy(true); setNotice(null);
    try {
      const response = await memberRequest(c.credentialTypeResponseSchema, `/api/credentials/types/${encodeURIComponent(type.id)}/requirements`, 'PUT',
        c.credentialTypeRequirementsRequestSchema.parse({ revision, requiredForPromotion: promotion, requiredToCoach: coach, classTagIds: chosen }));
      setReturned(response.data);
      markSaved(panel.current ?? undefined);
      setNotice({ kind: 'status', text: text('saved') });
      saved();
    } catch (error) {
      setNotice({ kind: 'alert', text: text(error instanceof ApiError && error.status === 409 ? 'conflict' : 'failed') });
    } finally { setBusy(false); }
  }
  const change = (values: Partial<Draft>) => { setDraft(draft => ({ ...draft, ...values })); setNotice(null); };
  function tick(tag: c.ClassTag, on: boolean) {
    if (on) setTicked(current => [...current.filter(item => item.id !== tag.id), tag]);
    setDraft(draft => ({ ...draft, tagIds: on ? [...draft.tagIds, tag.id] : draft.tagIds.filter(id => id !== tag.id) }));
    setNotice(null);
  }
  return <fieldset ref={panel} className="min-w-0 space-y-3">
    <legend className="font-semibold">{text('option')}</legend>
    {holdsMembers ? <div className="space-y-1">
      <CheckboxField checked={promotion} disabled={busy} onChange={event => change({ promotion: event.target.checked })} label={text('promotion')}/>
      <p className="text-sm text-muted-foreground">{text('promotionHelp')}</p>
    </div> : <p className="text-sm text-muted-foreground">{text('promotionNeedsMembers')}</p>}
    {holdsStaff ? <div className="space-y-2">
      <Label htmlFor={coachId}>{text('coach')}</Label>
      <Select id={coachId} value={coach} disabled={busy} className="sm:max-w-sm"
        onChange={event => change({ coach: c.credentialCoachRequirementSchema.parse(event.target.value) })}>
        <option value="off">{text('coachOff')}</option>
        <option value="all">{text('coachAll')}</option>
        <option value="tags">{text('coachTags')}</option>
      </Select>
      <p className="text-sm text-muted-foreground">{text('coachHelp')}</p>
      {coach === 'tags' && <fieldset aria-labelledby={tagsId} className="min-w-0 space-y-1">
        <p id={tagsId} className="text-sm font-medium">{text('tags')}</p>
        {tags.data?.complete && !all.length && <p className="text-sm text-muted-foreground">{text('noTags')}</p>}
        {(tags.isError || matches.isError) && <Alert variant="error">{text('failed')}</Alert>}
        {/* A search is no edit of the type, so closing the dialog never asks to discard it. */}
        {tags.data?.complete === false && <form role="search" onSubmit={event => event.preventDefault()}>
          <Label className="block min-w-0 sm:max-w-sm">{text('searchTags')}
            <Input type="search" value={term} autoComplete="off" disabled={busy}
              onChange={event => { setTerm(event.target.value); markSaved(event.target.form ?? undefined); }}/></Label>
        </form>}
        <div className="grid gap-x-4 sm:grid-cols-2">{listed.map(tag => <CheckboxField key={tag.id} label={tag.name} disabled={busy}
          checked={tagIds.includes(tag.id)} onChange={event => tick(tag, event.target.checked)}/>)}</div>
        {/* While a new search is unanswered, the matches shown are still the last one's. */}
        {found && !found.data.length && !matches.isPlaceholderData && <p role="status" className="text-sm text-muted-foreground">{text('noTagMatches')}</p>}
        {more && <p className="text-sm text-muted-foreground">{text('tagsMore')}</p>}
      </fieldset>}
    </div> : <p className="text-sm text-muted-foreground">{text('coachNeedsStaff')}</p>}
    {type.restricted && <p className="text-sm text-muted-foreground">{text('restrictedHelp')}</p>}
    {notice?.kind === 'alert' && <Alert variant="error" focusOnReveal role="alert">{notice.text}</Alert>}
    {notice?.kind === 'status' && <p role="status" className="text-sm">{notice.text}</p>}
    <Button type="button" variant="outline" disabled={busy || unchanged} onClick={() => void save()}>{text('save')}</Button>
  </fieldset>;
}
