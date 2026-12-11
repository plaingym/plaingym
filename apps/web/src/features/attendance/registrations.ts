// SPDX-License-Identifier: AGPL-3.0-only
import type { WebRegistration } from '../../lib/registries.js';
import { MemberAttendancePanel } from './panels.js';

// The session dialog's check-ins share one list with its bookings, registered by the bookings feature.
export const registration: WebRegistration = {
  memberTabs: [
    {
      id: 'memberTabs.attendance',
      labelKey: 'attendance/attendance:title',
      permission: { kind: 'staff', capability: 'attendance.manage' },
      enabled: true,
      component: MemberAttendancePanel,
    },
  ],
};
