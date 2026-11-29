// SPDX-License-Identifier: AGPL-3.0-only
import type { WebRegistration } from '../../../lib/registries.js';
import { PortalPrivatesView } from './portal.js';

/** Staff keep the list while the gym has private lessons off; the portal's page exists only while they're on. */
export const registration: WebRegistration = {
  adminNav: [{ id: 'adminNav.privates', labelKey: 'privates/list:title',
    permission: { kind: 'staff', capability: 'privates.teach' }, enabled: true, href: '/admin/privates' }],
  portalNav: [{ id: 'portalNav.privates', labelKey: 'privates/list:portalTitle',
    permission: { kind: 'member', capability: 'bookings.self' }, enabled: true, moduleId: 'privates', href: '/portal/privates' }],
  portalPages: [{ id: 'portalPages.privates', labelKey: 'privates/list:portalTitle',
    permission: { kind: 'member', capability: 'bookings.self' }, enabled: true, moduleId: 'privates', component: PortalPrivatesView }],
};
