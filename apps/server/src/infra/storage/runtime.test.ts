// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createRuntimeUploads } from './runtime.js';

const removal = vi.hoisted(() => ({ hook: undefined as undefined | ((target: string) => Promise<void>) }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, rm: (async (target: string, options?: Parameters<typeof actual.rm>[1]) => {
    await removal.hook?.(target); return actual.rm(target, options);
  }) as typeof actual.rm };
});

describe('removing a gym twice at once on local disk', () => {
  async function fixture() {
    const root = await mkdtemp(join(tmpdir(), 'plaingym-removal-'));
    const folder = join(root, createHash('sha256').update(gymId).digest('hex'));
    await mkdir(join(folder, 'a', 'b'), { recursive: true });
    await writeFile(join(folder, 'a', 'b', 'file'), 'x');
    const uploads = createRuntimeUploads({ UPLOADS_DIR: root }, Buffer.alloc(32), async () => 'https://gym.test');
    return { root, uploads, close: async () => { uploads.close(); await rm(root, { recursive: true, force: true }); } };
  }
  it('answers success to both calls and leaves nothing', async () => {
    const { root, uploads, close } = await fixture();
    try {
      let seen = 0;
      const meet = Promise.withResolvers<void>();
      removal.hook = async () => { if (++seen === 2) meet.resolve(); await meet.promise; };
      await expect(Promise.all([uploads.removeGym(gymId), uploads.removeGym(gymId)])).resolves.toEqual([undefined, undefined]);
      expect(await readdir(root)).toEqual([]);
    } finally { removal.hook = undefined; await close(); }
  });
  it('retries a removal that a concurrent one left half done, and still fails on another error or once retries run out', async () => {
    const { uploads, close } = await fixture();
    try {
      let failures = 0;
      removal.hook = async () => { if (failures++ < 2) throw Object.assign(new Error('not empty'), { code: 'ENOTEMPTY' }); };
      await expect(uploads.removeGym(gymId)).resolves.toBeUndefined();
      expect(failures).toBe(3);
      removal.hook = async () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); };
      await expect(uploads.removeGym(gymId)).rejects.toThrow('denied');
      let refusals = 0;
      removal.hook = async () => { refusals++; throw Object.assign(new Error('still busy'), { code: 'EPERM' }); };
      await expect(uploads.removeGym(gymId)).rejects.toThrow('still busy');
      expect(refusals).toBe(5);
    } finally { removal.hook = undefined; await close(); }
  });
});

const gymId = '01900000-0000-7000-8000-000000000001';
it('uses local uploads when S3 environment values are empty', async () => {
  const uploads = createRuntimeUploads({ UPLOADS_DIR: 'unused-runtime-uploads', UPLOADS_S3_BUCKET: '',
    UPLOADS_S3_ENDPOINT: '', UPLOADS_S3_REGION: '', UPLOADS_S3_ACCESS_KEY_ID: '', UPLOADS_S3_SECRET_ACCESS_KEY: '' },
    Buffer.alloc(32), async () => 'https://gym.test');
  try {
    expect(uploads.imageOrigin).toBeUndefined();
    expect(uploads.restoreStore).toBeUndefined();
    const store = await uploads.forGym(gymId), key = `${gymId}/image.png`;
    vi.spyOn(store, 'head').mockResolvedValue({ key, size: 3, contentType: 'image/png', createdAt: new Date(), etag: 'test' });
    expect(new URL((await store.signedUrl(key, 60))!).pathname).toBe('/api/uploads/download');
  } finally { uploads.close(); }
});
it.each([{ UPLOADS_S3_ACCESS_KEY_ID: '', UPLOADS_S3_SECRET_ACCESS_KEY: '' },
  { UPLOADS_S3_ACCESS_KEY_ID: '', UPLOADS_S3_SECRET_ACCESS_KEY: 'unused' },
  { UPLOADS_S3_ACCESS_KEY_ID: 'unused', UPLOADS_S3_SECRET_ACCESS_KEY: '' }])('uses the SDK credential chain for an empty credential value: %j', async env => {
  vi.stubEnv('AWS_ACCESS_KEY_ID', 'chain-access'); vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'chain-secret');
  const uploads = createRuntimeUploads({ ...env, UPLOADS_S3_BUCKET: 'uploads', UPLOADS_S3_ENDPOINT: '', UPLOADS_S3_REGION: '' },
    Buffer.alloc(32), async () => 'https://gym.test');
  try {
    const store = await uploads.forGym(gymId), key = `${gymId}/image.png`;
    vi.spyOn(store, 'head').mockResolvedValue({ key, size: 3, contentType: 'image/png', createdAt: new Date(), etag: 'test' });
    const url = new URL((await store.signedUrl(key, 60))!);
    expect(url.origin).toBe('https://s3.us-east-1.amazonaws.com');
    expect(url.searchParams.get('X-Amz-Credential')).toContain('chain-access/');
  } finally { uploads.close(); vi.unstubAllEnvs(); }
});
it('reuses each gym store across concurrent callers and refreshes local download origins', async () => {
  let origin = 'https://gym.test';
  const uploads = createRuntimeUploads({ UPLOADS_DIR: 'unused-runtime-uploads' }, Buffer.alloc(32), async () => origin);
  try {
    const [first, second] = await Promise.all([uploads.forGym(gymId), uploads.forGym(gymId)]);
    expect(second).toBe(first);
    expect(await uploads.forSeed(gymId)).toBe(first);
    expect(await uploads.forGym('01900000-0000-7000-8000-000000000002')).not.toBe(first);
    origin = 'https://new-gym.test';
    const changed = await uploads.forGym(gymId);
    expect(changed).not.toBe(first);
    const key = `${gymId}/photo`;
    vi.spyOn(changed, 'head').mockResolvedValue({ key, size: 1, contentType: 'image/png', createdAt: new Date(), etag: 'test' });
    expect(new URL((await changed.signedUrl(key, 60))!).origin).toBe(origin);
  } finally { uploads.close(); }
});

