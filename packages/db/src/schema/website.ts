// SPDX-License-Identifier: AGPL-3.0-only
import { sql } from 'drizzle-orm';
import { check, integer, jsonb, pgTable, text, unique } from 'drizzle-orm/pg-core';
import { base, choice, instant, revision, revisionCheck, scoped, sha256Check } from './common.js';

/**
 * One version of a gym's own website design: an uploaded stylesheet, kept in uploads under the gym's ID, its assets
 * (images and fonts, listed in `assets` with their upload keys and content hashes) and `parts`, an object reserved for
 * HTML partials and pages. A gym has at most one row in each status: the `draft` staff edit, the `published` one the
 * website serves, and the `previous` one a roll back restores. `mode` says whether the stylesheet loads after the
 * default theme (`extend`) or replaces it, keeping a small base reset (`replace`). The stylesheet's key, hash and size
 * are set together or not at all; a draft may hold assets before its stylesheet.
 */
export const websiteDesigns = pgTable('website_designs', {
  ...base(), status: text('status').notNull(), mode: text('mode').notNull().default('extend'),
  cssKey: text('css_key'), cssHash: text('css_hash'), cssBytes: integer('css_bytes'),
  assets: jsonb('assets').notNull().default(sql`'[]'::jsonb`), parts: jsonb('parts').notNull().default(sql`'{}'::jsonb`),
  publishedAt: instant('published_at'), ...revision(),
}, (t) => [...scoped('website_designs', t), unique('website_designs_gym_status_key').on(t.gymId, t.status),
  choice('website_designs_status_check', t.status, ['draft', 'published', 'previous']),
  choice('website_designs_mode_check', t.mode, ['extend', 'replace']),
  check('website_designs_css_check', sql`(${t.cssKey} is null) = (${t.cssHash} is null) and (${t.cssKey} is null) = (${t.cssBytes} is null)
    and (${t.cssKey} is null or ${t.cssKey} like ${t.gymId}::text || '/website/design/%')
    and (${t.cssBytes} is null or ${t.cssBytes} between 0 and 204800)`),
  sha256Check('website_designs_css_hash_check', t.cssHash),
  check('website_designs_assets_check', sql`jsonb_typeof(${t.assets}) = 'array' and jsonb_array_length(${t.assets}) <= 40`),
  check('website_designs_parts_check', sql`jsonb_typeof(${t.parts}) = 'object'`),
  check('website_designs_published_check', sql`${t.status} = 'draft' or ${t.publishedAt} is not null`),
  revisionCheck('website_designs_revision_check', t.revision)]).enableRLS();
