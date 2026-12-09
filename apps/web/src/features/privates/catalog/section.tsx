// SPDX-License-Identifier: AGPL-3.0-only
import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { PrivateLessonType } from '@plaingym/shared/contracts';
import { formatMinorUnits } from '@plaingym/shared/money';
import { useBootstrap } from '../../../app/context.js';
import { formatCount } from '../../../lib/count.js';
import { displayLocale } from '../../../lib/i18n.js';
import { Button } from '../../../components/ui/button.js';
import { CheckboxField } from '../../../components/ui/select.js';
import { EmptyState, ErrorState, LoadingState } from '../../../components/ui/states.js';
import { privatesCatalogClient, privatesCatalogKey, type PrivatesCatalogClient } from './api.js';
import { LessonTypeEditor } from './editor.js';
import { InstructorMarks } from './instructors.js';
import { text } from './messages.js';

/** The settings section's entry, with the app's own client. */
export function PrivatesCatalogSection() { return <PrivatesCatalogSettings/>; }
/** The "Private lesson types" settings section: lesson types with their instructors' prices, and who teaches privates. */
export function PrivatesCatalogSettings({ client = privatesCatalogClient }: { client?: PrivatesCatalogClient }) {
  const bootstrap = useBootstrap(), gym = bootstrap.data?.gym;
  const cache = useQueryClient(), key = privatesCatalogKey(gym?.id ?? '');
  const [archived, setArchived] = useState(false), [editor, setEditor] = useState<PrivateLessonType | 'new' | null>(null);
  const data = useQuery({ queryKey: key, enabled: Boolean(gym), queryFn: async () => {
    const [types, instructors, profiles, taxes] = await Promise.all([client.types(), client.instructors(), client.profiles(), client.taxes()]);
    return { types, instructors, profiles, taxes };
  } });
  const refresh = () => { setEditor(null); void cache.invalidateQueries({ queryKey: key }); };
  const rows = data.data?.types.filter(type => archived || type.active);
  return <div className="min-w-0 space-y-4">
    <h2 className="text-lg font-semibold">{text('title')}</h2>
    <p className="text-sm text-muted-foreground">{text('intro')}</p>
    {(bootstrap.isPending || data.isPending) && <LoadingState/>}
    {data.isError && <ErrorState message={text('error')} onRetry={() => void data.refetch()}/>}
    {gym && data.data && <>
      <section aria-label={text('typesTitle')} className="min-w-0 space-y-3">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <h3 className="text-lg font-semibold">{text('typesTitle')}</h3>
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <CheckboxField label={text('showArchived')} checked={archived} onChange={event => setArchived(event.target.checked)}/>
            <Button onClick={() => setEditor('new')}>{text('createType')}</Button>
          </div>
        </div>
        {!rows?.length && <EmptyState title={text('noTypes')} description={text('noTypesHelp')}/>}
        <ul className="grid min-w-0 gap-3 lg:grid-cols-2">{rows?.map(type => <li key={type.id} className="min-w-0 space-y-2 rounded-lg border border-border p-4">
          <h4 className="font-semibold wrap-anywhere">{type.name}</h4>
          <p className="text-sm text-muted-foreground">{text(type.active ? 'active' : 'archived')} · {text('duration', { minutes: formatCount(type.durationMinutes) })}</p>
          {type.description && <p className="text-sm wrap-anywhere">{type.description}</p>}
          <p className="text-sm">{text('instructorCount', { count: formatCount(type.instructors.length) })}</p>
          {type.instructors.length ? <ul className="space-y-1 text-sm">{type.instructors.map(row => <li key={row.instructorId} className="flex min-w-0 justify-between gap-3">
            <span className="min-w-0 wrap-anywhere">{row.displayName}</span><span className="shrink-0">{formatMinorUnits(row.amountCents, type.currency, displayLocale())}</span>
          </li>)}</ul> : <p className="text-sm text-muted-foreground">{text('noInstructorsOnType')}</p>}
          <Button wrap variant="outline" className="w-full sm:w-auto" onClick={() => setEditor(type)}>{text('editNamed', { name: type.name })}</Button>
        </li>)}</ul>
      </section>
      <InstructorMarks profiles={data.data.profiles} instructors={data.data.instructors} client={client} changed={() => void cache.invalidateQueries({ queryKey: key })}/>
      {editor && <LessonTypeEditor {...(editor === 'new' ? {} : { record: editor })} currency={gym.currency} taxes={data.data.taxes}
        instructors={data.data.instructors} client={client} close={refresh} saved={refresh}/>}
    </>}
  </div>;
}
