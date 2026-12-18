// SPDX-License-Identifier: AGPL-3.0-only
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import * as Popover from '@radix-ui/react-popover';
import { cn } from '../../lib/utils.js';
import { Button } from './button.js';
import { MoreIcon } from './icons.js';

export interface RowMenuItem {
  /** The visible verb, such as "Mark lost". */
  label: string;
  /** A fuller name for screen readers when the visible label leaves out the row, such as "Mark lost: Ada Alpha". */
  ariaLabel?: string;
  onSelect(): void;
  disabled?: boolean;
  /** Shown in the destructive colour; the action itself still asks for confirmation (`docs/ui-guidelines.md`, A3). */
  destructive?: boolean;
}

/**
 * A row's "More actions" menu: the 44 px button that holds a row's actions beyond its two visible buttons
 * (`docs/ui-guidelines.md`, L3). Each item is a 44 px tall button.
 *
 * Click, tap, Enter, Space or Down arrow opens it on the first item; Up arrow opens it on the last. In the menu the
 * arrow keys, Home and End move between items, Enter or Space chooses one, and Escape or Tab closes it with focus
 * back on the button. Choosing an item closes the menu and returns focus to the button before the item runs, so a
 * dialog the item opens gives focus back to the button when it closes. The menu renders in place, not in a portal,
 * so inside a modal `Dialog` or a disabled `fieldset` it behaves like the row's other controls. An open menu closes
 * when its button becomes disabled.
 */
export function RowMenu({ label, items, disabled = false, className }: {
  /** Names the button and the menu, such as "More actions for Ada Alpha". */
  label: string;
  items: readonly RowMenuItem[];
  disabled?: boolean;
  className?: string;
}) {
  const [open, setOpen] = useState(false), [refocus, setRefocus] = useState(false), start = useRef<'first' | 'last'>('first');
  const trigger = useRef<HTMLButtonElement>(null), menu = useRef<HTMLDivElement>(null);
  const enabled = () => [...(menu.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [])];
  // The button can turn disabled under an open menu, by its own prop or by a fieldset around it, which renders
  // nothing here: the menu then closes rather than stay up with nothing to do.
  useEffect(() => {
    const button = trigger.current;
    if (!open || !button) return;
    const observer = new MutationObserver(() => { if (button.matches(':disabled')) { setRefocus(true); setOpen(false); } });
    observer.observe(button.ownerDocument.body, { subtree: true, attributes: true, attributeFilter: ['disabled'] });
    return () => observer.disconnect();
  }, [open]);
  // The closing menu's focus return does nothing on a disabled button, so once the button is enabled again it takes
  // the focus back, unless something else has it by then.
  useEffect(() => {
    const button = trigger.current;
    if (!refocus || !button) return;
    const back = () => {
      if (button.matches(':disabled')) return false;
      const active = button.ownerDocument.activeElement;
      if (!active || active === button.ownerDocument.body || !active.isConnected) button.focus({ preventScroll: true });
      setRefocus(false);
      return true;
    };
    if (back()) return;
    const observer = new MutationObserver(back);
    observer.observe(button.ownerDocument.body, { subtree: true, attributes: true, attributeFilter: ['disabled'] });
    return () => observer.disconnect();
  }, [refocus]);
  function move(event: KeyboardEvent<HTMLDivElement>) {
    const all = enabled(), at = all.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === 'ArrowDown' ? all[(at + 1) % all.length] : event.key === 'ArrowUp' ? all.at(at < 0 ? -1 : at - 1)
      : event.key === 'Home' ? all[0] : event.key === 'End' ? all.at(-1) : undefined;
    if (next) { event.preventDefault(); next.focus(); }
    else if (event.key === 'Tab') { event.preventDefault(); close(); }
  }
  function close() { trigger.current?.focus({ preventScroll: true }); setOpen(false); }
  function choose(item: RowMenuItem) { close(); item.onSelect(); }
  if (items.length === 0) return null;
  // A click, tap, Enter or Space opens on the first item; only the Up arrow opens on the last.
  return <Popover.Root open={open} onOpenChange={next => { if (next) start.current = 'first'; setOpen(next); }}>
    <Popover.Trigger asChild>
      <Button ref={trigger} variant="outline" size="icon" aria-label={label} aria-haspopup="menu" disabled={disabled}
        className={cn('shrink-0', className)}
        onKeyDown={event => {
          if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
          event.preventDefault();
          start.current = event.key === 'ArrowUp' ? 'last' : 'first';
          setOpen(true);
        }}>
        <MoreIcon />
      </Button>
    </Popover.Trigger>
    <Popover.Content ref={menu} role="menu" aria-label={label} side="bottom" align="end" sideOffset={4} collisionPadding={8}
      onOpenAutoFocus={event => {
        event.preventDefault();
        const all = enabled();
        (start.current === 'last' ? all.at(-1) : all[0])?.focus({ preventScroll: true });
      }}
      onCloseAutoFocus={event => {
        // Focus goes back to the button unless something else took it, such as a dialog an item opened or a tapped control.
        event.preventDefault();
        const active = document.activeElement;
        if (!active || active === document.body || !active.isConnected) trigger.current?.focus({ preventScroll: true });
      }}
      onKeyDown={move}
      className="z-50 grid w-max min-w-44 max-w-[min(20rem,calc(100vw-1rem))] rounded-md border border-border bg-card p-1 text-sm text-card-foreground shadow-lg outline-none">
      {items.map((item, index) => <button key={index} type="button" role="menuitem" tabIndex={-1} disabled={item.disabled}
        aria-label={item.ariaLabel} onClick={() => choose(item)}
        className={cn('flex min-h-11 w-full items-center rounded-sm px-3 py-2 text-left font-medium hover:bg-muted focus-visible:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:text-muted-foreground',
          item.destructive && 'text-destructive')}>{item.label}</button>)}
    </Popover.Content>
  </Popover.Root>;
}
