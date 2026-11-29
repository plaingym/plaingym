// SPDX-License-Identifier: AGPL-3.0-only
import type { WebRegistration } from '../../../lib/registries.js';
// Listed only while the gym has private lessons on; the routes themselves don't depend on it.
export const registration: WebRegistration = {
  adminNav: [{ id: 'adminNav.privatesAvailability', labelKey: 'privates/availability:title', moduleId: 'privates',
    permission: { kind: 'staff', capability: 'privates.teach' }, enabled: true, href: '/admin/privates/availability' }],
};
