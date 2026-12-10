// SPDX-License-Identifier: AGPL-3.0-only
import * as c from '@plaingym/shared/contracts';
import { memberRequest } from '../members/api.js';

/** Query keys: every credentials read sits under `['credentials', gymId]`, so one invalidation refreshes them all. */
export const credentialKeys = {
  all: (gymId: string) => ['credentials', gymId] as const,
  types: (gymId: string, includeArchived = false) => ['credentials', gymId, 'types', includeArchived] as const,
  settings: (gymId: string) => ['credentials', gymId, 'settings'] as const,
  holder: (gymId: string, holder: CredentialHolderRef) => ['credentials', gymId, 'holder', 'memberId' in holder ? 'member' : 'staff',
    'memberId' in holder ? holder.memberId : holder.staffProfileId] as const,
};
export type CredentialHolderRef = { memberId: string } | { staffProfileId: string };
const id = (value: string) => encodeURIComponent(value);

export function createCredentialClient(request: typeof memberRequest = memberRequest) {
  return {
    async types(includeArchived = false, signal?: AbortSignal) {
      return (await request(c.credentialTypeListResponseSchema, `/api/credentials/types?includeArchived=${includeArchived}`, 'GET', undefined, signal)).data;
    },
    async settings(signal?: AbortSignal) {
      return (await request(c.credentialSettingsResponseSchema, '/api/credentials/settings', 'GET', undefined, signal)).data;
    },
    async createType(body: c.CreateCredentialTypeRequest) {
      return (await request(c.credentialTypeResponseSchema, '/api/credentials/types', 'POST', c.createCredentialTypeRequestSchema.parse(body))).data;
    },
    async updateType(type: c.CredentialType, patch: Omit<c.UpdateCredentialTypeRequest, 'revision'>) {
      return (await request(c.credentialTypeResponseSchema, `/api/credentials/types/${id(type.id)}`, 'PATCH',
        c.updateCredentialTypeRequestSchema.parse({ ...patch, revision: type.revision }))).data;
    },
    async archiveType(type: c.CredentialType) {
      return (await request(c.credentialTypeResponseSchema, `/api/credentials/types/${id(type.id)}/archive`, 'POST', { revision: type.revision })).data;
    },
    async restoreType(type: c.CredentialType) {
      return (await request(c.credentialTypeResponseSchema, `/api/credentials/types/${id(type.id)}/restore`, 'POST', { revision: type.revision })).data;
    },
    async deleteType(type: c.CredentialType) {
      await request(c.deleteCredentialTypeResponseSchema, `/api/credentials/types/${id(type.id)}`, 'DELETE', { revision: type.revision });
    },
    async holder(holder: CredentialHolderRef, signal?: AbortSignal) {
      const path = 'memberId' in holder ? `/api/credentials/members/${id(holder.memberId)}` : `/api/credentials/staff/${id(holder.staffProfileId)}`;
      return (await request(c.credentialHolderResponseSchema, path, 'GET', undefined, signal)).data;
    },
    async addRecord(body: c.CreateCredentialRecordRequest) {
      return (await request(c.credentialRecordResponseSchema, '/api/credentials/records', 'POST', c.createCredentialRecordRequestSchema.parse(body))).data;
    },
    async updateRecord(record: c.CredentialRecord, patch: Omit<c.UpdateCredentialRecordRequest, 'revision'>) {
      return (await request(c.credentialRecordResponseSchema, `/api/credentials/records/${id(record.id)}`, 'PATCH',
        c.updateCredentialRecordRequestSchema.parse({ ...patch, revision: record.revision }))).data;
    },
    async revokeRecord(record: c.CredentialRecord) {
      return (await request(c.credentialRecordResponseSchema, `/api/credentials/records/${id(record.id)}/revoke`, 'POST', { revision: record.revision })).data;
    },
  };
}
export const credentialClient = createCredentialClient();
export type CredentialClient = ReturnType<typeof createCredentialClient>;
