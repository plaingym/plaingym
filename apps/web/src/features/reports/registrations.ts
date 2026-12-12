// SPDX-License-Identifier: AGPL-3.0-only
import type { WebRegistration } from '../../lib/registries.js';
export const registration: WebRegistration = {
  adminNav: [{ id: 'adminNav.reports', labelKey: 'reports/screens:title',
    // Every role that reads reports reads credentials too, and front desk reads only the Credentials report.
    permission: { kind: 'staff', capability: 'credentials.read' }, enabled: true, href: '/admin/reports' }],
};
