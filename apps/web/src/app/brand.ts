// SPDX-License-Identifier: AGPL-3.0-only
import { useLayoutEffect } from 'react';
import { applyThemeChoice, readThemeChoice, syncThemeColor } from '../lib/theme.js';
import { useBootstrap } from './context.js';

function removeBrandLinks(keep?: HTMLLinkElement): void {
  for (const el of document.head.querySelectorAll('link[data-brand]')) {
    if (el !== keep) el.remove();
  }
}

/**
 * The gym's brand on the member portal and the kiosk, while either is open: its stylesheet, which the server builds,
 * and the light or dark look its colors set. A gym without brand tokens changes nothing, and the admin keeps the
 * app's look.
 */
export function useBrandTheme(): void {
  const brand = useBootstrap().data?.gym.brand, version = brand?.version, scheme = brand?.scheme;
  useLayoutEffect(() => () => removeBrandLinks(), []);
  useLayoutEffect(() => {
    if (version === undefined) {
      removeBrandLinks();
      return;
    }
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = '/public/pages/theme.css?screen=app&v=' + version;
    link.dataset.brand = '';
    let loaded = false;
    const onLoad = () => {
      loaded = true;
      removeBrandLinks(link);
    };
    const onError = () => {
      link.remove();
    };
    link.addEventListener('load', onLoad);
    link.addEventListener('error', onError);
    document.head.append(link);
    return () => {
      link.removeEventListener('load', onLoad);
      link.removeEventListener('error', onError);
      if (!loaded && document.head.querySelectorAll('link[data-brand]').length > 1) {
        link.remove();
      }
    };
  }, [version]);
  useLayoutEffect(() => {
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
