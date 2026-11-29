// SPDX-License-Identifier: AGPL-3.0-only
import type { WebRegistration } from '../../../lib/registries.js';
export const registration: WebRegistration = {
  adminNav: [{ id: 'adminNav.privates.book', labelKey: 'privates/booking:navTitle', moduleId: 'privates',
    permission: { kind: 'staff', capability: 'privates.book' }, enabled: true, href: '/admin/privates/book' }],
};
