// SPDX-License-Identifier: AGPL-3.0-only
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdir, mkdtemp, open, rm } from 'node:fs/promises';
import { buildInfo } from '../scripts/release/version.mjs';

const directory = fileURLToPath(new URL('./', import.meta.url));
if (process.argv[2] === '--vm') {
  const { runVm } = await import('./vm/run.mjs');
  await runVm(process.argv.slice(3));
  process.exit(process.exitCode ?? 0);
}
const root = fileURLToPath(new URL('../', import.meta.url));
const token = () => randomBytes(32).toString('hex');
const env = { ...process.env, E2E_POSTGRES_PASSWORD: token(), E2E_APP_PASSWORD: token(),
  E2E_MAINTENANCE_PASSWORD: token(), E2E_AUTH_SECRET: token(), E2E_ENCRYPTION_KEY: token(),
  E2E_SETUP_TOKEN: token(), E2E_S3_SECRET: token(), E2E_STRIPE_KEY: 'sk_test_' + token(), E2E_STRIPE_RESTRICTED_KEY: 'rk_test_' + token(),
  E2E_STRIPE_WEBHOOK_SECRET: 'whsec_' + token(), E2E_IMAGE: process.env.E2E_IMAGE ?? (process.env.DEMO_CAPTURE === '1' ? 'plaingym:demo-capture-' + randomBytes(6).toString('hex') : 'plaingym:e2e'),
  E2E_COMPOSE_PROJECT: 'plaingym-e2e-' + randomBytes(6).toString('hex') };
// Issue once, then share the exact keys with both the fixtures and fake Stripe.
env.E2E_STRIPE_GYM_KEYS = JSON.stringify(Object.fromEntries(['alpha', 'beta'].map(slug => [slug, 'rk_test_' + token()])));

function command(binary, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { cwd: directory, env, stdio: 'inherit', windowsHide: true, ...options });
    child.on('error', reject);
    child.on('exit', (code) => code === 0 ? resolve() : reject(new Error(`${binary} exited ${code}`)));
  });
}

async function build() {
  const identity = buildInfo(root);
  // Only committed source enters the image. This excludes local credentials,
  // dependencies and other worktrees without modifying the application build.
  await new Promise((resolve, reject) => {
    const archive = spawn('git', ['-c', `safe.directory=${root.replaceAll('\\', '/').replace(/\/$/, '')}`, 'archive', 'HEAD'],
      { cwd: root, env, stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
    const docker = spawn('docker', ['build', '--build-arg', `VERSION=${identity.version}`, '--build-arg', `REVISION=${identity.commit}`, '-t', env.E2E_IMAGE, '-f', 'deploy/Dockerfile', '-'],
      { cwd: root, env, stdio: ['pipe', 'inherit', 'inherit'], windowsHide: true });
    archive.stdout.pipe(docker.stdin);
    docker.stdin.on('error', () => {});
    const exits = [archive, docker].map((child) => new Promise((ok, fail) => {
      child.on('error', fail);
      child.on('exit', (code) => code === 0 ? ok() : fail(new Error(`Image build exited ${code}`)));
    }));
    Promise.all(exits).then(resolve, reject);
  });
}
const compose = ['compose', '--project-name', env.E2E_COMPOSE_PROJECT, '--file', 'compose.yaml'];
await mkdir(new URL('./coverage/', import.meta.url), { recursive: true });
if (process.env.DEMO_CAPTURE === '1') compose.push('--file', await (await import('./ux-pass/product-stack.mjs')).productOverlay());
await rm(new URL('./coverage/fixtures.json', import.meta.url), { force: true });
await rm(new URL('./coverage/containers.log', import.meta.url), { force: true });
const caDirectory = await mkdtemp(join(tmpdir(), 'plaingym-e2e-ca-'));
env.E2E_TLS_DIRECTORY = caDirectory;
env.E2E_CA_FILE = join(caDirectory, 'leaf.crt');
try {
  // A Subject-bearing leaf works in Firefox too. Generate a new key per run; only this run's API clients trust it.
  await command('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2',
    '-keyout', join(caDirectory, 'leaf.key'), '-out', join(caDirectory, 'leaf.crt'), '-subj', '/CN=gym.localhost',
    '-addext', 'subjectAltName=DNS:localhost,DNS:gym.localhost,DNS:fresh.localhost,DNS:demo.localhost,DNS:*.demo.localhost,DNS:alpha.multi.localhost,DNS:beta.multi.localhost,DNS:mail.localhost,DNS:stripe.localhost,DNS:s3.localhost']);
  if (!process.env.E2E_IMAGE) await build();
  await command('docker', [...compose, 'up', '-d', '--wait', '--wait-timeout', '180']);
  await command(process.execPath, ['./node_modules/@playwright/test/cli.js', 'test', ...process.argv.slice(2)]);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  // Container diagnostics are useful even when the browser never starts.
  try {
    const log = await open(new URL('./coverage/containers.log', import.meta.url), 'w');
    try {
      await command('docker', [...compose, 'logs', '--no-color'], { stdio: ['ignore', log.fd, 'inherit'], timeout: 120_000 });
    } finally { await log.close(); }
  } catch (error) {
    // Diagnostics never decide the result: a passing run stays green if its logs can't be collected.
    console.error('Could not collect container logs: ' + error.message);
  } finally {
    try {
      await command('docker', [...compose, 'down', '--volumes', '--remove-orphans'], { timeout: 120_000 });
    } finally {
      await rm(new URL('./coverage/fixtures.json', import.meta.url), { force: true });
      await rm(caDirectory, { recursive: true, force: true });
      if (process.env.DEMO_CAPTURE === '1' && !process.env.E2E_IMAGE) {
        // Cleanup never decides the result: report an image that couldn't be removed and keep the run's outcome.
        await command('docker', ['image', 'rm', env.E2E_IMAGE], { timeout: 120_000 })
          .catch(error => console.error('Could not remove ' + env.E2E_IMAGE + ': ' + error.message));
      }
    }
  }
}
