// SPDX-License-Identifier: AGPL-3.0-only
import { useId, useLayoutEffect, useRef, useState } from 'react';
import { formatMinorUnits } from '@plaingym/shared/money';
import { calendarDateLabel, monthLabel } from '../../lib/instant.js';
import { formatCount } from '../../lib/count.js';
import { displayLocale } from '../../lib/i18n.js';
import { cn } from '../../lib/utils.js';
import { Button } from '../../components/ui/button.js';
import { Pager } from '../../components/ui/pager.js';
import { TableContainer } from '../../components/ui/table.js';
import { downloadCsv } from './csv.js';
import { percentLabel, text, type ReportTable } from './data.js';

function countCell(cell: string): string {
  const value = Number(cell);
  return cell.trim() && Number.isFinite(value) ? formatCount(value) : cell;
}
function headerCell(table: ReportTable, cell: string): string {
  return table.dateColumns?.includes(0) ? calendarDateLabel(cell) : table.monthColumns?.includes(0) ? monthLabel(cell) : cell;
}
function dataCell(table: ReportTable, cell: string, row: number, column: number): string {
  const amount = table.money ? table.money.values[row]?.[table.money.columns.indexOf(column)] : undefined;
  if (amount !== undefined) return formatMinorUnits(amount, table.money!.currency, displayLocale());
  const ratio = table.percents?.values[row]?.[table.percents.columns.indexOf(column)];
  if (typeof ratio === 'number') return percentLabel(ratio, displayLocale());
  return table.countColumns?.includes(column) ? countCell(cell) : table.dateColumns?.includes(column) ? calendarDateLabel(cell) : cell;
}

/** Amounts, counts and percentages align right (`docs/ui-guidelines.md`, L2). */
function numeric(table: ReportTable, column: number) {
  return column > 0 && Boolean(table.money?.columns.includes(column) || table.percents?.columns.includes(column) || table.countColumns?.includes(column));
}

/** About a screen of rows per page. */
export const pageRows = 24;
/**
 * The first row of each page. A page ends only between periods (rows whose first cell differs), so a period's rows,
 * such as a month's coaches or a week's programs, stay together; a period longer than a page gets a page of its own.
 */
export function tablePages(rows: readonly (readonly string[])[], size = pageRows): number[] {
  const starts = [0];
  let start = 0;
  for (let period = 0; period < rows.length;) {
    let end = period + 1;
    while (end < rows.length && rows[end]![0] === rows[period]![0]) end++;
    // A period that would overflow a page that already has rows starts the next page.
    if (end - start > size && period > start) { starts.push(period); start = period; }
    period = end;
  }
  return starts;
}

/** Whether the table is wider than its box, and whether the box is scrolled to either end. */
function useOverflow() {
  const box = useRef<HTMLDivElement>(null);
  const [state, setState] = useState({ wide: false, start: true, end: true });
  useLayoutEffect(() => {
    const element = box.current;
    if (!element) return;
    const update = () => {
      const left = Math.abs(element.scrollLeft);
      const next = { wide: element.scrollWidth > element.clientWidth + 1, start: left <= 1, end: left + element.clientWidth >= element.scrollWidth - 1 };
      setState(previous => previous.wide === next.wide && previous.start === next.start && previous.end === next.end ? previous : next);
    };
    update();
    element.addEventListener('scroll', update, { passive: true });
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(update);
    observer?.observe(element);
    if (element.firstElementChild) observer?.observe(element.firstElementChild);
    return () => { element.removeEventListener('scroll', update); observer?.disconnect(); };
  }, []);
  return [box, state] as const;
}

/**
 * A report table at every width (`docs/ui-guidelines.md`, L1 and L4): the first column (the period) stays pinned while the
 * other columns scroll inside the table's own box, a visible hint and an edge shade show when columns are out of view, and
 * a long table pages by whole periods. The CSV holds every row, or `csv` instead, for a report whose file leaves some
 * shown rows out.
 */
