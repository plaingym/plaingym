// SPDX-License-Identifier: AGPL-3.0-only
import type { WebRegistration } from '../../lib/registries.js';
import { SessionListPanel } from '../attendance/panels.js';
import { MemberBookingsPanel } from './panels.js';

export const registration: WebRegistration = {
  memberTabs: [
    {
      id: 'memberTabs.bookings',
      labelKey: 'bookings/bookings:title',
      permission: { kind: 'staff', capability: 'bookings.manage' },
      enabled: true,
      component: MemberBookingsPanel,
    },
  ],
  sessionPanels: [
    {
      id: 'sessionPanels.bookings',
      labelKey: 'bookings/bookings:title',
      permission: { kind: 'staff', capability: 'bookings.manage' },
      enabled: true,
      // One list of the class's people: each booking and check-in together, each action behind its own permission.
      // Its rows come from the bookings session roster, whose route needs bookings.manage, so the list does too.
      component: SessionListPanel,
    },
  ],
};
