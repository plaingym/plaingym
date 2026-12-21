// SPDX-License-Identifier: AGPL-3.0-only
import type { Context, MiddlewareHandler } from 'hono';
import { AppError } from '@plaingym/shared';
import { pdfText } from '../infra/pdf/messages.js';
import type { RequestEnvironment } from './context.js';
import { busyReason } from './errors.js';

export interface UploadLimits {
  /** Large uploads this app process takes at once, for every gym together. */
  readonly install: number;
  /** Large uploads one gym may have running at once; lower than `install`, so one gym can't take every slot. */
  readonly perGym: number;
}
/**
 * A 10 MiB file sent as a form holds several copies of itself while it is parsed, checked and stored: two at once added
 * about 125 MiB to the app's memory, four about 185 MiB and ten about 355 MiB. Four still fit beside a warm app's
 * 300 MiB in the default 512 MiB (`APP_MEMORY_LIMIT`).
 */
export const uploadLimits: UploadLimits = { install: 4, perGym: 2 };
/** Bodies up to the size any route takes (`defaultBodyLimits.default`) need no slot. */
export const smallUploadBytes = 1024 * 1024;

const isSmall = (context: Context<RequestEnvironment>) => {
  const length = context.req.header('content-length');
  return context.req.header('transfer-encoding') === undefined && length !== undefined && /^\d+$/.test(length)
    && Number(length) <= smallUploadBytes;
};

/**
 * Limits how many large uploads run at once. It goes before anything that reads the body (`bodyLimit`, the form's
 * validator): an upload over either limit is refused at once with the `busy` reason, never queued, and its body is not
 * read. The slot is held until the route has answered, failed or lost its client, whose unfinished body fails to read.
 * A login gets one slot at a time, so one that sends slowly or never finishes can't hold all of its gym's.
 */
export function createUploadLimit(limits: UploadLimits): MiddlewareHandler<RequestEnvironment> {
  if (!(Number.isSafeInteger(limits.perGym) && limits.perGym > 0 && Number.isSafeInteger(limits.install) && limits.install > limits.perGym))
    throw new Error('A gym\'s upload limit must be a positive integer below the install\'s');
  const running = new Map<string, number>(), logins = new Set<string>();
  let total = 0;
  return async (context, next) => {
    if (isSmall(context)) return next();
    const { gym: { gymId }, principal } = context.get('context'), own = running.get(gymId) ?? 0;
    const login = 'userId' in principal ? `${gymId}:${principal.userId}` : null;
    if (total >= limits.install || own >= limits.perGym || (login && logins.has(login)))
      throw new AppError('rate_limited', pdfText('uploadsBusy'), { reason: [busyReason] });
    total++; running.set(gymId, own + 1);
    if (login) logins.add(login);
    try { await next(); }
    finally {
      total--;
      if (login) logins.delete(login);
      const left = running.get(gymId)! - 1;
      if (left > 0) running.set(gymId, left); else running.delete(gymId);
    }
  };
}
/** The one limit every large multipart upload route shares. */
export const largeUploadLimit = createUploadLimit(uploadLimits);
