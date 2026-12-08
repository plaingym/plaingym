// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Thrown by a handler whose work can't run yet through no failure of its own: the job stays pending, keeps its key, uses
 * none of its attempts, and runs again after a growing delay of at most an hour.
 */
export class JobDeferred extends Error {
  constructor(message: string, options?: ErrorOptions) { super(message, options); this.name = 'JobDeferred'; }
}
