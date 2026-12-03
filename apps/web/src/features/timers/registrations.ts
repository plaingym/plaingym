// SPDX-License-Identifier: AGPL-3.0-only
import type { WebRegistration } from '../../lib/registries.js';
import { TimersSettings } from './settings.js';

export const registration: WebRegistration = {
  settingsSections: [{
    id: 'settingsSections.timers.settings', labelKey: 'timers/settings:title',
    permission: { kind: 'staff', capability: 'timers.manage' },
    enabled: true, component: TimersSettings,
  }],
};
