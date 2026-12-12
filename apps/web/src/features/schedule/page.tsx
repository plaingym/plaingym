// SPDX-License-Identifier: AGPL-3.0-only
import { wallTimeLabel } from '../../lib/instant.js';
import { parseResponse } from '../../lib/response.js';
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { canStaff, type StaffRole } from '@plaingym/shared';
import { classSessionListResponseSchema, classTagListResponseSchema, classTemplateListResponseSchema, type ClassSession, type ClassTag, type ClassTemplate } from '@plaingym/shared/contracts';
import { api } from '../../lib/api.js';
import { useBootstrap } from '../../app/context.js';
import { Alert } from '../../components/ui/alert.js';
import { Button } from '../../components/ui/button.js';
import { Dialog } from '../../components/ui/dialog.js';
import { Disclosure, disclosureClasses } from '../../components/ui/disclosure.js';
import { ChevronDownIcon } from '../../components/ui/icons.js';
import { Input } from '../../components/ui/input.js';
import { Page, PageHeader, PageSection } from '../../components/ui/page.js';
import { Select } from '../../components/ui/select.js';
import { EmptyState, ErrorState, LoadingState } from '../../components/ui/states.js';
import { StackedItem, StackedList } from '../../components/ui/table.js';
import { calendarDate, calendarInstant, shiftDate, weekStart } from './calendar.js';
import { ClassEditor } from './editor.js';
import { Field, SessionDetail, check, message, readSession, text, type ScheduleOptions } from './session.js';
import { AgendaView, WeekView, dayLabel, useWideScreen } from './views.js';

