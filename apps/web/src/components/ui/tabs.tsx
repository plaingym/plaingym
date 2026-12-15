// SPDX-License-Identifier: AGPL-3.0-only
import type { ComponentProps } from 'react';
import { cn } from '../../lib/utils.js';
import { Button } from './button.js';

/** The row of a page's tabs or section switcher, with the line they stand on. */
export const tabListClass = '-mx-1 flex gap-x-1 overflow-x-auto border-b border-border px-1 pt-1';

/** Scroll the active tab (`aria-selected="true"` or `aria-pressed="true"`) into view inside its strip without moving the page. */
export function scrollCurrentTab(box: HTMLElement | null) {
  const tab = box?.querySelector('[aria-selected="true"], [aria-pressed="true"]');
  if (!box || !tab) return;
  const outer = box.getBoundingClientRect(), inner = tab.getBoundingClientRect();
  if (inner.left < outer.left) box.scrollLeft -= outer.left - inner.left;
  else if (inner.right > outer.right) box.scrollLeft += inner.right - outer.right;
}

/**
 * One tab of a page: plain text, with a line in the primary color under the current one, so it never reads as a filled
 * action beside it. The caller gives the meaning (`role="tab"` with `aria-selected`, or `aria-pressed`). The focus ring
 * is inset, so a row that scrolls doesn't cut it off.
 */
export function Tab({ current, className, ...props }: ComponentProps<typeof Button> & { current: boolean }) {
  return <Button variant="ghost" className={cn('shrink-0 whitespace-nowrap rounded-b-none border-b-2 transition-none focus-visible:ring-inset',
    current ? 'border-primary text-primary' : 'border-transparent text-muted-foreground', className)} {...props} />;
}
