// SPDX-License-Identifier: AGPL-3.0-only
import { createHmac, timingSafeEqual } from 'node:crypto';
import { AppError } from '@plaingym/shared';
import { displayPagePath, leaderboardPhotoReferenceSchema } from '@plaingym/shared/contracts';
import { logWarn } from '../../core/log.js';
import type { Uploads } from '../../infra/storage/index.js';
import type { LeaderboardPhotoSource, WeeklyLeaderboard } from './leaderboard.js';

/**
 * A photo reference is made for the hour the page was read in and answers through the next hour too, so a page read
 * just before the hour turns still loads its photos; the page reads the board every minute and gets fresh ones.
 */
export const leaderboardPhotoWindowMs = 60 * 60 * 1000;
/** The types a member photo is stored as; a stored object of any other type is not served. */
const photoTypes: ReadonlySet<string> = new Set(['image/jpeg', 'image/png', 'image/webp']);
/** The gym's uploads, which the photos are read from. */
export type LeaderboardPhotoUploads = (gymId: string) => Promise<Pick<Uploads, 'head' | 'get'>>;

const windowOf = (now: Date) => Math.floor(now.getTime() / leaderboardPhotoWindowMs);
const notFound = (): never => { throw new AppError('not_found', 'Not found.'); };
function sameReference(made: string, presented: string): boolean {
  const a = Buffer.from(made, 'utf8'), b = Buffer.from(presented, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * A photo's reference in its path: an HMAC-SHA256 keyed by the display link's token over the gym, the member, the
 * stored photo's key and the hour. It names none of them, and another hour, another photo, another gym or a new
 * link token makes another.
 */
export function leaderboardPhotoReference(token: string, gymId: string, source: LeaderboardPhotoSource, window: number): string {
  return createHmac('sha256', token).update(['leaderboard-photo', gymId, source.memberId, source.photoKey, String(window)].join('\n'))
    .digest('base64url');
}

/** Each photo's path under the display link `token`, for a page read at `now` (the query's `photo` option). */
export function leaderboardPhotoPaths(token: string, gymId: string, now: Date): (source: LeaderboardPhotoSource) => string {
  const window = windowOf(now);
  return (source) => displayPagePath(token, 'leaderboardPhoto', leaderboardPhotoReference(token, gymId, source, window));
}

/**
 * The photo `reference` names, read from the gym's uploads. The board's entries are read again by the page's own
 * rules, and the reference must be the photo of one of them, made this hour or the last under this display link:
 * once the member opts out, is hidden or erased, removes or replaces their photo or leaves the board, or the link is
 * replaced, it is not found. The stored object must still be there, under the member's own photo prefix in the gym's
 * uploads, and be an image. Storage that can't be reached or read answers not found too, with one log line naming the
 * gym and the error, never the link or the stored key.
 */
export async function readLeaderboardPhoto(input: { query: WeeklyLeaderboard; uploadsFor: LeaderboardPhotoUploads; gymId: string;
  timezone: string; token: string; reference: string; includeMinors: boolean; now: Date }) {
  const { gymId, token, reference } = input;
  if (!leaderboardPhotoReferenceSchema.safeParse(reference).success) notFound();
  const window = windowOf(input.now), found: LeaderboardPhotoSource[] = [];
  await input.query(gymId, input.timezone, { includeMinors: input.includeMinors, now: input.now, entriesOnly: true, photo: (source) => {
    if ([window, window - 1].some((each) => sameReference(leaderboardPhotoReference(token, gymId, source, each), reference))) found.push(source);
    return '';
  } });
  const source = found[0];
  // Only the member's own photos, as the member photo upload stores them, are ever read.
  if (!source || !source.photoKey.startsWith(`${gymId}/members/${source.memberId}/`)) return notFound();
  const stored = await readStored(input.uploadsFor, gymId, source.photoKey);
  return stored ?? notFound();
}

/** The stored image at `key` in the gym's uploads, or null when it is gone, isn't an image or can't be read. */
async function readStored(uploadsFor: LeaderboardPhotoUploads, gymId: string, key: string) {
  try {
    const uploads = await uploadsFor(gymId), info = await uploads.head(key);
    if (!info || info.deletedAt || !photoTypes.has(info.contentType)) return null;
    const body = await uploads.get(key);
    return body ? { body, contentType: info.contentType, bytes: info.size } : null;
  } catch (error) {
    // The page then shows the member's initials, as it does for a photo that is gone.
    logWarn('displays.leaderboard.photo_unreadable', { gymId }, error);
    return null;
  }
}

let configured: LeaderboardPhotoUploads | undefined;
/** The runtime passes the gym's uploads before serving requests; until then the board shows initials only. */
export function configureLeaderboardPhotos(options: { uploadsFor: LeaderboardPhotoUploads }): void {
  configured = options.uploadsFor;
}
/** The uploads the runtime configured, if any. */
export const configuredLeaderboardPhotos = (): LeaderboardPhotoUploads | undefined => configured;
