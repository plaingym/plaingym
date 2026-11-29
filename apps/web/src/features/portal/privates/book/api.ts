// SPDX-License-Identifier: AGPL-3.0-only
import { portalPrivatesBookingContracts as contracts, type PortalPrivateBookingOptions, type PortalPrivateBookingRequest,
  type PrivateBooking, type PrivateOpenTime } from '@plaingym/shared/contracts';
import type { PortalScope } from '../../household/api.js';

/** The portal booking screen's calls, each checked to answer for the open household. */
export interface PortalPrivateBookingClient {
  options(scope: PortalScope, memberId: string): Promise<PortalPrivateBookingOptions>;
  /** One local calendar date's open starts of the type, with each free instructor. */
  openTimes(scope: PortalScope, lessonTypeId: string, date: string): Promise<PrivateOpenTime[]>;
  book(scope: PortalScope, input: PortalPrivateBookingRequest): Promise<{ booking: PrivateBooking; checkoutUrl?: string | undefined }>;
}
export const portalPrivateBookingClient: PortalPrivateBookingClient = {
  async options(scope, memberId) { return scope.own(await scope.call(contracts.options, undefined, undefined, { memberId })).data; },
  async openTimes(scope, lessonTypeId, date) {
    return scope.own(await scope.call(contracts.openTimes, undefined, undefined, { lessonTypeId, from: date, to: date })).data;
  },
  async book(scope, input) { return scope.own(await scope.call(contracts.book, input)).data; },
};
