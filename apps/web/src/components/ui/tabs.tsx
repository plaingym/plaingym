// SPDX-License-Identifier: AGPL-3.0-only
import type { ComponentProps } from 'react';
import { cn } from '../../lib/utils.js';
import { Button } from './button.js';

/** The row of a page's tabs or section switcher, with the line they stand on. */
export const tabListClass = 'flex gap-x-1 border-b border-border';

/**
 * One tab of a page: plain text, with a line in the primary color under the current one, so it never reads as a filled
 * action beside it. The caller gives the meaning (`role="tab"` with `aria-selected`, or `aria-pressed`). The focus ring
 * is inset, so a row that scrolls doesn't cut it off.
 */
export function Tab({ current, className, ...props }: ComponentProps<typeof Button> & { current: boolean }) {
  return <Button variant="ghost" className={cn('rounded-b-none border-b-2 transition-none focus-visible:ring-inset',
    current ? 'border-primary text-primary' : 'border-transparent text-muted-foreground', className)} {...props} />;
}
