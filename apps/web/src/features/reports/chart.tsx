// SPDX-License-Identifier: AGPL-3.0-only
import { formatCount } from '../../lib/count.js';
import { calendarDateLabel, monthLabel } from '../../lib/instant.js';
import { useId, useLayoutEffect, useRef, useState } from 'react';
import { text } from './data.js';

export interface ChartSeries { label: string; values: number[]; line?: boolean }
/** The drawing's width in its own units, and the box width (768 px) at which it stops growing larger on screen. */
const baseWidth = 610, baseBox = 768;
/** The drawing's width for a box: a box wider than 768 px gets a longer plot, not larger text and lines. */
export const chartWidth = (box: number) => box > baseBox ? Math.round(box * baseWidth / baseBox) : baseWidth;
function useChartWidth() {
  const svg = useRef<SVGSVGElement>(null);
  const [width, setWidth] = useState(baseWidth);
  useLayoutEffect(() => {
    const element = svg.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const update = () => setWidth(chartWidth(element.getBoundingClientRect().width));
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [svg, width] as const;
}
/**
 * Small SVG chart; the immediately following table is the full text alternative. The SVG fills its box and draws its axis
 * labels only from `lg`, where they render at about 12 to 16 px; below that the caption under it gives the range and scale.
 */
export function ReportChart({ title, periods, series, monthly = false, format = formatCount }: {
  title: string; periods: string[]; series: ChartSeries[]; monthly?: boolean; format?: (value: number) => string;
}) {
  const id = useId();
  const [svg, drawn] = useChartWidth();
  const labels = periods.map(value => monthly ? monthLabel(value.slice(0, 7)) : calendarDateLabel(value));
  const values = series.flatMap(item => item.values), min = Math.min(0, ...values), max = Math.max(1, ...values);
  const y = (value: number) => 170 - (value - min) / (max - min) * 145;
  const step = (drawn - 70) / Math.max(periods.length, 1), x = (index: number) => 50 + (index + 0.5) * step;
  const labelStep = Math.max(1, Math.ceil(periods.length / 4));
  const bars = series.filter(item => !item.line), width = Math.min(28, step / (bars.length + 1));
  const tones = ['text-primary', 'text-muted-foreground', 'text-foreground'];
  return <figure className="min-w-0 space-y-2 rounded-xl border border-border p-3">
    <figcaption className="font-medium">{title}</figcaption>
    <p id={id + '-description'} className="sr-only">{text('chartHelp')}</p>
    <svg ref={svg} role="img" aria-labelledby={id + '-title'} aria-describedby={id + '-description'} viewBox={`0 0 ${drawn} 220`} className="h-auto w-full">
      <title id={id + '-title'}>{title}</title>
      <line x1="50" y1={y(0)} x2={drawn - 20} y2={y(0)} className="stroke-border" />
      <text x="4" y="18" className="hidden fill-muted-foreground text-[12px] lg:block">{format(max)}</text>
      <text x="4" y="190" className="hidden fill-muted-foreground text-[12px] lg:block">{format(min)}</text>
      {series.map((item, seriesIndex) => <g key={item.label} className={tones[seriesIndex % tones.length]}>
        {item.line ? <>
          <polyline fill="none" stroke="currentColor" strokeWidth="2" points={item.values.map((value, index) => `${x(index)},${y(value)}`).join(' ')} />
          {item.values.map((value, index) => <circle key={index} cx={x(index)} cy={y(value)} r="3" fill="currentColor"><title>{labels[index]}: {item.label}: {format(value)}</title></circle>)}
        </> : item.values.map((value, index) => <rect key={index} x={x(index) + (bars.indexOf(item) - bars.length / 2) * width} y={Math.min(y(0), y(value))}
          width={width * 0.85} height={Math.abs(y(value) - y(0))} fill="currentColor">
          <title>{labels[index]}: {item.label}: {format(value)}</title>
        </rect>)}
      </g>)}
      {labels.map((label, index) => (index === 0 || index === periods.length - 1 || (index % labelStep === 0 && periods.length - 1 - index >= labelStep))
        && <text key={index} x={x(index)} y="210" textAnchor={index === periods.length - 1 ? 'end' : 'middle'} className="hidden fill-muted-foreground text-[12px] lg:block">{label}</text>)}
    </svg>
    <p className="text-sm text-muted-foreground">{text('chartRange', { from: labels[0] ?? '', to: labels.at(-1) ?? '', min: format(min), max: format(max) })}</p>
    <ul className="flex flex-wrap gap-3 text-sm">{series.map((item, index) => <li key={item.label} className="flex items-center gap-2">
      <span aria-hidden="true" className={'inline-block w-5 border-current ' + tones[index % tones.length] + (item.line ? ' border-t-2' : ' h-3 bg-current')} />
      {text(item.line ? 'lineLegend' : 'barLegend', { name: item.label })}
    </li>)}</ul>
  </figure>;
}
