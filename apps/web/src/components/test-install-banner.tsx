// SPDX-License-Identifier: AGPL-3.0-only
import { t } from '../lib/i18n.js';

/**
 * The row every admin, portal and kiosk screen and the sign-in page show on a local test install (the bootstrap's `testInstall`): the
 * install is for trying the app, and payments and members wait for the full setup. Nothing when `shown` is false.
 */
export function TestInstallBanner({ shown }: { shown: boolean | undefined }) {
  if (!shown) return null;
  return <div role="note" data-testid="test-install-banner" className="border-b border-warning/40 bg-warning/10 px-4 py-2 text-sm sm:px-6">
    <p className="max-w-prose"><span className="font-semibold">{t('shell/test-install:title')}</span> {t('shell/test-install:body')}</p>
  </div>;
}
