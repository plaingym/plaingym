// SPDX-License-Identifier: AGPL-3.0-only
import { useCallback, useEffect, useRef } from 'react';

/** The ring for a heading or section that only a script focuses. */
export const focusTargetClass = 'rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

/**
 * Keeps the keyboard focus when a health list's failed-read notice goes away. Put `notice` on an element around the
 * notice and `target` on the list or its heading. If the notice held the focus when it was removed, the focus moves to
 * `target`, or, when the read left no list to show, to what was around the notice, such as its tile.
 */
export function useNoticeFocus<T extends HTMLElement>() {
  const target = useRef<T>(null), left = useRef<HTMLElement[]>([]);
  // The same function on every render, so its cleanup runs only when the notice is removed, while the focus is still in it.
  const notice = useCallback((node: HTMLElement | null) => () => {
    if (!node?.contains(document.activeElement)) return;
    const around: HTMLElement[] = [];
    for (let next = node.parentElement; next; next = next.parentElement) around.push(next);
    left.current = around;
  }, []);
  useEffect(() => {
    if (!left.current.length) return;
    const next = target.current ?? left.current.find(element => element.isConnected);
    left.current = [];
    if (!next) return;
    if (!next.hasAttribute('tabindex')) next.tabIndex = -1;
    // Without scrolling: this can be a 60 second poll, long after the page was scrolled away from the list.
    next.focus({ preventScroll: true });
  });
  return { notice, target };
}
