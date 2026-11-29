// SPDX-License-Identifier: AGPL-3.0-only
import type { WebRegistration } from '../../../../lib/registries.js';
import { PortalPrivateBookingView } from './page.js';

/** The booking page exists only while private lessons are on; the private lessons list links to it. */
export const registration: WebRegistration = {
  portalPages: [{ id: 'portalPages.privates.book', labelKey: 'privates/portal:title',
    permission: { kind: 'member', capability: 'bookings.self' }, enabled: true, moduleId: 'privates', component: PortalPrivateBookingView }],
};
