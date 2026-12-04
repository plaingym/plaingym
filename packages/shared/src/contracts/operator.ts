// SPDX-License-Identifier: AGPL-3.0-only
import { z } from 'zod';
import { currencySchema, idSchema, instantSchema } from './common.js';
import type { EndpointContract, RawEndpointContract } from './definition.js';
import { installOpenApiSchema } from './install.js';
import { gymTimezoneSchema } from './settings.js';

/**
 * An operator API endpoint (multi-gym installs only). The install's operator token authorizes every one, so it declares
 * no gym permission: without one, `route()` refuses it and it can't be mounted on the gym API by mistake.
 */
export type OperatorEndpointContract = Omit<EndpointContract, 'permission' | 'additionalPermissions'>;
export type OperatorRawEndpointContract = Omit<RawEndpointContract, 'permission' | 'additionalPermissions'>;

/** Every operator path starts with this prefix; the operator document is under it too. */
export const operatorApiPrefix = '/api/operator';

/** A gym's status: only an `active` gym resolves its hostnames or runs jobs. */
export const operatorGymStatusSchema = z.enum(['active', 'suspended', 'deleting']);
/** The same slug rule as `gym-app gyms create`. */
export const operatorGymSlugSchema = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
/** A hostname as the operator typed it; the server normalizes it as it does a request's Host. */
export const operatorHostnameInputSchema = z.string().trim().min(1).max(253);

export const operatorGymParamsSchema = z.strictObject({ gymId: idSchema });
export const operatorHostnameParamsSchema = z.strictObject({ gymId: idSchema, hostname: operatorHostnameInputSchema });

/** What `gym-app gyms create` takes. */
export const operatorCreateGymRequestSchema = z.strictObject({
  slug: operatorGymSlugSchema, hostname: operatorHostnameInputSchema, ownerEmail: z.string().trim().min(1).max(254),
  name: z.string().trim().min(1), timezone: gymTimezoneSchema, currency: currencySchema,
});
/** The new gym and how its first owner got their sign-in. */
export const operatorCreateGymResponseSchema = z.strictObject({ data: z.strictObject({
  gymId: idSchema, userId: idSchema, delivery: z.enum(['email', 'password']),
}) });

export const operatorAddHostnameRequestSchema = z.strictObject({ hostname: operatorHostnameInputSchema });
export const operatorHostnameSchema = z.strictObject({
  hostname: z.string(), kind: z.enum(['default', 'custom']), verifiedAt: instantSchema.nullable(),
});
export const operatorHostnameResponseSchema = z.strictObject({ data: operatorHostnameSchema });
export const operatorRemoveHostnameResponseSchema = z.strictObject({ data: z.strictObject({ removed: z.literal(true) }) });

export const operatorGymStatusResponseSchema = z.strictObject({ data: z.strictObject({
  gymId: idSchema, status: operatorGymStatusSchema,
}) });

/** The gym's slug, repeated as confirmation. */
export const operatorDeleteGymRequestSchema = z.strictObject({ slug: operatorGymSlugSchema });
export const operatorDeleteGymResponseSchema = z.strictObject({ data: z.strictObject({ deleted: z.literal(true) }) });

export const operatorContracts = {
  createGym: { method: 'post', path: '/api/operator/gyms', successStatus: 201,
    body: operatorCreateGymRequestSchema, response: operatorCreateGymResponseSchema },
  addHostname: { method: 'post', path: '/api/operator/gyms/{gymId}/hostnames', params: operatorGymParamsSchema,
    body: operatorAddHostnameRequestSchema, response: operatorHostnameResponseSchema },
  verifyHostname: { method: 'post', path: '/api/operator/gyms/{gymId}/hostnames/{hostname}/verify', params: operatorHostnameParamsSchema,
    response: operatorHostnameResponseSchema },
  removeHostname: { method: 'delete', path: '/api/operator/gyms/{gymId}/hostnames/{hostname}', params: operatorHostnameParamsSchema,
    response: operatorRemoveHostnameResponseSchema },
  suspendGym: { method: 'post', path: '/api/operator/gyms/{gymId}/suspend', params: operatorGymParamsSchema,
    response: operatorGymStatusResponseSchema },
  resumeGym: { method: 'post', path: '/api/operator/gyms/{gymId}/resume', params: operatorGymParamsSchema,
    response: operatorGymStatusResponseSchema },
  deleteGym: { method: 'delete', path: '/api/operator/gyms/{gymId}', params: operatorGymParamsSchema,
    body: operatorDeleteGymRequestSchema, response: operatorDeleteGymResponseSchema },
} as const satisfies Record<string, OperatorEndpointContract>;

/** The operator API's own OpenAPI document, apart from the gym API's `/api/openapi.json`. */
export const operatorDocumentContract = {
  method: 'get', path: '/api/operator/openapi.json',
  responses: { 200: { description: 'Operator OpenAPI document', content: { 'application/json': { schema: installOpenApiSchema } } } },
} as const satisfies OperatorRawEndpointContract;
