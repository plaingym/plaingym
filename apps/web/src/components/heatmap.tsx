// SPDX-License-Identifier: AGPL-3.0-only
import { useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { cn } from '../lib/utils.js';
import { Disclosure } from './ui/disclosure.js';
import { TableContainer } from './ui/table.js';

/** How full a cell is drawn: 0 for nothing, 3 for the most. */
export type HeatmapLevel = 0 | 1 | 2 | 3;
export interface HeatmapCell {
  readonly key: string;
  readonly level: HeatmapLevel;
  /** The whole cell in words, its place and its value ("Monday, March 2, 2026: 2 visits"). */
  readonly label: string;
}
export interface HeatmapColumn {
  readonly key: string;
  /** Written above the column; it may run over the columns after it, so leave those empty. */
  readonly heading?: string | undefined;
  /** One per row, top to bottom; null leaves a gap. */
  readonly cells: readonly (HeatmapCell | null)[];
}
/** The mark grows with the level, so the levels read without telling its color apart. */
const marks = ['', 'size-1/2', 'size-3/4', 'size-full'] as const;
function Mark({ level }: { level: HeatmapLevel }) {
  return <span className="flex size-full items-center justify-center rounded-[2px] bg-muted ring-1 ring-inset ring-border/40">
    {level > 0 && <span className={cn('rounded-[2px] bg-primary', marks[level])} />}
  </span>;
}
const rowNames = 'w-8 shrink-0 flex-col text-xs leading-none text-muted-foreground';

/**
 * A grid of small cells, each filled by its level. It takes no app data: the caller words every cell, the legend and the
 * table, so any two dimensions fit (weeks by day, hours by weekday).
 *
 * The grid fits its box at 360 px without scrolling: a narrow box stacks its two halves (`splitAt`), a wider one draws
 * them side by side. It is one Tab stop; the arrow keys, Home and End move between the cells, and the line under it shows
 * the chosen cell's words to someone who taps or looks. The table holds the same values for anyone the grid doesn't suit.
 */
export function Heatmap({ label, rowLabels, columns, splitAt, hint, legend, table }: {
  label: string;
  /** Beside the rows; a null one stays unnamed, as neighbouring names wouldn't fit. */
  rowLabels: readonly (string | null)[];
  columns: readonly HeatmapColumn[];
  /** The columns in the first half on a narrow box; without it the grid is never split. */
  splitAt?: number;
  /** Shown until a cell is chosen. */
  hint: string;
  /** What the four levels stand for, from none to the most. */
  legend: { readonly label: string; readonly levels: readonly [string, string, string, string] };
  table: { readonly summary: string; readonly caption: string; readonly headings: readonly [string, string];
    readonly rows: readonly { readonly key: string; readonly name: string; readonly value: string }[]; readonly empty: ReactNode };
}) {
  const grid = useRef<HTMLDivElement>(null), [chosen, setChosen] = useState<string | null>(null);
  const cells = columns.flatMap(column => column.cells.filter(cell => cell !== null));
  // The newest cell takes the first Tab; a chosen one that is no longer drawn gives its place back to it.
  const active = cells.find(cell => cell.key === chosen), current = active ?? cells.at(-1);
  const focus = (key: string) => {
    setChosen(key);
    [...grid.current?.querySelectorAll<HTMLElement>('[data-cell]') ?? []].find(cell => cell.dataset.cell === key)?.focus();
  };
  function move(event: KeyboardEvent) {
    if (!current || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      focus((event.key === 'Home' ? cells[0]! : cells.at(-1)!).key);
      return;
    }
    const step = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
    if (!step) return;
    event.preventDefault();
    let column = columns.findIndex(item => item.cells.some(cell => cell?.key === current.key));
    let row = columns[column]!.cells.findIndex(cell => cell?.key === current.key);
    // Past the top or bottom, the next cell is in the column beside it; gaps are stepped over.
    for (;;) {
      column += step[0]!; row += step[1]!;
      if (row < 0) { column--; row = rowLabels.length - 1; }
      if (row >= rowLabels.length) { column++; row = 0; }
      if (column < 0 || column >= columns.length) return;
      const next = columns[column]!.cells[row];
      if (next) { focus(next.key); return; }
    }
  }
  const split = splitAt !== undefined && splitAt < columns.length ? splitAt : columns.length;
  const halves = [columns.slice(0, split), columns.slice(split)].filter(half => half.length);
  const names = (className: string) => <div aria-hidden="true" className={cn(rowNames, className)}>
    <span className="h-5 shrink-0" />
    {/* No height of their own, so a name taller than its row can't push the names off the rows. */}
    {rowLabels.map((name, index) => <span key={index} className="flex min-h-0 flex-1 items-center whitespace-nowrap"><span className="h-0 leading-[0]">{name}</span></span>)}
  </div>;
  return <div className="@container min-w-0 space-y-3">
    <div ref={grid} role="grid" aria-label={label} onKeyDown={move} className="flex flex-col gap-3 @xl:flex-row @xl:gap-0">
      {halves.map((half, index) => <div key={index} role="rowgroup" style={{ flexGrow: half.length }}
        className={cn('flex min-w-0 shrink', index === 0 ? '@xl:basis-8' : '@xl:basis-0')}>
        {names(index === 0 ? 'flex' : 'flex @xl:hidden')}
        {/* Each column is a row of the grid for a screen reader, so its cells read in order. */}
        {half.map(column => <div key={column.key} role="row" className="min-w-0 flex-1 basis-0">
          <div aria-hidden="true" className="h-5 w-0 overflow-visible whitespace-nowrap text-xs leading-none text-muted-foreground">{column.heading}</div>
          {column.cells.map((cell, row) => cell
            ? <div key={cell.key} role="gridcell" data-cell={cell.key} aria-label={cell.label} aria-selected={cell.key === active?.key}
              tabIndex={cell.key === current?.key ? 0 : -1} onClick={() => focus(cell.key)} onFocus={() => setChosen(cell.key)}
              className="relative aspect-square cursor-pointer rounded-[3px] p-px focus-visible:z-10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring aria-selected:z-10 aria-selected:ring-2 aria-selected:ring-ring">
              <Mark level={cell.level} />
            </div>
            : <div key={row} aria-hidden="true" className="aspect-square" />)}
        </div>)}
        {/* The shorter half keeps the longer one's cell size when they are stacked. */}
        {index === 1 && half.length < split && <div aria-hidden="true" className="basis-0 @xl:hidden" style={{ flexGrow: split - half.length }} />}
      </div>)}
    </div>
    {/* The focused cell already speaks its label, so this line isn't announced again. */}
    <p className="min-h-5 text-sm" data-testid="heatmap-chosen">{active ? active.label : <span className="text-muted-foreground">{hint}</span>}</p>
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
      <span>{legend.label}</span>
      <ul className="flex flex-wrap items-center gap-x-4 gap-y-1">{legend.levels.map((name, level) => <li key={level} className="flex items-center gap-1.5">
        <span aria-hidden="true" className="size-3"><Mark level={level as HeatmapLevel} /></span>{name}</li>)}</ul>
    </div>
    <Disclosure summary={table.summary}>
      {table.rows.length ? <TableContainer label={table.caption} className="max-h-80 overflow-y-auto px-3 text-foreground"><table className="w-full text-left text-sm">
        <caption className="py-2 text-left font-semibold">{table.caption}</caption>
        <thead><tr className="text-muted-foreground"><th scope="col" className="py-2 font-medium">{table.headings[0]}</th>
          <th scope="col" className="py-2 text-right font-medium">{table.headings[1]}</th></tr></thead>
        <tbody className="divide-y divide-border border-t border-border">{table.rows.map(row => <tr key={row.key}>
          <th scope="row" className="py-2 font-normal">{row.name}</th><td className="py-2 text-right tabular-nums">{row.value}</td></tr>)}</tbody>
      </table></TableContainer> : <p>{table.empty}</p>}
    </Disclosure>
  </div>;
}
