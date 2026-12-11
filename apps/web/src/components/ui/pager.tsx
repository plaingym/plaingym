// SPDX-License-Identifier: AGPL-3.0-only
import { useEffect, useRef, type ReactNode } from 'react';
import { t } from '../../lib/i18n.js';
import { cn } from '../../lib/utils.js';
import { Button } from './button.js';

/** One-page lists have no pager; a stale offset still offers a way back. A `label` makes it a named navigation landmark, so
 * give one only where a screen shows a single pager: two landmarks with the same name can't be told apart. */
export function Pager({ offset, total, limit = 20, onChange, disabled = false, label,
  previousLabel = t('shell/shell:previous'), nextLabel = t('shell/shell:next'), children, className }: {
  offset: number; total: number; limit?: number; onChange: (offset: number) => void; disabled?: boolean;
  label?: string; previousLabel?: string; nextLabel?: string; children?: ReactNode; className?: string;
}) {
  const previous = useRef<HTMLButtonElement>(null);
  const next = useRef<HTMLButtonElement>(null);
  // The focused button just pressed, and the offset it was pressed at: when the page it leads to disables it, focus moves to the
  // other one instead of being lost. A press that moved nothing, or on a button the browser never focused, leaves no mark.
  const pressed = useRef<{ which: 'previous' | 'next'; from: number } | null>(null);
  const press = (which: 'previous' | 'next', to: number, button: HTMLButtonElement) => {
    pressed.current = document.activeElement === button ? { which, from: offset } : null;
    onChange(to);
  };
  const previousOff = disabled || offset === 0, nextOff = disabled || offset + limit >= total;
  useEffect(() => {
    const was = pressed.current;
    if (!was) return;
    // While an operation blocks both, keep the mark: the page that arrives afterwards settles the focus.
    if (disabled) return;
    pressed.current = null;
    if (offset === was.from) return;
    const [mine, other, mineOff, otherOff] = was.which === 'previous' ? [previous.current, next.current, previousOff, nextOff] : [next.current, previous.current, nextOff, previousOff];
    if (mine && mineOff && !otherOff && other && (document.activeElement === mine || document.activeElement === document.body)) other.focus();
  });
  if (offset === 0 && total <= limit) return null;
  const Wrapper = label ? 'nav' : 'div';
  return <Wrapper aria-label={label} className={cn('flex flex-wrap items-center gap-3', className)}>
    <Button ref={previous} variant="outline" disabled={previousOff} onClick={event => press('previous', Math.max(0, offset - limit), event.currentTarget)}>{previousLabel}</Button>
    {children !== undefined && children !== null && children !== false && <span aria-live="polite" aria-atomic="true">{children}</span>}
    <Button ref={next} variant="outline" disabled={nextOff} onClick={event => press('next', offset + limit, event.currentTarget)}>{nextLabel}</Button>
  </Wrapper>;
}
