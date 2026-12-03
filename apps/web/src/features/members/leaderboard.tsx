// SPDX-License-Identifier: AGPL-3.0-only
import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import * as c from '@plaingym/shared/contracts';
import { t } from '../../lib/i18n.js';
import { Button } from '../../components/ui/button.js';
import { Alert } from '../../components/ui/alert.js';
import { memberRequest } from './api.js';

const text = (key: string, values?: Record<string, string | number>) => t('members/leaderboard:' + key, values);

/** Whether a member's name may appear on the gym's check-in leaderboard. A change is saved at once and undone with one tap. */
export function LeaderboardHiddenControl({ hidden, name, staff = false, disabled = false, onChange }: {
  hidden: boolean;
  /** Names the member when the login acts for someone else; absent for the login's own choice. */
  name?: string | undefined; staff?: boolean; disabled?: boolean;
  onChange(hidden: boolean): Promise<unknown>;
}) {
  const [saving, setSaving] = useState(false), [error, setError] = useState(false);
  async function change() {
    if (disabled || saving) return;
    setSaving(true); setError(false);
    try { await onChange(!hidden); } catch { setError(true); } finally { setSaving(false); }
  }
  const subject = name === undefined ? 'own' : 'other';
  return <section aria-label={text('title')} className="min-w-0 space-y-3 rounded-lg border border-border p-4">
    <h3 className="font-semibold">{text('title')}</h3>
    <p className="text-sm">{text((hidden ? 'hidden_' : 'shown_') + subject, { name: name ?? '' })}</p>
    <Button type="button" variant="outline" className="w-full whitespace-normal sm:w-auto" disabled={disabled || saving}
      onClick={() => void change()}>{text(hidden ? 'show' : 'hide')}</Button>
    <p className="text-sm text-muted-foreground">{text(staff ? 'staffNote' : 'memberNote')}</p>
    {error && <Alert variant="error" role="alert">{text('failed')}</Alert>}
  </section>;
}

/** Staff with `members.manage` set the flag through the member update, with the member's current revision. */
export function StaffLeaderboardHidden({ member }: { member: c.Member }) {
  const cache = useQueryClient();
  return <LeaderboardHiddenControl hidden={member.leaderboardHidden ?? false} name={`${member.firstName} ${member.lastName}`} staff
    onChange={async hidden => {
      await memberRequest(c.memberResponseSchema, `/api/members/${member.id}`, 'PATCH',
        c.updateMemberRequestSchema.parse({ leaderboardHidden: hidden, revision: member.revision }));
      await cache.invalidateQueries({ queryKey: ['members'] });
    }} />;
}
