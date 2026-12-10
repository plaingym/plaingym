// SPDX-License-Identifier: AGPL-3.0-only
import type { WebRegistration } from '../../lib/registries.js';
import { CredentialsTab, useCredentialTypesListed } from './member-tab.js';
import { CredentialsSettingsSection } from './settings.js';

/** The member tab shows only once the gym has a credential type the person may see; the settings section always lists. */
export const registration: WebRegistration = {
  settingsSections: [{
    id: 'settingsSections.credentials', labelKey: 'credentials/settings:title',
    permission: { kind: 'staff', capability: 'settings.manage' }, enabled: true, component: CredentialsSettingsSection,
  }],
  memberTabs: [{
    id: 'memberTabs.credentials', labelKey: 'credentials/records:title',
    permission: { kind: 'staff', capability: 'credentials.read' }, enabled: true, component: CredentialsTab,
    listed: useCredentialTypesListed,
  }],
};
