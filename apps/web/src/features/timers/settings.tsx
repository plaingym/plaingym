// SPDX-License-Identifier: AGPL-3.0-only
import { t } from '../../lib/i18n.js';

/** Settings → Timers: the gym's round timers, their public links and their live controls. */
export function TimersSettings() {
  return <div className="min-w-0 space-y-4">
    <h2 className="text-lg font-semibold">{t('timers/settings:title')}</h2>
  </div>;
}
