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
export interface UploadPace {
  /** How long an upload may take before its speed counts. */
  readonly graceMs: number;
  /** The least a longer upload may average, counted from its start. */
  readonly bytesPerSecond: number;
}
/** Slow enough for a phone on a weak connection: a 10 MiB file may take a little over four minutes. */
export const uploadPace: UploadPace = { graceMs: 30_000, bytesPerSecond: 40 * 1024 };
/** How long after an upload was ended as too slow its login can't take its gym's last free slot. */
export const slowLoginMs = 2 * 60_000;
/**
 * The reason a 400 carries when an upload was ended for arriving too slowly. Not a 408: over HTTP/1.1, Chromium and
 * Firefox send the whole upload again on one without telling the page.
 */
export const slowUploadReason = 'too_slow';
/** Bodies up to the size any route takes (`defaultBodyLimits.default`) need no slot. */
export const smallUploadBytes = 1024 * 1024;

const isSmall = (context: Context<RequestEnvironment>) => {
  const length = context.req.header('content-length');
  return context.req.header('transfer-encoding') === undefined && length !== undefined && /^\d+$/.test(length)
    && Number(length) <= smallUploadBytes;
};

/**
 * Passes the request's body on as it arrives, and fails it once its average falls below the pace, so whatever is
 * reading it stops. The client's connection stays open for the answer: cancelling the body would close it.
 */
function holdToPace(context: Context<RequestEnvironment>, pace: UploadPace) {
  const { raw } = context.req;
  if (!raw.body) return { tooSlow: () => false, stop: () => undefined };
  const reader = raw.body.getReader(), started = performance.now();
  let received = 0, tooSlow = false, timer: NodeJS.Timeout | undefined;
  const stop = () => clearTimeout(timer);
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      // Waits until the moment the average would reach the minimum if nothing more came, then looks again.
      const check = () => {
        const left = Math.max(pace.graceMs, received / pace.bytesPerSecond * 1000) - (performance.now() - started);
        if (left > 0) { timer = setTimeout(check, Math.ceil(left)); return; }
        tooSlow = true;
        controller.error(new Error('The upload arrived too slowly'));
      };
      check();
    },
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (tooSlow) return;
        if (done) { stop(); controller.close(); return; }
        received += value.byteLength;
        controller.enqueue(value);
      } catch (error) { stop(); if (!tooSlow) controller.error(error); }
    },
    cancel(reason) { stop(); return reader.cancel(reason); },
  }, { highWaterMark: 0 });
  const init: RequestInit & { duplex: 'half' } = { body, duplex: 'half' };
  context.req.raw = new Request(raw, init);
  return { tooSlow: () => tooSlow, stop };
}

/**
 * Limits how many large uploads run at once. It goes first in a route's middleware: before anything that reads the body
 * (`bodyLimit`, the form's validator), and before the route's rate limit, so a refusal costs none of that budget. An
 * upload over a limit is refused at once with the `busy` reason, never queued, and its body is not read. The slot is
 * held until the route has answered, failed or lost its client, whose unfinished body fails to read. A login gets one
 * slot at a time, and an upload slower than `pace` is ended. The pace is an average from the upload's start, so one that
 * sends most of its body quickly and then stalls keeps its slot for as long as a steady one of that size may take.
 * For `slowLoginMs` after an upload is ended as too slow, its login can't take a slot that would leave its gym none free,
 * so two slow logins can't hold both of a gym's slots again and again; while the gym has no large upload running it
 * uploads as before.
 */
export function createUploadLimit(limits: UploadLimits, pace: UploadPace = uploadPace): MiddlewareHandler<RequestEnvironment> {
  if (!(Number.isSafeInteger(limits.perGym) && limits.perGym > 0 && Number.isSafeInteger(limits.install) && limits.install > limits.perGym))
    throw new Error('A gym\'s upload limit must be a positive integer below the install\'s');
  if (!(pace.graceMs > 0 && pace.bytesPerSecond > 0)) throw new Error('An upload\'s pace must be positive');
  const running = new Map<string, number>(), logins = new Set<string>();
  // The gym's logins whose upload was ended as too slow, each with the time that stops counting. Each of those uploads
  // held a slot for the grace period at least and the expired ones are dropped here, so there are never many.
  const slow = new Map<string, number>();
  let total = 0;
  return async (context, next) => {
    if (isSmall(context)) return next();
    const { gym: { gymId }, principal, clock } = context.get('context'), own = running.get(gymId) ?? 0;
    const login = 'userId' in principal ? `${gymId}:${principal.userId}` : null;
    const now = clock.now().getTime();
    for (const [marked, until] of slow) if (until <= now) slow.delete(marked);
    // Beside another upload of the gym, the one that would leave it no free slot.
    const takesLast = own > 0 && own === limits.perGym - 1;
    if (total >= limits.install || own >= limits.perGym || (login && (logins.has(login) || (takesLast && slow.has(login)))))
      throw new AppError('rate_limited', pdfText('uploadsBusy'), { reason: [busyReason] });
    total++; running.set(gymId, own + 1);
    if (login) logins.add(login);
    let paced: ReturnType<typeof holdToPace> | undefined;
    try {
      paced = holdToPace(context, pace);
      await next();
    } finally {
      paced?.stop();
      total--;
      if (login) logins.delete(login);
      if (login && paced?.tooSlow()) slow.set(login, clock.now().getTime() + slowLoginMs);
      const left = running.get(gymId)! - 1;
      if (left > 0) running.set(gymId, left); else running.delete(gymId);
    }
    // Whatever was reading the body has answered that it couldn't be read; this says why.
    if (paced?.tooSlow()) throw new AppError('invalid_request', pdfText('uploadsSlow'), { reason: [slowUploadReason] });
  };
}
/** The one limit every upload route that takes files of up to 10 MiB shares. */
export const largeUploadLimit = createUploadLimit(uploadLimits);
