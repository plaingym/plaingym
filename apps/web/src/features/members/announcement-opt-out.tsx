// SPDX-License-Identifier: AGPL-3.0-only
import { useEffect, useRef, useState } from 'react';
import * as c from '@plaingym/shared/contracts';
import { t } from '../../lib/i18n.js';
import { Button } from '../../components/ui/button.js';
import { Dialog, DialogCancel } from '../../components/ui/dialog.js';
import { CheckboxField } from '../../components/ui/select.js';
import { memberRequest } from './api.js';
import { ErrorMessage, text as memberText, useMemberSave } from './common.js';

const text = (key: string) => t('members/announcement-opt-out:' + key);

/**
 * Says why announcement emails to the member's address are held back, and lets staff who edit members (`manage`) clear their
 * household's opt-out once the person asked. Shows nothing while no opt-out holds the address back.
 */
export function AnnouncementOptOut({ member, manage }: { member: c.Member; manage: boolean }) {
  const [open, setOpen] = useState(false), [cleared, setCleared] = useState(false), status = useRef<HTMLParagraphElement>(null);
  const { household = false, elsewhere = false } = member.announcementOptOut ?? {}, done = cleared && !household;
  // The button that opened the dialog is gone, so the result takes the focus.
  useEffect(() => { if (done) status.current?.focus(); }, [done]);
  if (!household && !elsewhere && !open && !done) return null;
  return <><section aria-label={text('title')} className="min-w-0 space-y-3 rounded-lg border border-border p-4">
    <h3 className="font-semibold">{text('title')}</h3>
    {done && <p ref={status} role="status" tabIndex={-1} className="text-sm">{text('cleared')}</p>}
    {(household || elsewhere) && <p className="text-sm">{text(household ? 'household' : 'elsewhere')}</p>}
    {household && elsewhere && <p className="text-sm">{text('elsewhereToo')}</p>}
    {(household || elsewhere) && <p className="text-sm text-muted-foreground">{text('only')}</p>}
    {household && manage && <Button type="button" variant="outline" className="w-full whitespace-normal sm:w-auto" onClick={() => setOpen(true)}>{text('clear')}</Button>}
  </section>{open && <ClearDialog member={member} onClose={() => setOpen(false)} onCleared={() => { setOpen(false); setCleared(true); }}/>}</>;
}
function ClearDialog({ member, onClose, onCleared }: { member: c.Member; onClose(): void; onCleared(): void }) {
  const [asked, setAsked] = useState(false), state = useMemberSave();
  return <Dialog title={text('clearTitle')} closeLabel={memberText('closeDialog')} onClose={onClose} dismissible={!state.busy}>
    <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); if (asked) void state.save(() => memberRequest(c.memberResponseSchema,
      `/api/members/${member.id}/announcement-opt-out/clear`, 'POST', { revision: member.revision }), onCleared); }}>
      <p className="text-sm">{text('clearHelp')}</p>
      <CheckboxField label={text('asked')} checked={asked} onChange={(event) => setAsked(event.target.checked)}/>
      <ErrorMessage error={state.error}/>
      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <DialogCancel variant="outline" disabled={state.busy}>{memberText('cancel')}</DialogCancel>
        <Button type="submit" disabled={!asked || state.busy}>{text('clear')}</Button>
      </div>
    </form>
  </Dialog>;
}
