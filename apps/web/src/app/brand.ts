// SPDX-License-Identifier: AGPL-3.0-only
import { useLayoutEffect, useRef, useState } from 'react';
import { applyThemeChoice, readThemeChoice, syncThemeColor } from '../lib/theme.js';
import { peekFirstBootstrap } from '../lib/page-language.js';
import { useBootstrap } from './context.js';

/** How long a branded screen waits for the gym's stylesheet before it shows anyway. */
export const brandHoldMs = 1000;

function removeBrandLinks(keep?: HTMLLinkElement): void {
  for (const el of document.head.querySelectorAll('link[data-brand]')) {
    if (el !== keep) el.remove();
  }
}

/**
 * The gym's brand on the member portal and the kiosk, while either is open: its stylesheet, which the server builds,
 * and the light or dark look its colors set. A gym without brand tokens changes nothing, and the admin keeps the
 * app's look. Returns whether the screen may show: a branded screen waits for the stylesheet's `load` or `error`, for
 * a second at most, so its first frame is in the gym's colors. The look's class changes together with the stylesheet,
 * never ahead of it. The first render knows the brand from the answer the entry point read.
 */
export function useBrandTheme(): boolean {
  const data = useBootstrap().data ?? peekFirstBootstrap();
  const brand = data?.gym.brand, version = brand?.version, scheme = brand?.scheme;
  const [settled, setSettled] = useState(false);
  const [applied, setApplied] = useState(scheme);
  const latestScheme = useRef(scheme);
  latestScheme.current = scheme;
  useLayoutEffect(() => () => removeBrandLinks(), []);
  useLayoutEffect(() => {
    if (version === undefined) {
      removeBrandLinks();
      // A brand that comes back later starts from its own scheme, not the one this screen settled on before.
      setSettled(false);
      return;
    }
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = '/public/pages/theme.css?screen=app&v=' + version;
    link.dataset.brand = '';
    let loaded = false;
    const settle = () => {
      setSettled(true);
      setApplied(latestScheme.current);
    };
    const timer = setTimeout(settle, brandHoldMs);
    const onLoad = () => {
      loaded = true;
      removeBrandLinks(link);
      clearTimeout(timer);
      settle();
    };
    const onError = () => {
      link.remove();
      clearTimeout(timer);
      settle();
    };
    link.addEventListener('load', onLoad);
    link.addEventListener('error', onError);
    document.head.append(link);
    return () => {
      clearTimeout(timer);
      link.removeEventListener('load', onLoad);
      link.removeEventListener('error', onError);
      if (!loaded && document.head.querySelectorAll('link[data-brand]').length > 1) {
        link.remove();
      }
    };
  }, [version]);
  // Before the first stylesheet settles the held screen takes the look at once; after that it follows the stylesheet.
  const look = settled && version !== undefined ? applied : scheme;
  useLayoutEffect(() => {
    if (!look) return;
    const root = document.documentElement;
    const fix = () => {
      root.classList.remove('theme-system', 'light', 'dark');
      root.classList.add(look);
      syncThemeColor(look);
    };
    fix();
    // The theme choice is applied again when the account menu mounts or another tab changes it.
    const observer = new MutationObserver(() => { if (!root.classList.contains(look)) fix(); });
    observer.observe(root, { attributes: true, attributeFilter: ['class'] });
    return () => { observer.disconnect(); applyThemeChoice(readThemeChoice()); };
  }, [look]);
  // Once the screen has shown, a brand that arrives later never takes it away again (that would drop its state).
  const shown = useRef(false);
  if (settled || version === undefined) shown.current = true;
  return shown.current;
}
