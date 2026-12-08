// SPDX-License-Identifier: AGPL-3.0-only
import type { QueryClient } from '@tanstack/react-query';

/** The mutation key of the sends `portalSend` counts. */
export const portalSendKey = ['portal-send'] as const;

/**
 * Runs a send that isn't a `useMutation` (a waiver signature, a member's photo, a private booking) and counts it in the
 * mutation cache until it ends, so the shell's language reload waits for it. The count holds no answer and no error. When
 * `leaves` says the answer sends the browser to another address, the count stays: a reload would cancel that.
 */
export async function portalSend<T>(cache: QueryClient, send: () => Promise<T>, leaves: (answer: T) => boolean = () => false): Promise<T> {
  let end!: () => void, left = false;
  const ended = new Promise<void>(resolve => { end = resolve; });
  void cache.getMutationCache().build(cache, { mutationKey: portalSendKey, mutationFn: () => ended, networkMode: 'always', retry: false }).execute(undefined);
  try {
    const answer = await send();
    left = leaves(answer);
    return answer;
  } finally {
    if (!left) end();
  }
}
