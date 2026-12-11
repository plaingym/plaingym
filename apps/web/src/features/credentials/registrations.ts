// SPDX-License-Identifier: AGPL-3.0-only
import type { WebRegistration } from '../../lib/registries.js';
import { CredentialsTab, useCredentialTypesListed } from './member-tab.js';
import { PortalCredentialsView } from './portal-page.js';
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
  portalNav: [{
    id: 'portalNav.credentials', labelKey: 'credentials/submissions:portalTitle',
    permission: { kind: 'member', capability: 'credentials.self' }, enabled: true, href: '/portal/credentials', order: 55,
    // Only in a gym that keeps credentials for members; the page still answers when reached directly.
    listed: facts => facts.memberCredentials === true,
  }],
  portalPages: [{
    id: 'portalPages.credentials', labelKey: 'credentials/submissions:portalTitle',
    permission: { kind: 'member', capability: 'credentials.self' }, enabled: true, component: PortalCredentialsView,
  }],
};
