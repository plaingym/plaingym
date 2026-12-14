// SPDX-License-Identifier: AGPL-3.0-only
import { useEffect } from 'react';
import { applyThemeChoice, readThemeChoice, syncThemeColor } from '../lib/theme.js';
import { useBootstrap } from './context.js';

/**
 * The gym's brand on the member portal and the kiosk, while either is open: its stylesheet, which the server builds,
 * and the light or dark look its colors set. A gym without brand tokens changes nothing, and the admin keeps the
 * app's look.
 */
export function useBrandTheme(): void {
  const brand = useBootstrap().data?.gym.brand, version = brand?.version, scheme = brand?.scheme;
  useEffect(() => {
    if (version === undefined) return;
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = '/public/pages/theme.css?screen=app&v=' + version;
    link.dataset.brand = '';
    document.head.append(link);
    return () => link.remove();
  }, [version]);
  useEffect(() => {
    if (!scheme) return;
    const root = document.documentElement;
    const fix = () => {
      root.classList.remove('theme-system', 'light', 'dark');
      root.classList.add(scheme);
      syncThemeColor(scheme);
    };
    fix();
    // The theme choice is applied again when the account menu mounts or another tab changes it.
    const observer = new MutationObserver(() => { if (!root.classList.contains(scheme)) fix(); });
    observer.observe(root, { attributes: true, attributeFilter: ['class'] });
    return () => { observer.disconnect(); applyThemeChoice(readThemeChoice()); };
  }, [scheme]);
}
