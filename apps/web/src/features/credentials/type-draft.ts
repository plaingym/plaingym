// SPDX-License-Identifier: AGPL-3.0-only
// The values a credential type's editor and option panels edit, kept in step with the type the editor shows.
import { useState } from 'react';
import type { CredentialType } from '@plaingym/shared/contracts';

/**
 * A form's draft of some of a type's values, and the `revision` its save sends. `type` is the type a save returned until
 * the reloaded types catch up, so a second save sends the new revision. While the draft holds no edit it takes each
 * reload's values. An edit in progress stays, and keeps the revision it started from when the reload changed the values
 * it edits (another admin's save), so saving it answers a conflict instead of reverting that change. A reload that left
 * those values alone (a save in another of the editor's panels) moves the edit on to the new revision.
 */
export function useTypeDraft<Type extends Pick<CredentialType, 'id' | 'revision'>, Draft>(
  given: Type, values: (type: Type) => Draft, same: (left: Draft, right: Draft) => boolean,
) {
  const [returned, setReturned] = useState<Type | null>(null);
  const type = returned && returned.id === given.id && returned.revision > given.revision ? returned : given;
  // `base` is the type the draft started from.
  const [state, setState] = useState(() => ({ base: type, draft: values(type) }));
  let { base, draft } = state;
  if (base.id !== type.id || base.revision !== type.revision) {
    const before = values(base), after = values(type);
    if (base.id !== type.id || same(draft, before)) { base = type; draft = after; }
    else if (same(before, after) || same(draft, after)) base = type;
    // Adjusting state while rendering: React renders again at once, before anything shows the old values.
    if (base !== state.base) setState({ base, draft });
  }
  const setDraft = (next: (draft: Draft) => Draft) => setState(current => ({ ...current, draft: next(current.draft) }));
  // A save's answer is the form's new start: the draft takes its values as the server stored them (a grace typed "007" is 7).
  const saved = (answer: Type) => { setReturned(answer); setState({ base: answer, draft: values(answer) }); };
  return { type, draft, setDraft, revision: base.revision, saved };
}
