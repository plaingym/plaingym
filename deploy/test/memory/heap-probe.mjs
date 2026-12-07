// SPDX-License-Identifier: AGPL-3.0-only
// Preloaded into the app's server process by compose.heap.yaml for the memory check; the image carries none of it.
// Once a second it appends the process's own memory figures, numbers only, to a file on the stack's data volume that
// run.mjs reads before teardown. It opens no port and no inspector, and takes no heap snapshot.
import { appendFileSync, existsSync, readFileSync, rmSync } from 'node:fs';
import v8 from 'node:v8';
import vm from 'node:vm';
import { anonymousMemory } from './process-memory.mjs';

const readings = '/var/lib/plaingym/memory-heap.jsonl';
// Created by `run.mjs --attribute` after its last settle, to tell what V8 can still give back from what stays.
const collectRequest = '/var/lib/plaingym/memory-heap-collect';

function collect() {
  v8.setFlagsFromString('--expose-gc');
  // The strongest collection V8 offers: it also gives back the pages V8 keeps for reuse.
  vm.runInNewContext('gc')({ type: 'major', execution: 'sync', flavor: 'last-resort' });
}

setInterval(() => {
  try {
    if (existsSync(collectRequest)) {
      rmSync(collectRequest);
      collect();
    }
    const { rss, heapTotal, heapUsed, external, arrayBuffers } = process.memoryUsage();
    const heap = v8.getHeapStatistics();
    appendFileSync(readings, JSON.stringify({ at: Date.now(), rss, heapTotal, heapUsed, external, arrayBuffers,
      heapPhysical: heap.total_physical_size, v8Malloced: heap.malloced_memory,
      ...anonymousMemory(readFileSync('/proc/self/smaps', 'utf8')) }) + '\n');
  } catch (error) {
    console.error('memory probe: ' + error.message);
  }
}, 1000).unref();
