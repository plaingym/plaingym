// SPDX-License-Identifier: AGPL-3.0-only
// Puts the server's own memory figures (heap-probe.mjs) beside the anonymous memory the sampler measured for it, at the
// moments around each load. Pure functions and diagnostics only: nothing here passes or fails a run.

export const heapFields = ['heapUsed', 'heapTotal', 'heapPhysical', 'external', 'arrayBuffers', 'v8Malloced',
  'brkHeap', 'arenaAnon', 'fileAnon', 'mappedAnon', 'codeAnon', 'lazyFree'];

const mean = (values) => (values.length ? values.reduce((total, value) => total + value, 0) / values.length : null);

/**
 * The moments to read, as [name, from, to] in epoch milliseconds. A run with one load is marked by loadStart, loadEnd,
 * settled and longSettled; one that repeats the load adds cycleNStart, cycleNEnd and cycleNRested between them.
 */
export function heapPoints(marks, cycles = 1) {
  const points = [];
  for (let cycle = 1; cycle <= cycles; cycle++) {
    const start = cycle === 1 ? marks.loadStart : marks[`cycle${cycle}Start`];
    const end = cycle === cycles ? marks.loadEnd : marks[`cycle${cycle}End`];
    const rested = cycle === cycles ? marks.longSettled : marks[`cycle${cycle}Rested`];
    const label = cycles > 1 ? `load ${cycle}, ` : '';
    points.push([label + 'before', start - 3000, start], [label + 'just after', end, end + 3000],
      [label + 'after 12 s', end + 9000, end + 12_000], [label + 'longer settle', rested - 3000, rested]);
  }
  // The window the budget's warm idle averages over.
  points.push(['warm idle', marks.loadEnd + 2000, marks.settled]);
  if (marks.collected) points.push(['forced collection', marks.collected - 2000, marks.collected]);
  return points;
}

/** Mean figures in each window: the sampler's anonymous PSS of the server, and the process's own readings. */
export function heapReport(readings, samples, points) {
  return points.map(([name, from, to]) => {
    const inside = (list) => list.filter((entry) => entry.at >= from && entry.at <= to);
    const own = inside(readings);
    const server = inside(samples).map((sample) => sample.services.app.processes.filter((entry) => entry.role === 'server'))
      .filter((processes) => processes.length)
      .map((processes) => processes.reduce((total, entry) => total + entry.pssAnon, 0));
    return { name, readings: own.length, pssAnon: mean(server),
      ...Object.fromEntries(heapFields.map((field) => [field, mean(own.map((reading) => reading[field]))])) };
  });
}

export function formatHeap(report) {
  const columns = ['pssAnon', ...heapFields];
  const cell = (value) => (value === null ? '-' : (value / 1024 ** 2).toFixed(1)).padStart(13);
  return ['App server memory, MiB (pssAnon from the sampler, the rest read by the process itself)',
    'moment'.padEnd(24) + columns.map((column) => column.padStart(13)).join(''),
    ...report.map((row) => row.name.padEnd(24) + columns.map((column) => cell(row[column])).join(''))].join('\n');
}
