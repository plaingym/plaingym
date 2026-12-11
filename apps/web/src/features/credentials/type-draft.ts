// SPDX-License-Identifier: AGPL-3.0-only
// The values a credential type's option panel edits, kept in step with the type the editor shows.
import { useState } from 'react';
import type { CredentialType } from '@plaingym/shared/contracts';

/**
 * An option panel's type and its draft of the panel's values. `type` is the type a save returned until the reloaded types
 * catch up, so a second save sends the new revision. When the type moves to another revision (another admin's change, then
 * a reload) while the draft holds no edit, the draft takes the new values; an edit in progress stays.
 */
export function useTypeDraft<Draft>(given: CredentialType, values: (type: CredentialType) => Draft, same: (left: Draft, right: Draft) => boolean) {
  const [returned, setReturned] = useState<CredentialType | null>(null);
  const type = returned && returned.id === given.id && returned.revision > given.revision ? returned : given;
  const [draft, setDraft] = useState(() => values(type)), [shown, setShown] = useState(type);
  let current = draft;
  if (shown.id !== type.id || shown.revision !== type.revision) {
    // Adjusting state while rendering: React renders again at once, before anything shows the old values.
    setShown(type);
    if (same(draft, values(shown))) { current = values(type); setDraft(current); }
  }
  // A save's answer is the panel's new start: the draft takes its values as the server stored them (a grace typed "007" is 7).
  const saved = (answer: CredentialType) => { setReturned(answer); setDraft(values(answer)); };
  return { type, draft: current, setDraft, setReturned: saved };
}
