// SPDX-License-Identifier: AGPL-3.0-only
import { sql } from 'drizzle-orm';
import { check, pgTable, text, unique, uuid } from 'drizzle-orm/pg-core';
import { base, choice, instant, scoped } from './common.js';

// The schema module exports only tables (`testing/factories.ts`, `security/catalog.ts`), so the keys stay here.
/** Markers about the gym itself: their subject is the gym. */
const gymSubjectMarkers = ['auth.leftover_staff_passwords_checked', 'gym.deletion_started', 'gym.suspended'];
/** Markers about one waiver signature image: their subject is the image's ID from its upload key. */
const signatureImageMarkers = ['waiver.signature_image.claimed', 'waiver.signature_image.deleted'];

/**
 * Once-only decisions a gym's rules read back, one row per key and subject, kept apart from the audit log so the rules
 * hold whatever happens to old audit rows. Each key is named after the audit action written beside it. The app may change
 * only `set_at` and never deletes a row (`security/apply.ts`); a row goes only with its gym.
 */
export const gymMarkers = pgTable('gym_markers', {
  ...base(), key: text('key').notNull(), subjectId: uuid('subject_id').notNull(), setAt: instant('set_at').notNull(),
}, (t) => [...scoped('gym_markers', t),
  unique('gym_markers_gym_key_subject_key').on(t.gymId, t.key, t.subjectId),
  choice('gym_markers_key_check', t.key, [...gymSubjectMarkers, ...signatureImageMarkers]),
  check('gym_markers_gym_subject_check', sql`${t.key} not in (${sql.join(gymSubjectMarkers.map((key) => sql.raw("'" + key.replaceAll("'", "''") + "'")), sql`, `)}) or ${t.subjectId} = ${t.gymId}`),
]).enableRLS();
