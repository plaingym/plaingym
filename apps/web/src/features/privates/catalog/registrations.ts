// SPDX-License-Identifier: AGPL-3.0-only
import type { WebRegistration } from '../../../lib/registries.js';
import { PrivatesCatalogSection } from './section.js';

/** Listed only while the gym has private lessons on. */
export const registration: WebRegistration = {
  settingsSections: [{
    id: 'settingsSections.privates.catalog', labelKey: 'privates/catalog:title', moduleId: 'privates',
    permission: { kind: 'staff', capability: 'privates.manage' }, enabled: true, component: PrivatesCatalogSection,
  }],
};
