// SPDX-License-Identifier: AGPL-3.0-only
import type { ComponentProps, ReactNode } from 'react';
import { cn } from '../../lib/utils.js';
import { ChevronDownIcon } from './icons.js';

/**
 * The classes of a disclosure's parts (`docs/ui-guidelines.md`, Text density). The group is named, so a
 * closed disclosure inside an open one keeps its closed chevron.
 */
export const disclosureClasses = {
  root: 'group/disclosure',
  summary: 'flex min-h-11 cursor-pointer list-none items-center gap-2 rounded-md text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden',
  icon: '-rotate-90 text-muted-foreground transition-transform rtl:rotate-90 group-open/disclosure:rotate-0 rtl:group-open/disclosure:rotate-0',
  body: 'space-y-2 pb-2 ps-7 text-sm text-muted-foreground',
} as const;

/**
 * Explanation a person can open when they want it: a native `details`, closed by default, whose summary is a
 * 44 px target. Never hide an error or a consequence a person must see before acting in one.
 */
export function Disclosure({ summary, children, className, ...props }:
  Omit<ComponentProps<'details'>, 'children' | 'open'> & { summary: ReactNode; children: ReactNode }) {
  return <details className={cn(disclosureClasses.root, className)} {...props}>
    <summary className={disclosureClasses.summary}><ChevronDownIcon className={disclosureClasses.icon} />{summary}</summary>
    <div className={disclosureClasses.body}>{children}</div>
  </details>;
}
