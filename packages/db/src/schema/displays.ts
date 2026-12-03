// SPDX-License-Identifier: AGPL-3.0-only
import { sql } from 'drizzle-orm';
import { boolean, check, index, integer, pgTable, text, unique } from 'drizzle-orm/pg-core';
import { base, choice, instant, revision, revisionCheck, scoped } from './common.js';

/**
 * One row per gym: its display link and the leaderboard's settings. The link token is kept as written (43 base64url
 * characters, 256 random bits) so staff can always see the link and its QR code; removing it turns the link off. The
 * leaderboard draws in one style per gym, `podium` unless a manager picks another, and shows member photos while
 * `leaderboard_photos` is on.
 */
export const displaySettings = pgTable('display_settings', {
  ...base(), linkToken: text('link_token'), linkCreatedAt: instant('link_created_at'),
  leaderboardEnabled: boolean('leaderboard_enabled').notNull().default(false),
  leaderboardIncludeMinors: boolean('leaderboard_include_minors').notNull().default(false),
  leaderboardStyle: text('leaderboard_style').notNull().default('podium'),
  leaderboardPhotos: boolean('leaderboard_photos').notNull().default(true),
  ...revision(),
}, (t) => [...scoped('display_settings', t), unique('display_settings_gym_key').on(t.gymId),
  check('display_settings_link_check', sql`(${t.linkToken} is null) = (${t.linkCreatedAt} is null)
    and (${t.linkToken} is null or ${t.linkToken} ~ '^[A-Za-z0-9_-]{43}$')`),
  choice('display_settings_leaderboard_style_check', t.leaderboardStyle, ['list', 'podium', 'pips', 'week_grid', 'race', 'pulse']),
  revisionCheck('display_settings_revision_check', t.revision)]).enableRLS();

/** A document shown through the display link: text kept here, or a PDF or image kept in uploads under the gym's ID. */
export const displayDocuments = pgTable('display_documents', {
  ...base(), title: text('title').notNull(), kind: text('kind').notNull(), body: text('body').notNull().default(''),
  fileKey: text('file_key'), contentType: text('content_type'), bytes: integer('bytes'), pages: integer('pages'),
  position: integer('position').notNull(), ...revision(),
}, (t) => [...scoped('display_documents', t),
  choice('display_documents_kind_check', t.kind, ['text', 'pdf', 'image']),
  check('display_documents_title_check', sql`char_length(${t.title}) between 1 and 200`),
  check('display_documents_content_check', sql`(
    ${t.kind} = 'text' and length(trim(${t.body})) > 0 and char_length(${t.body}) <= 10000
    and ${t.fileKey} is null and ${t.contentType} is null and ${t.bytes} is null and ${t.pages} is null
  ) or (
    ${t.kind} = 'pdf' and ${t.body} = '' and ${t.fileKey} is not null and ${t.fileKey} like ${t.gymId}::text || '/displays/documents/%.pdf'
    and ${t.contentType} = 'application/pdf'
    and ${t.pages} is not null and ${t.pages} between 1 and 20
    and ${t.bytes} is not null and ${t.bytes} between 1 and 10485760
  ) or (
    ${t.kind} = 'image' and ${t.body} = '' and ${t.fileKey} is not null and ${t.fileKey} like ${t.gymId}::text || '/displays/documents/%'
    and ${t.contentType} in ('image/png', 'image/jpeg') and ${t.pages} is null
    and ${t.bytes} is not null and ${t.bytes} between 1 and 10485760
  )`),
  check('display_documents_position_check', sql`${t.position} >= 0`),
  index('display_documents_gym_position_idx').on(t.gymId, t.position),
  revisionCheck('display_documents_revision_check', t.revision)]).enableRLS();

/**
 * A round timer and its shared run. A running run has counted `run_elapsed_ms` before `run_started_at` and keeps counting
 * from it; a paused one holds its count. Every run action moves `run_revision` on; saving the settings resets the run.
 */
export const roundTimers = pgTable('round_timers', {
  ...base(), name: text('name').notNull(), publicKey: text('public_key').notNull(),
  rounds: integer('rounds').notNull(), roundSeconds: integer('round_seconds').notNull(),
  restSeconds: integer('rest_seconds').notNull().default(0), prepSeconds: integer('prep_seconds').notNull().default(0),
  warningSeconds: integer('warning_seconds').notNull().default(0),
  runStatus: text('run_status').notNull().default('idle'), runStartedAt: instant('run_started_at'),
  runElapsedMs: integer('run_elapsed_ms').notNull().default(0), runRevision: integer('run_revision').notNull().default(1),
  ...revision(),
}, (t) => [...scoped('round_timers', t), unique('round_timers_public_key_key').on(t.gymId, t.publicKey),
  check('round_timers_name_check', sql`char_length(${t.name}) between 1 and 100`),
  check('round_timers_public_key_check', sql`${t.publicKey} ~ '^[A-Za-z0-9_-]{22}$'`),
  check('round_timers_bounds_check', sql`${t.rounds} between 1 and 50 and ${t.roundSeconds} between 10 and 3600
    and ${t.restSeconds} between 0 and 600 and ${t.prepSeconds} between 0 and 60
    and ${t.warningSeconds} between 0 and 60 and ${t.warningSeconds} < ${t.roundSeconds}`),
  choice('round_timers_run_status_check', t.runStatus, ['idle', 'running', 'paused']),
  check('round_timers_run_state_check', sql`${t.runElapsedMs} >= 0 and (
    (${t.runStatus} = 'idle' and ${t.runStartedAt} is null and ${t.runElapsedMs} = 0)
    or (${t.runStatus} = 'running' and ${t.runStartedAt} is not null)
    or (${t.runStatus} = 'paused' and ${t.runStartedAt} is null))`),
  revisionCheck('round_timers_run_revision_check', t.runRevision),
  revisionCheck('round_timers_revision_check', t.revision)]).enableRLS();
