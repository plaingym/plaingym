// SPDX-License-Identifier: AGPL-3.0-only
import type { ComponentProps } from 'react';
import { cn } from '../../lib/utils.js';

/** A field group's subheading: heavier than body text and larger than its fields' labels. */
export function Legend({ className, ...props }: ComponentProps<'legend'>) {
  return <legend className={cn('mb-1 text-base font-semibold', className)} {...props} />;
}
