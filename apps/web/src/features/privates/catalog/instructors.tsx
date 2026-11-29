// SPDX-License-Identifier: AGPL-3.0-only
import { useState } from 'react';
import type { PrivateInstructor, StaffProfile } from '@plaingym/shared/contracts';
import { Alert } from '../../../components/ui/alert.js';
import { CheckboxField } from '../../../components/ui/select.js';
import { EmptyState } from '../../../components/ui/states.js';
import type { PrivatesCatalogClient } from './api.js';
import { failure, revisionConflict, text } from './messages.js';

/** Every staff profile with its "teaches privates" mark. Unmarking keeps the instructor's prices and booked lessons. */
export function InstructorMarks({ profiles, instructors, client, changed }: {
  profiles: StaffProfile[]; instructors: PrivateInstructor[]; client: PrivatesCatalogClient; changed(): void;
}) {
  const [busy, setBusy] = useState<string | null>(null), [message, setMessage] = useState<{ error: boolean; text: string } | null>(null);
  const byProfile = new Map(instructors.map(row => [row.staffProfileId, row]));
  async function mark(profile: StaffProfile, active: boolean) {
    if (busy) return;
    const current = byProfile.get(profile.id);
    setBusy(profile.id); setMessage(null);
    try {
      await client.call('setInstructor', { active, ...(current ? { revision: current.revision } : {}) }, { staffProfileId: profile.id });
      setMessage({ error: false, text: text('instructorSaved') });
    } catch (cause) {
      setMessage({ error: true, text: revisionConflict(cause) ? text('instructorStale') : failure(cause) });
    } finally { setBusy(null); changed(); }
  }
  return <section aria-label={text('instructorsTitle')} className="min-w-0 space-y-3 border-t pt-5">
    <h3 className="text-lg font-semibold">{text('instructorsTitle')}</h3>
    <p className="text-sm text-muted-foreground">{text('instructorsHelp')}</p>
    {message && <Alert variant={message.error ? 'error' : 'info'}>{message.text}</Alert>}
    {!profiles.length && <EmptyState title={text('noStaff')}/>}
    <ul className="grid min-w-0 gap-1 sm:grid-cols-2">{profiles.map(profile => <li key={profile.id} className="min-w-0">
      <CheckboxField className="wrap-anywhere" checked={byProfile.get(profile.id)?.active ?? false} disabled={busy !== null}
        onChange={event => void mark(profile, event.target.checked)} label={text('teachesPrivates', { name: profile.displayName })}/>
    </li>)}</ul>
  </section>;
}
