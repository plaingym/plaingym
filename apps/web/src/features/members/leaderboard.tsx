// SPDX-License-Identifier: AGPL-3.0-only
import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import * as c from '@plaingym/shared/contracts';
import { t } from '../../lib/i18n.js';
import { Button } from '../../components/ui/button.js';
import { Alert } from '../../components/ui/alert.js';
import { HelpTip } from '../../components/ui/help-tip.js';
import { memberRequest } from './api.js';

const text = (key: string, values?: Record<string, string | number>) => t('members/leaderboard:' + key, values);

/**
 * A member's choices for the gym's check-in leaderboard: whether their name may appear, and whether their photo may
 * show beside it. A change is saved at once and undone with one tap. Staff turn a photo off but never on; a login that
 * doesn't decide for the member sees both choices without switches.
 */
export function LeaderboardChoices({ hidden, showPhoto, name, staff = false, readOnly = false, disabled = false, onHiddenChange, onPhotoChange }: {
  hidden: boolean;
  /** The photo opt-in; absent leaves the photo choice out. */
  showPhoto?: boolean | undefined;
  /** Names the member when the login acts for someone else; absent for the login's own choice. */
  name?: string | undefined; staff?: boolean;
  /** Shows the choices without switches, for a member this login doesn't decide for. */
  readOnly?: boolean; disabled?: boolean;
  onHiddenChange?(hidden: boolean): Promise<unknown>;
  onPhotoChange?(showPhoto: boolean): Promise<unknown>;
}) {
  const [saving, setSaving] = useState(false), [error, setError] = useState(false);
  async function change(action: () => Promise<unknown>) {
    if (disabled || saving) return;
    setSaving(true); setError(false);
    try { await action(); } catch { setError(true); } finally { setSaving(false); }
  }
  const subject = name === undefined ? 'own' : 'other', values = { name: name ?? '' };
  const hideSwitch = !readOnly && onHiddenChange, photoSwitch = !readOnly && onPhotoChange && showPhoto !== undefined && (!staff || showPhoto);
  const note = readOnly ? (name === undefined ? 'decidedForYou' : 'decidedByThemselves') : staff ? 'staffNote' : 'memberNote';
  return <section aria-label={text('title')} className="min-w-0 space-y-3 rounded-lg border border-border p-4">
    {staff && !readOnly ? <div className="flex items-center justify-between gap-1"><h3 className="font-semibold">{text('title')}</h3>
      <HelpTip label={text('title')} className="-my-2 -mr-2">{text(note, values)}</HelpTip></div>
      : <h3 className="font-semibold">{text('title')}</h3>}
    <p className="text-sm wrap-anywhere">{text((hidden ? 'hidden_' : 'shown_') + subject, values)}</p>
    {showPhoto !== undefined && <p className="text-sm wrap-anywhere">{text((showPhoto ? 'photoOn_' : 'photoOff_') + subject, values)}</p>}
    {(hideSwitch || photoSwitch) && <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
      {hideSwitch && <Button type="button" variant="outline" className="w-full whitespace-normal sm:w-auto" disabled={disabled || saving}
        onClick={() => void change(() => onHiddenChange(!hidden))}>{text(hidden ? 'show' : 'hide')}</Button>}
      {photoSwitch && <Button type="button" variant="outline" wrap className="w-full whitespace-normal sm:w-auto" disabled={disabled || saving}
        onClick={() => void change(() => onPhotoChange(!showPhoto))}>{text((showPhoto ? 'photoStop_' : 'photoShow_') + subject, values)}</Button>}
    </div>}
    {!(staff && !readOnly) && <p className="text-sm text-muted-foreground wrap-anywhere">{text(note, values)}</p>}
    {error && <Alert variant="error" role="alert">{text('failed')}</Alert>}
  </section>;
}

/** Staff with `members.manage` hide a member or turn their photo off through the member update, with the member's current revision. */
export function StaffLeaderboardChoices({ member }: { member: c.Member }) {
  const cache = useQueryClient();
  async function update(changes: Pick<c.UpdateMemberRequest, 'leaderboardHidden' | 'leaderboardPhoto'>) {
    await memberRequest(c.memberResponseSchema, `/api/members/${member.id}`, 'PATCH', c.updateMemberRequestSchema.parse({ ...changes, revision: member.revision }));
    await cache.invalidateQueries({ queryKey: ['members'] });
  }
  return <LeaderboardChoices hidden={member.leaderboardHidden ?? false} showPhoto={member.leaderboardPhoto ?? false}
    name={`${member.firstName} ${member.lastName}`} staff
    onHiddenChange={hidden => update({ leaderboardHidden: hidden })} onPhotoChange={showPhoto => update({ leaderboardPhoto: showPhoto })} />;
}
