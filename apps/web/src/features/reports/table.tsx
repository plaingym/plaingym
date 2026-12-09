// SPDX-License-Identifier: AGPL-3.0-only
import { formatMinorUnits } from '@plaingym/shared/money';
import { calendarDateLabel, monthLabel } from '../../lib/instant.js';
import { formatCount } from '../../lib/count.js';
import { displayLocale } from '../../lib/i18n.js';
import { Button } from '../../components/ui/button.js';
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
export function DataTable({ table, title, filename }: { table: ReportTable; title: string; filename: string }) {
  return <div className="min-w-0 space-y-3">
    <Button variant="outline" onClick={() => downloadCsv(table, filename)} aria-label={text('downloadNamed', { name: title })}>{text('download')}</Button>
    <TableContainer label={title}>
      <table className="w-full text-left text-sm">
        <caption className="sr-only">{title}</caption>
        <thead className="bg-muted"><tr>{table.columns.map((column, index) => <th key={index} scope="col" className={'whitespace-nowrap px-3 py-3 font-medium' + (numeric(table, index) ? ' text-right' : '')}>{column}</th>)}</tr></thead>
        <tbody>{table.rows.map((row, index) => <tr key={index} className="border-t border-border">
          {row.map((cell, column) => column === 0
            ? <th key={column} scope="row" className="whitespace-nowrap px-3 py-3 font-normal">{headerCell(table, cell)}</th>
            : <td key={column} className={'px-3 py-3 ' +(table.textColumns?.includes(column)
              ? 'min-w-48 max-w-64 whitespace-pre-wrap wrap-anywhere' : 'whitespace-nowrap') + (numeric(table, column) ? ' text-right tabular-nums' : '')}>{dataCell(table, cell, index, column)}</td>)}
        </tr>)}</tbody>
      </table>
    </TableContainer>
  </div>;
}
