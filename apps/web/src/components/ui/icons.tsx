// SPDX-License-Identifier: AGPL-3.0-only
import type { ComponentProps } from 'react';
import { cn } from '../../lib/utils.js';
/** Small inline icons. Decorative by default: pair them with visible or aria-label text. */
function Icon({ className, children, ...props }: ComponentProps<'svg'>) {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round"
    aria-hidden="true" focusable="false" className={cn('size-5 shrink-0', className)} {...props}>{children}</svg>;
}
export function MenuIcon(props: ComponentProps<'svg'>) {
  return <Icon {...props}><path d="M4 6h16M4 12h16M4 18h16" /></Icon>;
}
export function MoreIcon(props: ComponentProps<'svg'>) {
  return <Icon {...props}><path d="M5 12h.01M12 12h.01M19 12h.01" strokeWidth={3} /></Icon>;
}
export function CloseIcon(props: ComponentProps<'svg'>) {
  return <Icon {...props}><path d="M6 6l12 12M18 6L6 18" /></Icon>;
}
export function UserIcon(props: ComponentProps<'svg'>) {
  return <Icon {...props}><circle cx="12" cy="8" r="4" /><path d="M4 21a8 8 0 0 1 16 0" /></Icon>;
}
export function ChevronDownIcon(props: ComponentProps<'svg'>) {
  return <Icon {...props}><path d="M6 9l6 6 6-6" /></Icon>;
}
export function AlertIcon(props: ComponentProps<'svg'>) {
  return <Icon {...props}><circle cx="12" cy="12" r="9" /><path d="M12 8v5M12 16h.01" /></Icon>;
}
export function HelpIcon(props: ComponentProps<'svg'>) {
  return <Icon {...props}><circle cx="12" cy="12" r="9" /><path d="M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .8-1 1.5v.2M12 17h.01" /></Icon>;
}
export function InboxIcon(props: ComponentProps<'svg'>) {
  return <Icon {...props}><path d="M4 13l2-8h12l2 8v6H4z" /><path d="M4 13h5l1 2h4l1-2h5" /></Icon>;
}
export function CheckIcon(props: ComponentProps<'svg'>) {
  return <Icon {...props}><circle cx="12" cy="12" r="9" /><path d="m8 12 3 3 5-6" /></Icon>;
}
