// SPDX-License-Identifier: AGPL-3.0-only
import { AsyncLocalStorage } from 'node:async_hooks';

const background = new AsyncLocalStorage<true>();

/** Runs `fn` as work no web request waits for, so it may take its time: the job runners and commands start theirs here. */
export function inBackground<T>(fn: () => T): T { return background.run(true, fn); }
export const isInBackground = (): boolean => background.getStore() === true;
