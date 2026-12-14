// SPDX-License-Identifier: AGPL-3.0-only
import type { WebRegistration } from '../../lib/registries.js';
import { WebsiteSettings } from './settings.js';
import { WebsiteDesignSettings } from './design.js';

/** Owners can prepare the website before enabling its public pages. */
export const registration: WebRegistration = {
  settingsSections: [
    {
      id: 'settingsSections.website',
      labelKey: 'website/website:title',
      permission: { kind: 'staff', capability: 'settings.manage' },
      enabled: true,
      component: WebsiteSettings,
    },
    {
      id: 'settingsSections.website.design',
      labelKey: 'website/design:title',
      permission: { kind: 'staff', capability: 'settings.manage' },
      enabled: true,
      component: WebsiteDesignSettings,
    },
  ],
};
