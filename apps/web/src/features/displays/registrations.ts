// SPDX-License-Identifier: AGPL-3.0-only
import type { WebRegistration } from '../../lib/registries.js';
import { GymDisplaysSettings } from './settings.js';

export const registration: WebRegistration = {
  settingsSections: [{
    id: 'settingsSections.displays.link', labelKey: 'displays/link:title',
    permission: { kind: 'staff', capability: 'displays.manage' },
    enabled: true, component: GymDisplaysSettings,
  }],
};
