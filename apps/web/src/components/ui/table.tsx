// SPDX-License-Identifier: AGPL-3.0-only
import type { ComponentProps } from 'react';
import { cn } from '../../lib/utils.js';
/** Lets a wide table scroll inside its own box instead of the page. The region is focusable so keyboard users can scroll it. */
export function TableContainer({ label, className, ...props }: ComponentProps<'div'> & { label: string }) {
  return <div role="region" aria-label={label} tabIndex={0}
    className={cn('overflow-x-auto rounded-xl border border-border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring', className)} {...props} />;
}
/**
 * Stacked rows for phones: each item is a card; switch to a table from `md` where columns fit. With no rows it takes no
 * room, so its border doesn't draw a stray line under an empty state.
 */
export function StackedList({ className, ...props }: ComponentProps<'ul'>) {
  return <ul className={cn('divide-y divide-border rounded-xl border border-border empty:hidden', className)} {...props} />;
}
export function StackedItem({ className, ...props }: ComponentProps<'li'>) {
  return <li className={cn('flex flex-col gap-1 p-4', className)} {...props} />;
}
/**
 * Status and tag labels. The neutral tone (an open invoice) is outlined and the success tone (paid, active) is tinted
 * with its own edge, so the two don't read as one.
 */
export function Badge({ tone = 'default', className, ...props }: ComponentProps<'span'> & { tone?: 'default' | 'success' | 'warning' | 'destructive' | 'muted' }) {
  const tones = {
    default: 'bg-background text-foreground ring-1 ring-inset ring-border', success: 'bg-success/10 text-success ring-1 ring-inset ring-success/50', warning: 'bg-warning/10 text-warning',
    destructive: 'bg-destructive/10 text-destructive', muted: 'bg-muted text-muted-foreground',
  };
  return <span className={cn('inline-flex shrink-0 items-center rounded-full wrap-normal px-2.5 py-0.5 text-xs font-medium', tones[tone], className)} {...props} />;
}
