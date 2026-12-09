// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { idSchema, installContracts } from '@plaingym/shared/contracts';
import { assertNoTransaction } from '@plaingym/shared/transaction';
import { LocalUploads, S3Uploads, S3BackupObjectStore, createS3Client } from './index.js';
import type { Uploads } from './index.js';
import { createUploadPrefixCleaner } from '../../demo/storage.js';
import { demoUploads } from '../../demo/uploads.js';

/** Local download links are served by `core/uploads-download.ts`. */
export const uploadDownloadPath = installContracts.uploadDownload.path;
const concurrentRemovalErrors = new Set(['EBUSY', 'ENOENT', 'ENOTEMPTY', 'EPERM']);

export function createRuntimeUploads(env: NodeJS.ProcessEnv, key: Buffer, origin: (gymId: string) => Promise<string>) {
  const bucket = env.UPLOADS_S3_BUCKET;
  const region = env.UPLOADS_S3_REGION || (env.UPLOADS_S3_ENDPOINT ? 'auto' : 'us-east-1');
  if (env.TENANCY === 'multi' && !bucket) throw new Error('TENANCY=multi requires UPLOADS_S3_BUCKET');
  const client = bucket ? createS3Client({ region,
    ...(env.UPLOADS_S3_ENDPOINT ? { endpoint: env.UPLOADS_S3_ENDPOINT } : {}),
    ...(env.UPLOADS_S3_ACCESS_KEY_ID && env.UPLOADS_S3_SECRET_ACCESS_KEY ? {
      credentials: { accessKeyId: env.UPLOADS_S3_ACCESS_KEY_ID, secretAccessKey: env.UPLOADS_S3_SECRET_ACCESS_KEY },
    } : {}),
  }) : undefined;
  const stores = new Map<string, { uploads: Uploads; downloadUrl: string | undefined }>();
  async function unwrapped(gymId: string): Promise<Uploads> {
      idSchema.parse(gymId);
      if (!client && !env.UPLOADS_DIR) throw new Error('Set UPLOADS_DIR');
      // Keep reconciliation state between requests. Local links still follow a changed canonical origin.
      const downloadUrl = client ? undefined : new URL(uploadDownloadPath, await origin(gymId)).href;
      const cached = stores.get(gymId);
      if (cached && cached.downloadUrl === downloadUrl) return cached.uploads;
      const uploads = client && bucket ? new S3Uploads({ client, bucket, gymId })
        : new LocalUploads({ root: env.UPLOADS_DIR!, gymId, signingKey: key, downloadUrl: downloadUrl! });
      stores.set(gymId, { uploads, downloadUrl });
      return uploads;
  }
  return {
    /** Where the browser loads signed S3 URLs from (path-style, as `createS3Client` forces); local uploads use the app's origin. */
    imageOrigin: client ? (env.UPLOADS_S3_ENDPOINT ? new URL(env.UPLOADS_S3_ENDPOINT).origin
      : `https://s3.${region}.amazonaws.com`) : undefined,
    async forGym(gymId: string): Promise<Uploads> {
      const uploads = await unwrapped(gymId);
      return env.DEMO_MODE === 'true' ? demoUploads(uploads) : uploads;
    },
    /** Trusted seed composition only; never inject into request-facing features. */
    forSeed: unwrapped,
    /** Restore writes a snapshot's files back into the bucket; directory installs swap the uploads tree instead. */
    restoreStore: client && bucket ? async (gymId: string) => new S3Uploads({ client, bucket, gymId: idSchema.parse(gymId) }) : undefined,
    async removeGym(gymId: string): Promise<void> {
      assertNoTransaction('storage.deleteGym');
      idSchema.parse(gymId);
      stores.delete(gymId);
      if (client && bucket) return createUploadPrefixCleaner(new S3BackupObjectStore({ client, bucket }))(gymId);
      if (!env.UPLOADS_DIR) return;
      const root = resolve(env.UPLOADS_DIR), target = resolve(root, createHash('sha256').update(gymId).digest('hex'));
      if (dirname(target) !== root) throw new Error('Invalid upload directory');
      // Another removal of the same gym may be deleting entries underneath this one: retry what it left half-done.
      // Windows refuses a folder whose entries are still being deleted (EPERM, EBUSY), so pause before each retry.
      for (let attempt = 1; ; attempt++) {
        try { return await rm(target, { recursive: true, force: true }); } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (attempt >= 5 || !concurrentRemovalErrors.has(code ?? '')) throw error;
          await sleep(attempt * 20);
        }
      }
    },
    close() { stores.clear(); client?.destroy(); },
  };
}