describe('runtime upload regions', () => {
  it.each([
    { label: 'AWS default', env: {}, region: 'us-east-1', origin: 'https://s3.us-east-1.amazonaws.com' },
    { label: 'AWS empty', env: { UPLOADS_S3_REGION: '' }, region: 'us-east-1', origin: 'https://s3.us-east-1.amazonaws.com' },
    { label: 'AWS empty endpoint', env: { UPLOADS_S3_ENDPOINT: '' }, region: 'us-east-1', origin: 'https://s3.us-east-1.amazonaws.com' },
    { label: 'custom endpoint empty region', env: { UPLOADS_S3_ENDPOINT: 'https://objects.example.test/s3', UPLOADS_S3_REGION: '' }, region: 'auto', origin: 'https://objects.example.test' },
    { label: 'AWS explicit', env: { UPLOADS_S3_REGION: 'eu-west-1' }, region: 'eu-west-1', origin: 'https://s3.eu-west-1.amazonaws.com' },
    { label: 'AWS China explicit endpoint', env: { UPLOADS_S3_ENDPOINT: 'https://s3.cn-north-1.amazonaws.com.cn', UPLOADS_S3_REGION: 'cn-north-1' }, region: 'cn-north-1', origin: 'https://s3.cn-north-1.amazonaws.com.cn' },
    { label: 'custom endpoint default', env: { UPLOADS_S3_ENDPOINT: 'https://objects.example.test/s3' }, region: 'auto', origin: 'https://objects.example.test' },
    { label: 'custom endpoint explicit', env: { UPLOADS_S3_ENDPOINT: 'https://objects.example.test/s3', UPLOADS_S3_REGION: 'eu-west-1' }, region: 'eu-west-1', origin: 'https://objects.example.test' },
  ])('uses the same region for signing and the CSP: $label', async ({ env, region, origin }) => {
    const uploads = createRuntimeUploads({ ...env, UPLOADS_S3_BUCKET: 'uploads',
      UPLOADS_S3_ACCESS_KEY_ID: 'test', UPLOADS_S3_SECRET_ACCESS_KEY: 'test' }, Buffer.alloc(32), async () => 'https://gym.test');
    try {
      const store = await uploads.forGym(gymId), key = `${gymId}/image.png`;
      expect(await uploads.forGym(gymId)).toBe(store);
      // Only the metadata lookup is stubbed; signing uses the real runtime client and SDK.
      vi.spyOn(store, 'head').mockResolvedValue({ key, size: 3, contentType: 'image/png', createdAt: new Date(), etag: 'test' });
      const url = new URL((await store.signedUrl(key, 60))!);
      expect(uploads.imageOrigin).toBe(origin);
      expect(url.origin).toBe(origin);
      expect(url.searchParams.get('X-Amz-Credential')).toContain(`/${region}/s3/aws4_request`);
    } finally { uploads.close(); }
  });
});
