// SPDX-License-Identifier: AGPL-3.0-only
import type { WebRegistration } from '../../../lib/registries.js';
import { PrivateLessonSettings } from '../../settings/private-lessons.js';

export const registration: WebRegistration = {
  // No moduleId: this section turns private lessons on, so it shows while they are off.
  settingsSections: [{ id: 'settingsSections.settings.private-lessons', labelKey: 'settings/private-lessons:title',
    permission: { kind: 'staff', capability: 'settings.manage' }, enabled: true, component: PrivateLessonSettings }],
};
