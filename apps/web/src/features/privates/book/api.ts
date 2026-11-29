// SPDX-License-Identifier: AGPL-3.0-only
import { membersContracts, privatesBookingContracts, type PrivateBookingRequest } from '@plaingym/shared/contracts';
import { refusalError } from '../../../lib/api.js';
import { parseResponse } from '../../../lib/response.js';

const contracts = privatesBookingContracts;
async function request(path: string, query: Record<string, string | number> = {}, body?: unknown) {
  const params = new URLSearchParams(Object.entries(query).map(([key, value]) => [key, String(value)]));
  const response = await fetch(path + (params.size ? '?' + params : ''), { method: body === undefined ? 'GET' : 'POST',
    credentials: 'same-origin', redirect: 'error', headers: { Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  if (!response.ok) throw await refusalError(response, 'private_booking_failed');
  return response.json() as Promise<unknown>;
}
/** The staff booking screen's calls. */
export const privateBookingClient = {
  async members(search: string) {
    return parseResponse(membersContracts.listMembers.response, await request(membersContracts.listMembers.path, { search, limit: 20, offset: 0 })).data;
  },
  async options(memberId: string) { return parseResponse(contracts.options.response, await request(contracts.options.path, { memberId })).data; },
  /** One local calendar date's open starts of the type, with each free instructor. */
  async openTimes(lessonTypeId: string, date: string) {
    return parseResponse(contracts.openTimes.response, await request(contracts.openTimes.path, { lessonTypeId, from: date, to: date })).data;
  },
  async book(input: PrivateBookingRequest) {
    return parseResponse(contracts.book.response, await request(contracts.book.path, {}, contracts.book.body.parse(input))).data;
  },
};
export type PrivateBookingClient = Pick<typeof privateBookingClient, keyof typeof privateBookingClient>;
