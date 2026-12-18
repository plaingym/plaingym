// SPDX-License-Identifier: AGPL-3.0-only
import type { Transaction } from '@plaingym/db';
import type { Clock } from '@plaingym/shared';
import { logError } from '../../core/log.js';
import { recordPasswordAddedNotice, type PasswordAdded } from './accounts.js';

/** What the notice needs: the address of a login that a first password was added to after its address was verified. */
export interface PasswordAddedNotice {
  readonly email: string;
  readonly gymId: string;
}
export type PasswordAddedSender = (notice: PasswordAddedNotice) => Promise<void>;

/**
 * Tells the address of a login that an accepted invitation added a password to it (`createPasswordAddedSender`), once the
 * acceptance has committed, then records that it was sent. It never waits for the mail and never throws: the acceptance has
 * already succeeded, so a slow or failing mail server is only logged. Without a sender, or when no password was added to a
 * verified login (`added` is null), nothing happens.
 */
export function tellPasswordAdded(input: { gymId: string; added: PasswordAdded | null; send: PasswordAddedSender | undefined; clock: Clock;
  scope: <T>(gymId: string, fn: (tx: Transaction) => Promise<T>) => Promise<T> }): void {
  const { gymId, added, send, clock, scope } = input;
  if (!added || !send) return;
  void (async () => {
    try {
      await send({ email: added.email, gymId });
      await scope(gymId, (tx) => recordPasswordAddedNotice(tx, { gymId, userId: added.userId, clock }));
    } catch (error) { logError('auth.password_added_notice_failed', { gymId }, error); }
  })();
}
