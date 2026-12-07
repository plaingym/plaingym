// SPDX-License-Identifier: AGPL-3.0-only
// Only retain a fixed process role, never command arguments or environment (which may contain credentials).
export function processRole(command) {
  const args = command.split('\0').filter(Boolean);
  // Postgres backends and workers replace their command line with a title such as `postgres: checkpointer`.
  if (/^postgres:/.test(args[0] ?? '')) return 'postgres';
  const binary = args[0]?.split('/').at(-1);
  if (binary === 'node') {
    if (args.some(arg => /(?:^|\/)maintenance\.mjs$/.test(arg))) return 'maintenance';
    const server = args.findIndex(arg => /(?:^|\/)server\.mjs$/.test(arg));
    // gym-app invokes server.mjs with a command; the HTTP server has no arguments after the entry path.
    if (server !== -1) return server === args.length - 1 ? 'server' : 'cli';
    if (args.some(arg => /(?:^|\/)cli\.mjs$/.test(arg))) return 'cli';
    return 'other-node';
  }
  return ['pg_dump', 'age', 'caddy', 'postgres'].includes(binary) ? binary : 'other';
}

// glibc reserves each arena beyond the first as 64 MiB, aligned, and makes the used start of it writable.
const arenaReservation = 64 * 1024 * 1024;

/**
 * Where a process's resident anonymous memory sits, from its `smaps`. Four kinds that add up to all of it: `brkHeap`
 * (glibc's first arena), `arenaAnon` (its other arenas), `fileAnon` (written pages of mapped files) and `mappedAnon`
 * (every other mapping: V8's heap and code, and large allocations). `codeAnon` is the executable part of `mappedAnon`,
 * and `lazyFree` the part of the whole already given back, which the kernel takes when it needs the memory.
 */
export function anonymousMemory(smaps) {
  const mappings = [];
  for (const line of smaps.split('\n')) {
    const header = /^([0-9a-f]+)-([0-9a-f]+) (\S+) \S+ \S+ \d+(.*)$/.exec(line);
    if (header) {
      mappings.push({ start: parseInt(header[1], 16), end: parseInt(header[2], 16), permissions: header[3], name: header[4].trim(), anonymous: 0, lazyFree: 0 });
      continue;
    }
    const field = /^(Anonymous|LazyFree):\s+(\d+) kB$/.exec(line);
    if (field && mappings.length) mappings.at(-1)[field[1] === 'Anonymous' ? 'anonymous' : 'lazyFree'] = Number(field[2]) * 1024;
  }
  const bytes = { brkHeap: 0, arenaAnon: 0, fileAnon: 0, mappedAnon: 0, codeAnon: 0, lazyFree: 0 };
  for (const [index, mapping] of mappings.entries()) {
    const unused = mappings[index + 1];
    const arena = !mapping.name && mapping.permissions.startsWith('rw') && unused?.start === mapping.end && unused.permissions.startsWith('---')
      && unused.end % arenaReservation === 0 && unused.end - mapping.start === arenaReservation;
    bytes.lazyFree += mapping.lazyFree;
    if (mapping.name === '[heap]') bytes.brkHeap += mapping.anonymous;
    else if (mapping.name.startsWith('/')) bytes.fileAnon += mapping.anonymous;
    else if (arena) bytes.arenaAnon += mapping.anonymous;
    else {
      bytes.mappedAnon += mapping.anonymous;
      if (mapping.permissions.includes('x')) bytes.codeAnon += mapping.anonymous;
    }
  }
  return bytes;
}

export function processMemory(rollup) {
  const field = (key, required = false) => {
    const match = new RegExp(`^${key}:\\s+(\\d+) kB$`, 'm').exec(rollup);
    if (!match && required) throw new Error(`Missing ${key} in smaps_rollup`);
    return match ? Number(match[1]) * 1024 : null;
  };
  return { rss: field('Rss', true), pss: field('Pss', true),
    pssAnon: field('Pss_Anon'), pssFile: field('Pss_File'), pssShmem: field('Pss_Shmem'),
    privateClean: field('Private_Clean'), privateDirty: field('Private_Dirty'),
    sharedClean: field('Shared_Clean'), sharedDirty: field('Shared_Dirty') };
}
