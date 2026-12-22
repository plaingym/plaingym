// SPDX-License-Identifier: AGPL-3.0-only
import { forGym } from '@plaingym/db';
import { readModuleSettings } from '../../areas/settings/module-settings.js';
import { publicContact } from './contact.js';

/**
 * The gym's published contact alone, in its own short transaction, for the wording of a refusal or a retry page. It reads
 * less than the public branding, since these show while a limit is being hit.
 */
export const publicContactReader = (scope: typeof forGym = forGym) => (gymId: string) =>
  scope(gymId, async tx => publicContact((await readModuleSettings(tx, gymId, 'website')).value));
