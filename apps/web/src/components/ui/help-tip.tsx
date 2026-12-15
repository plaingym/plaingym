// SPDX-License-Identifier: AGPL-3.0-only
import { useRef, type ReactNode } from 'react';
import * as Popover from '@radix-ui/react-popover';
import { t } from '../../lib/i18n.js';
import { cn } from '../../lib/utils.js';
import { Button } from './button.js';
import { HelpIcon } from './icons.js';

/** Elements a tap acts on, so a tap on one keeps focus away from the HelpTip's button. */
const controls = 'a[href], button, input, select, textarea, summary, [tabindex]:not([tabindex="-1"]), [contenteditable="true"]';

/**
 * A 44 px "More about <label>" button that opens longer help in a popover. Put it beside the label,
 * heading or summary it explains (`docs/ui-guidelines.md`, Text density), never inside a `label`, `summary` or `p`:
 * the popover renders where the button is, and inside a label its text would join the field's name.
 *
 * It opens on click, tap, Enter or Space, never on hover. Escape or a tap outside closes it, and focus goes
 * back to the button unless the tap moved it to another control. The popover renders in place, not in a
 * portal, so inside a modal `Dialog` it stays in the dialog's top layer and focus containment, and the
 * Escape that closes it doesn't also close the dialog.
 */
export function HelpTip({ label, children, className }: {
  /** The visible label, heading or summary this help explains; the button reads "More about <label>". */
  label: string;
  children: ReactNode;
  /** Classes for the button, not its wrapper: margins move it in its row, but `ml-auto` or `hidden` won't. */
  className?: string;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const tapped = useRef<Element | null>(null);
  return <span className="inline-flex shrink-0">
    <Popover.Root>
      <Popover.Trigger asChild>
        <Button ref={trigger} variant="ghost" size="icon" aria-label={t('shell/shell:moreAbout', { label })}
          className={cn('shrink-0 text-muted-foreground', className)}><HelpIcon /></Button>
      </Popover.Trigger>
      <Popover.Content aria-label={label} side="bottom" align="start" sideOffset={4} collisionPadding={8}
        onPointerDownOutside={event => {
          const target = event.detail.originalEvent.target;
          tapped.current = target instanceof Element ? target : null;
        }}
        onCloseAutoFocus={event => {
          // A tap on another control keeps focus there; otherwise focus returns to the button instead of the page.
          // Some browsers don't focus a button on click, so the tapped control counts even when focus isn't on it.
          event.preventDefault();
          const other = tapped.current;
          tapped.current = null;
          if (other?.isConnected && !trigger.current?.contains(other) && other.closest(controls)) return;
          const active = document.activeElement;
          if (!active || active === document.body || !active.isConnected) trigger.current?.focus({ preventScroll: true });
        }}
        className="z-50 w-max max-w-[min(20rem,calc(100vw-1rem))] space-y-2 rounded-md border border-border bg-card p-3 text-sm text-card-foreground shadow-lg outline-none">
        {children}
      </Popover.Content>
    </Popover.Root>
  </span>;
}
