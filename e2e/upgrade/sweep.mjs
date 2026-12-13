// SPDX-License-Identifier: AGPL-3.0-only
import { execFileSync } from 'node:child_process';
import { readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const UPGRADE_PREFIX = 'plaingym-upgrade-';
export const DEFAULT_LIFETIME_MS = 2 * 60 * 60 * 1000;
export const DEFAULT_REMOVAL_TIMEOUT_MS = 120_000;

const defaultExec = (binary, args, options = {}) => execFileSync(binary, args, {
  encoding: 'utf8',
  timeout: 30_000,
  killSignal: 'SIGKILL',
  windowsHide: true,
  maxBuffer: 8 * 1024 * 1024,
  ...options,
});

function splitLines(text) {
  return (text ?? '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
}

function addProjectResource(projects, project, kind, id, createdAtMs) {
  if (!project || !project.startsWith(UPGRADE_PREFIX)) return;
  let entry = projects.get(project);
  if (!entry) {
    entry = { containers: [], volumes: [], networks: [], newestCreatedAtMs: -Infinity, hasInvalidTimestamp: false };
    projects.set(project, entry);
  }
  entry[kind].push(id);
  if (Number.isFinite(createdAtMs)) {
    if (createdAtMs > entry.newestCreatedAtMs) entry.newestCreatedAtMs = createdAtMs;
  } else {
    entry.hasInvalidTimestamp = true;
  }
}

// Only upgrade projects' resources are inspected: `inspect` fails as a whole when one ID has gone
// since the listing, and other projects on the host come and go.
function inspectUpgradeResources(exec, listArgs, idField, inspectArgs) {
  const format = `{{.${idField}}} {{.Label "com.docker.compose.project"}}`;
  const ids = splitLines(exec('docker', [...listArgs, '--filter', 'label=com.docker.compose.project', '--format', format]))
    .map(line => line.split(' '))
    .filter(([, project]) => project?.startsWith(UPGRADE_PREFIX))
    .map(([id]) => id);
  return ids.length > 0 ? JSON.parse(exec('docker', [...inspectArgs, ...ids])) : [];
}

function collectProjects(exec, warn) {
  const projects = new Map();
  try {
    for (const item of inspectUpgradeResources(exec, ['ps', '-a'], 'ID', ['inspect'])) {
      addProjectResource(
        projects,
        item.Config?.Labels?.['com.docker.compose.project'],
        'containers',
        item.Id,
        Date.parse(item.Created),
      );
    }
    for (const item of inspectUpgradeResources(exec, ['volume', 'ls'], 'Name', ['volume', 'inspect'])) {
      addProjectResource(
        projects,
        item.Labels?.['com.docker.compose.project'],
        'volumes',
        item.Name,
        Date.parse(item.CreatedAt),
      );
    }
    for (const item of inspectUpgradeResources(exec, ['network', 'ls'], 'ID', ['network', 'inspect'])) {
      addProjectResource(
        projects,
        item.Labels?.['com.docker.compose.project'],
        'networks',
        item.Id,
        Date.parse(item.Created),
      );
    }
  } catch (error) {
    // A project's age comes from all its resources, so a partial listing could make a young one look old.
    warn(`Upgrade sweep could not list Docker resources: ${error.message}`);
    return new Map();
  }
  return projects;
}

/**
 * Removes leftover `plaingym-upgrade-*` Compose projects (containers, volumes, networks) and
 * temporary folders older than `lifetimeMs`. Any project or folder younger than `lifetimeMs`,
 * or belonging to another prefix, is never touched. Removal failures are logged and skipped.
 */
export function sweepLeftovers({
  now = Date.now,
  lifetimeMs = DEFAULT_LIFETIME_MS,
  removalTimeoutMs = DEFAULT_REMOVAL_TIMEOUT_MS,
  tempDir = tmpdir(),
  exec = defaultExec,
  log = console.log,
  warn = console.warn,
} = {}) {
  const currentTime = now();
  const removedProjects = [];
  const removedFolders = [];
  const errors = [];

  const projects = collectProjects(exec, warn);
  for (const [project, resources] of projects) {
    if (resources.hasInvalidTimestamp || !Number.isFinite(resources.newestCreatedAtMs)) continue;
    if (currentTime - resources.newestCreatedAtMs < lifetimeMs) continue;

    let projectFailed = false;
    const steps = [
      ['containers', resources.containers, ['rm', '-fv']],
      ['volumes', resources.volumes, ['volume', 'rm']],
      ['networks', resources.networks, ['network', 'rm']],
    ];
    for (const [kind, ids, cmd] of steps) {
      if (ids.length === 0) continue;
      try {
        exec('docker', [...cmd, ...ids], { timeout: removalTimeoutMs });
      } catch (error) {
        projectFailed = true;
        const message = `Failed to remove ${kind} for leftover upgrade project ${project}: ${error.message}`;
        warn(message);
        errors.push(message);
      }
    }
    if (!projectFailed) {
      removedProjects.push(project);
      log(`Swept leftover upgrade project ${project} (containers: ${resources.containers.length}, volumes: ${resources.volumes.length}, networks: ${resources.networks.length})`);
    }
  }

  let entries = [];
  try {
    entries = readdirSync(tempDir, { withFileTypes: true });
  } catch (error) {
    const message = `Upgrade sweep could not read temp directory ${tempDir}: ${error.message}`;
    warn(message);
    errors.push(message);
  }

  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(UPGRADE_PREFIX)) continue;
    const folderPath = join(tempDir, entry.name);
    let mtimeMs;
    try {
      mtimeMs = statSync(folderPath).mtimeMs;
    } catch (error) {
      const message = `Failed to stat leftover upgrade temp folder ${folderPath}: ${error.message}`;
      warn(message);
      errors.push(message);
      continue;
    }
    if (!Number.isFinite(mtimeMs) || currentTime - mtimeMs < lifetimeMs) continue;
    try {
      rmSync(folderPath, { recursive: true, force: true });
      removedFolders.push(folderPath);
      log(`Swept leftover upgrade temp folder ${folderPath}`);
    } catch (error) {
      const message = `Failed to remove leftover upgrade temp folder ${folderPath}: ${error.message}`;
      warn(message);
      errors.push(message);
    }
  }

  return { removedProjects, removedFolders, errors };
}