export function DataTable({ table, title, filename, csv }: { table: ReportTable; title: string; filename: string; csv?: ReportTable }) {
  const hint = useId();
  const [box, overflow] = useOverflow();
  // The page resets when the table changes (another range, period or filter).
  const [paging, setPaging] = useState({ table, page: 0 });
  const pages = tablePages(table.rows);
  const page = paging.table === table ? Math.min(paging.page, pages.length - 1) : 0;
  const from = pages[page]!, to = pages[page + 1] ?? table.rows.length;
  const pinned = 'sticky left-0 z-10 shadow-[inset_-1px_0_0_var(--color-border)]';
  return <div className="min-w-0 space-y-3">
    <Button variant="outline" onClick={() => downloadCsv(csv ?? table, filename)} aria-label={text('downloadNamed', { name: title })}>{text('download')}</Button>
    {/* The hint keeps its line while the table fits (hidden, not removed), so the table never shifts when it appears. */}
    <p id={hint} aria-hidden={!overflow.wide} data-testid="scroll-hint"
      className={cn('flex items-center gap-2 text-sm text-muted-foreground', !overflow.wide && 'invisible')}>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round"
        aria-hidden="true" focusable="false" className="size-4 shrink-0"><path d="M3 12h18M7 8l-4 4 4 4M17 8l4 4-4 4" /></svg>
      {text('scrollHint')}
    </p>
    {/* Its own stacking layer, so the pinned cells stay under the phone menu's backdrop and other overlays. */}
    <div className="relative isolate">
      <TableContainer ref={box} label={title} aria-describedby={overflow.wide ? hint : undefined}>
        <table className="w-full text-left text-sm">
          <caption className="sr-only">{title}</caption>
          <thead className="bg-muted"><tr>{table.columns.map((column, index) => <th key={index} scope="col"
            className={cn('px-2 py-3 align-bottom font-medium first:pl-3 last:pr-3', index === 0 && cn(pinned, 'bg-muted'), numeric(table, index) && 'text-right')}>{column}</th>)}</tr></thead>
          <tbody>{table.rows.slice(from, to).map((row, offset) => {
            const index = from + offset;
            return <tr key={index} className="border-t border-border">
              {row.map((cell, column) => column === 0
                ? <th key={column} scope="row" className={cn(pinned, 'bg-background py-3 pl-3 pr-2 font-normal', table.textColumns?.includes(0)
                  // A text first column (a holder's name) wraps, so the pinned column leaves room for the others on a phone.
                  ? 'min-w-32 max-w-40 whitespace-pre-wrap wrap-anywhere sm:max-w-64' : 'whitespace-nowrap')}>{headerCell(table, cell)}</th>
                : <td key={column} className={cn('px-2 py-3 last:pr-3', table.textColumns?.includes(column)
                  ? 'min-w-32 max-w-64 whitespace-pre-wrap wrap-anywhere sm:min-w-40'
                  // Numbers and dates stay on one line; short labels (a period status, a group type) wrap between words.
                  : numeric(table, column) || table.dateColumns?.includes(column) ? 'whitespace-nowrap' : 'min-w-20',
                numeric(table, column) && 'text-right tabular-nums')}>
                  {dataCell(table, cell, index, column)}</td>)}
            </tr>;
          })}</tbody>
        </table>
      </TableContainer>
      {overflow.wide && !overflow.end && <div aria-hidden="true" data-testid="scroll-shade"
        className="pointer-events-none absolute inset-y-px right-px w-8 rounded-r-xl bg-linear-to-l from-foreground/15 to-transparent" />}
    </div>
    <Pager offset={page} total={pages.length} limit={1} onChange={next => setPaging({ table, page: next })}
      label={text('tablePages', { name: title })} previousLabel={text('previousRows')} nextLabel={text('nextRows')}>
      <span className="text-sm text-muted-foreground">{text('rowsShown', { from: formatCount(from + 1), to: formatCount(to), total: formatCount(table.rows.length) })}</span>
    </Pager>
  </div>;
}
