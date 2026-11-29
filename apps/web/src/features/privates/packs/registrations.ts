// SPDX-License-Identifier: AGPL-3.0-only
import type { WebRegistration } from '../../../lib/registries.js';
import { PrivateCreditsTab } from './member-tab.js';
import { PrivatePacksSection } from './section.js';

/**
 * The pack catalog is listed only while the gym has private lessons on, as the lesson types it needs are. A member's
 * private lesson credits stay listed while they're off, so staff still see what was sold.
 */
export const registration: WebRegistration = {
  settingsSections: [{
    id: 'settingsSections.privates.packs', labelKey: 'privates/packs:catalogTitle', moduleId: 'privates',
    permission: { kind: 'staff', capability: 'privates.manage' }, enabled: true, component: PrivatePacksSection,
  }],
  memberTabs: [{ id: 'memberTabs.privates.packs', labelKey: 'privates/packs:tabTitle',
    permission: { kind: 'staff', capability: 'billing.read' }, enabled: true, component: PrivateCreditsTab }],
};
