// SPDX-License-Identifier: AGPL-3.0-only
import type { WebRegistration } from '../../../../lib/registries.js';
import { PortalPrivatePacks } from './page.js';

export const registration: WebRegistration = {
  portalNav: [
    {
      id: 'portalNav.privates.packs',
      labelKey: 'privates/portal-packs:nav',
      permission: { kind: 'member', capability: 'bookings.self' },
      enabled: true,
      href: '/portal/privates/packs',
      order: 45,
      moduleId: 'privates',
    },
  ],
  portalPages: [
    {
      id: 'portalPages.privates.packs',
      labelKey: 'privates/portal-packs:title',
      permission: { kind: 'member', capability: 'bookings.self' },
      enabled: true,
      component: PortalPrivatePacks,
      moduleId: 'privates',
    },
  ],
};