export { SessionDetail, SessionForm, SessionPanels, type ScheduleOptions } from './session.js';
export function SchedulePage() {
  const bootstrap = useBootstrap();
  const roles = bootstrap.data?.session?.roles ?? [], enabledModules = bootstrap.data?.gym.enabledModules ?? [];
  return <ScheduleContent key={bootstrap.data?.gym.id ?? 'pending'} gymId={bootstrap.data?.gym.id} roles={roles} enabledModules={enabledModules}/>;
}
async function allPages<T>(load: (offset: number) => Promise<{ data: T[]; pagination: { total: number } }>) {
  const rows: T[] = [];
  for (let offset = 0; ; offset += 100) {
    const page = await load(offset); rows.push(...page.data);
    if (offset + page.data.length >= page.pagination.total || !page.data.length) return rows;
  }
}
/** The session a link to this page names: `?session=<id>`. */
function linkedSessionId() {
  return new URLSearchParams(window.location.search).get('session') || undefined;
}
/** Drops the session link from the address, so a reload doesn't open the dialog again. */
function dropSessionLink() {
  if (!linkedSessionId()) return;
  const url = new URL(window.location.href);
  url.searchParams.delete('session');
  window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash);
}
function ScheduleContent({ gymId, roles, enabledModules }: { gymId: string | undefined; roles: readonly StaffRole[]; enabledModules: readonly string[] }) {
  const allowed = canStaff(roles, 'bookings.manage'), manage = canStaff(roles, 'schedule.manage');
  const [options, setOptions] = useState<ScheduleOptions>(), [week, setWeek] = useState('');
  const [sessions, setSessions] = useState<ClassSession[]>([]), [templates, setTemplates] = useState<ClassTemplate[]>([]), [tags, setTags] = useState<ClassTag[]>([]);
  const [notice, setNotice] = useState(''), [failed, setFailed] = useState(false), [busy, setBusy] = useState(false), [selected, setSelected] = useState<ClassSession>();
  const [editor, setEditor] = useState<ClassTemplate | 'new' | 'session'>(), [removing, setRemoving] = useState<ClassTemplate>(), [refresh, setRefresh] = useState(0);
  const [programId, setProgramId] = useState(''), [tagId, setTagId] = useState(''), [coachId, setCoachId] = useState('');
  const wideScreen = useWideScreen(), [layout, setLayout] = useState<'week' | 'agenda'>('week'), [filtersOpen, setFiltersOpen] = useState(false);
  const view = wideScreen ? layout : 'agenda';
  // The session named by the address on load, until it has been read once.
  const link = useRef(linkedSessionId());
  useEffect(() => {
    if (!allowed) return;
    const controller = new AbortController(), signal = controller.signal;
    setFailed(false);
    void api.GET('/api/schedule/options', { signal }).then(async (result) => {
      check(result.response); if (!result.data || signal.aborted) return;
      const next = result.data.data;
      // Read before the first week is chosen, so the page opens on the linked session's week. Null: it wasn't found.
      const linked = link.current ? await readSession(link.current, signal).catch(() => null) : undefined;
      if (signal.aborted) return;
      link.current = undefined;
      if (linked) setSelected(linked);
      else if (linked === null) setNotice(text('sessionNotFound'));
      setOptions(next); setWeek((current) => current || weekStart(calendarDate(linked ? new Date(linked.startsAt) : new Date(), next.timezone)));
    }).catch(() => { if (!signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [allowed, gymId, refresh]);
  useEffect(() => {
    if (!allowed || !options || !week) return;
    const controller = new AbortController(), signal = controller.signal;
    setBusy(true); setFailed(false); setSessions([]);
    async function load() {
      const query = { from: calendarInstant(week + 'T00:00', options!.timezone), until: calendarInstant(shiftDate(week, 7) + 'T00:00', options!.timezone),
        limit: 100, ...(programId ? { programId } : {}), ...(tagId ? { tagId } : {}), ...(coachId ? { coachId } : {}) };
      const rows = await allPages(async (offset) => {
        const result = await api.GET('/api/schedule/sessions', { params: { query: { ...query, offset } }, signal }); check(result.response);
        return parseResponse(classSessionListResponseSchema, result.data);
      });
      const templateRows = await allPages(async (offset) => {
        const result = await api.GET('/api/schedule/templates', { params: { query: { offset, limit: 100 } }, signal }); check(result.response);
        return parseResponse(classTemplateListResponseSchema, result.data);
      });
      const tagRows = await allPages(async (offset) => {
        const result = await api.GET('/api/schedule/tags', { params: { query: { offset, limit: 100 } }, signal }); check(result.response);
        return parseResponse(classTagListResponseSchema, result.data);
      });
      if (!signal.aborted) { setSessions(rows); setTemplates(templateRows); setTags(tagRows); }
    }
    void load().catch(() => { if (!signal.aborted) setFailed(true); }).finally(() => { if (!signal.aborted) setBusy(false); });
    return () => controller.abort();
  }, [allowed, options, week, programId, tagId, coachId, refresh]);
  async function reload() { setNotice(''); setRefresh((value) => value + 1); }
  async function run(work: () => Promise<{ response: Response }>) {
    setBusy(true); setNotice('');
    try { check((await work()).response); await reload(); return true; }
    catch (error) { setNotice(message(error)); return false; } finally { setBusy(false); }
  }
  function saveTag(event: FormEvent<HTMLFormElement>, tag?: ClassTag) {
    event.preventDefault(); const name = String(new FormData(event.currentTarget).get('name') ?? '').trim();
    void run(() => tag ? api.PUT('/api/schedule/tags/{id}', { params: { path: { id: tag.id } }, body: { revision: tag.revision, name } }) : api.POST('/api/schedule/tags', { body: { name } }));
  }
  if (!allowed) return <Page><Alert variant="error">{text('forbidden')}</Alert></Page>;
  const today = options ? calendarDate(new Date(), options.timezone) : '';
  const filtered = !!(programId || tagId || coachId);
  const actions = <>{manage && options && <><Button onClick={() => setEditor('new')}>{text('newTemplate')}</Button>
    <Button variant="secondary" onClick={() => setEditor('session')}>{text('newSession')}</Button></>}
    <Button variant="outline" onClick={() => void reload()} disabled={busy}>{text('reload')}</Button></>;
  return <Page>
    <PageHeader title={text('title')} description={options?.timezone} actions={actions}/>
    {notice && <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm">{notice}</p>}
    {failed && <ErrorState message={text('loadFailed')} onRetry={() => void reload()}/>}
    {!options ? !failed && <LoadingState label={text('loading')}/> : <>
      <div className="space-y-3">
        <div className="grid grid-cols-[auto_1fr_auto] items-end gap-2 sm:flex sm:flex-wrap">
          <Button variant="outline" className="min-w-11" onClick={() => setWeek(shiftDate(week, -7))} aria-label={text('previous')}><span aria-hidden="true">‹</span><span className="hidden sm:inline">{text('previous')}</span></Button>
          <Field label={text('week')}><Input type="date" value={week} onChange={(event) => { if (event.target.value) setWeek(weekStart(event.target.value)); }}/></Field>
          <Button variant="outline" className="min-w-11" onClick={() => setWeek(shiftDate(week, 7))} aria-label={text('next')}><span className="hidden sm:inline">{text('next')}</span><span aria-hidden="true">›</span></Button>
          <Button variant="ghost" className="col-span-3 sm:col-span-1" disabled={week === weekStart(today)} onClick={() => setWeek(weekStart(today))}>{text('thisWeek')}</Button>
          {wideScreen && <div role="group" aria-label={text('view')} className="ml-auto flex gap-1">
            {(['week', 'agenda'] as const).map((value) => <Button key={value} variant={layout === value ? 'secondary' : 'ghost'} aria-pressed={layout === value} onClick={() => setLayout(value)}>{text('view.' + value)}</Button>)}
          </div>}
        </div>
        <details className="rounded-xl border border-border" open={filtersOpen} onToggle={(event) => setFiltersOpen(event.currentTarget.open)}>
          <summary className="flex min-h-11 cursor-pointer items-center px-4 text-sm font-medium">{text('filters')}{filtered && ` · ${text('filtersOn')}`}</summary>
          <div className="grid gap-3 border-t border-border p-4 sm:grid-cols-3">
            <Field label={text('programs')}><Select value={programId} onChange={(event) => setProgramId(event.target.value)}><option value="">{text('all')}</option>{options.programs.map((program) => <option key={program.id} value={program.id}>{program.name}</option>)}</Select></Field>
            <Field label={text('tags')}><Select value={tagId} onChange={(event) => setTagId(event.target.value)}><option value="">{text('all')}</option>{tags.map((tag) => <option key={tag.id} value={tag.id}>{tag.name}</option>)}</Select></Field>
            <Field label={text('coach')}><Select value={coachId} onChange={(event) => setCoachId(event.target.value)}><option value="">{text('all')}</option>{options.coaches.map((coach) => <option key={coach.id} value={coach.id}>{coach.name}</option>)}</Select></Field>
          </div>
        </details>
      </div>
      <PageSection title={text('weekOf') + ' ' + (week ? dayLabel(week) : '')}>
        {busy ? <LoadingState label={text('loading')}/> : failed ? null : sessions.length === 0
          ? <EmptyState title={text(filtered ? 'emptyFiltered' : 'empty')} description={text(manage && !filtered ? 'emptyHelp' : 'emptyOtherWeek')}
            action={filtered ? <Button variant="outline" onClick={() => { setProgramId(''); setTagId(''); setCoachId(''); }}>{text('clearFilters')}</Button>
              : manage ? <Button variant="outline" onClick={() => setEditor('new')}>{text('newTemplate')}</Button> : undefined}/>
          : view === 'week' ? <WeekView week={week} today={today} sessions={sessions} options={options} tags={tags} onOpen={setSelected}/>
          : <AgendaView week={week} today={today} sessions={sessions} options={options} tags={tags} onOpen={setSelected}/>}
      </PageSection>
      {selected && <Dialog title={selected.name} description={dayLabel(calendarDate(new Date(selected.startsAt), options.timezone))} closeLabel={text('closeDialog')} size="wide" onClose={() => { dropSessionLink(); setSelected(undefined); }}>
        <SessionDetail key={selected.id} session={selected} options={options} roles={roles} enabledModules={enabledModules} tags={tags} siblings={sessions}
          onSaved={(next) => {
            setSelected(next); setSessions((rows) => rows.map((row) => row.id === next.id ? next : row));
            // A move can change the day or the week; reload the calendar behind the dialog.
            if (Date.parse(next.startsAt) !== Date.parse(selected.startsAt)) void reload();
          }}/>
      </Dialog>}
      {manage && <>
        {editor && <ClassEditor key={typeof editor === 'string' ? editor : editor.id} {...(typeof editor === 'object' ? { template: editor } : {})} standalone={editor === 'session'} options={options} tags={tags} onSaved={reload} onClose={() => setEditor(undefined)}/>}
        {removing && <Dialog title={text('deleteTemplate')} description={removing.name} closeLabel={text('closeDialog')} dismissible={!busy} onClose={() => setRemoving(undefined)}>
          <p>{text('deleteTemplateConfirm')}</p>
          <div className="mt-6 flex flex-col gap-2 sm:flex-row">
            <Button variant="destructive" disabled={busy} onClick={() => void run(() => api.DELETE('/api/schedule/templates/{id}', { params: { path: { id: removing.id } }, body: { revision: removing.revision } })).then(() => setRemoving(undefined))}>{text('delete')}</Button>
            <Button variant="outline" disabled={busy} onClick={() => setRemoving(undefined)}>{text('close')}</Button>
          </div>
        </Dialog>}
        <FoldedSection title={text('templates')}>
          <Disclosure summary={text('templatesHow')}>{text('templateHelp')}</Disclosure>
          {templates.length === 0 ? <EmptyState title={text('noTemplates')} description={text('noTemplatesHelp')}/>
            : <StackedList>{templates.map((template) => <StackedItem key={template.id} className="sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0"><p className="font-medium">{template.name}</p>
                <p className="text-sm text-muted-foreground">{text('day' + template.weekday)} {wallTimeLabel(template.localStartTime)} · {template.durationMinutes} {text('minutes')}
                  {template.coachId && ' · ' + (options.coaches.find((coach) => coach.id === template.coachId)?.name ?? '')}</p></div>
              <div className="grid grid-cols-2 gap-2 pt-2 sm:flex sm:pt-0">
                <Button variant="outline" onClick={() => setEditor(template)} aria-label={text('edit') + ' ' + template.name}>{text('edit')}</Button>
                <Button variant="outline" disabled={busy} onClick={() => setRemoving(template)} aria-label={text('delete') + ' ' + template.name}>{text('delete')}</Button>
              </div>
            </StackedItem>)}</StackedList>}
        </FoldedSection>
        <FoldedSection title={text('tags')}>
          <p className="text-sm text-muted-foreground">{text('tagsPublicHelp')}</p>
          <form onSubmit={(event) => saveTag(event)} className="flex flex-col gap-2 sm:flex-row sm:items-end">
            <div className="flex-1"><Field label={text('newTag')}><Input name="name" required/></Field></div><Button type="submit" variant="outline" disabled={busy}>{text('create')}</Button></form>
          {tags.length > 0 && <StackedList>{tags.map((tag) => <StackedItem key={tag.id + ':' + tag.revision}>
            <form onSubmit={(event) => saveTag(event, tag)} className="flex flex-col gap-2 sm:flex-row sm:items-end">
              <div className="flex-1"><Field label={text('tagName')}><Input name="name" required defaultValue={tag.name} aria-label={text('tagName') + ' ' + tag.name}/></Field></div>
              <div className="grid grid-cols-2 gap-2 sm:flex">
                <Button type="submit" variant="outline" disabled={busy}>{text('save')}</Button>
                <Button variant="outline" disabled={busy} onClick={() => void run(() => api.DELETE('/api/schedule/tags/{id}', { params: { path: { id: tag.id } }, body: { revision: tag.revision } }))}>{text('delete')}</Button>
              </div>
            </form>
          </StackedItem>)}</StackedList>}
        </FoldedSection>
      </>}
    </>}
  </Page>;
}
/**
 * A section of the page that stays closed until it's wanted, so a phone's page ends soon after the week. Its group has
 * its own name, so a disclosure inside an open one keeps its closed chevron.
 */
function FoldedSection({ title, children }: { title: string; children: ReactNode }) {
  return <section>
    <details className="group/fold">
      <summary className={disclosureClasses.summary}>
        <ChevronDownIcon className="-rotate-90 text-muted-foreground transition-transform rtl:rotate-90 group-open/fold:rotate-0 rtl:group-open/fold:rotate-0"/>
        <h2 className="text-lg font-semibold">{title}</h2></summary>
      <div className="space-y-3 pt-2">{children}</div>
    </details>
  </section>;
}
