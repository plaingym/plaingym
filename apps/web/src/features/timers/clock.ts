// SPDX-License-Identifier: AGPL-3.0-only

const pad = (value: number) => String(value).padStart(2, '0');
/** A length in whole seconds as `m:ss`, or `h:mm:ss` from an hour up. */
export function formatClock(totalSeconds: number): string {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(seconds / 3600), minutes = Math.floor(seconds / 60) % 60;
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds % 60)}` : `${Math.floor(seconds / 60)}:${pad(seconds % 60)}`;
}
/** A length as the `m:ss` text a field holds, minutes running past 59, so `parseClock` reads it back. */
export const formatMinutes = (totalSeconds: number) => `${Math.floor(totalSeconds / 60)}:${pad(totalSeconds % 60)}`;
/** One read's estimate of the server's clock minus this browser's, and the read's round trip. */
export interface ClockSample { readonly offset: number; readonly trip: number }
/**
 * Adds a read of the server's time, sent and received at these browser times, to the last ten, and gives the offset
 * of the quickest of them, as a timer screen does: a quick read pins the server's time closest, and one held offset
 * keeps a countdown from jumping with each read.
 */
export function sampleClock(samples: readonly ClockSample[], serverTime: string, sentAt: number, receivedAt: number) {
  const next = [...samples, { offset: Date.parse(serverTime) - (sentAt + receivedAt) / 2, trip: receivedAt - sentAt }].slice(-10);
  return { samples: next, offset: next.reduce((best, entry) => entry.trip <= best.trip ? entry : best).offset };
}
/** Reads `m:ss` as seconds; a bare number is minutes. Null when the text is neither. */
export function parseClock(text: string): number | null {
  const value = text.trim();
  const clock = /^(\d{1,3}):([0-5]\d)$/.exec(value);
  if (clock) return Number(clock[1]) * 60 + Number(clock[2]);
  return /^\d{1,3}$/.test(value) ? Number(value) * 60 : null;
}
