// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { classSessions, classTags, classTemplates } from '../../../db/src/schema/index.js';
import { canStaff, isRoutePermission } from '../permissions.js';
import {
  classSessionListQuerySchema, classSessionSchema, classTagSchema, classTemplateSchema,
  createClassSessionRequestSchema, createClassTemplateRequestSchema, restoreSessionResponseSchema, scheduleContracts,
  scheduleRevisionRequestSchema, updateClassSessionRequestSchema, updateClassTagRequestSchema,
  updateClassTemplateRequestSchema, updateSessionCapacityRequestSchema,
  type ClassSession, type ClassTag, type ClassTemplate,
} from '@plaingym/shared/contracts';

const id = '019a08bf-1234-7000-8000-000000000001';
const otherId = '019a08bf-1234-7000-8000-000000000002';
const createdAt = '2026-10-21T12:00:00Z';
const template = {
  name: 'Evening class', weekday: 0, localStartTime: '01:30', durationMinutes: 60,
  coachId: null, capacity: null, notes: null, programIds: [id], tagIds: [],
};
/** A create names its days in a list; every other field matches the template. */
const { weekday, ...templateFields } = template;
const createTemplate = { ...templateFields, weekdays: [weekday] };
const session = {
  name: 'Evening class', startsAt: '2026-11-01T01:30:00-07:00', endsAt: '2026-11-01T01:30:00-08:00',
  coachId: null, capacity: null, notes: null, programIds: [id], tagIds: [],
};

describe('weekly templates and materialized sessions', () => {
  it('limits cancellation notices to explicit opt-in and a plain text note of at most 1,000 characters', () => {
    const schema = scheduleContracts.cancelSession.body;
    expect(schema.parse({ revision: 1 })).toEqual({ revision: 1 });
    expect(schema.parse({ revision: 1, notify: true, note: '<b>Closed</b>\nTomorrow' })).toMatchObject({ notify: true, note: '<b>Closed</b>\nTomorrow' });
    expect(schema.safeParse({ revision: 1, notify: false, note: 'a'.repeat(1_000) }).success).toBe(true);
    for (const extra of [{ note: 'a'.repeat(1_001) }, { notify: 'true' }, { note: null }, { memberIds: [id] }, { gymId: otherId }])
      expect(schema.safeParse({ revision: 1, ...extra }).success).toBe(false);
    expect(scheduleRevisionRequestSchema.safeParse({ revision: 1, notify: true }).success).toBe(false);
  });
  it('accepts one or both notice channels, each at most once', () => {
    const schema = scheduleContracts.cancelSession.body;
    for (const channels of [['email'], ['sms'], ['email', 'sms'], ['sms', 'email']])
      expect(schema.parse({ revision: 1, notify: true, channels })).toMatchObject({ notify: true, channels });
    for (const channels of [[], ['email', 'email'], ['fax'], ['email', 'sms', 'email'], 'email', null])
      expect(schema.safeParse({ revision: 1, notify: true, channels }).success).toBe(false);
  });
  it('restores with an optional notice by one or both channels and no note', () => {
    const contract = scheduleContracts.restoreSession, schema = contract.body;
    expect(contract).toMatchObject({ method: 'post', path: '/api/schedule/sessions/{id}/restore',
      permission: { kind: 'staff', capability: 'schedule.manage' } });
    expect(schema.parse({ revision: 1 })).toEqual({ revision: 1 });
    for (const channels of [['email'], ['sms'], ['email', 'sms']])
      expect(schema.parse({ revision: 1, notify: true, channels })).toEqual({ revision: 1, notify: true, channels });
    for (const extra of [{ note: 'Back on' }, { notify: 'true' }, { channels: [] }, { channels: ['email', 'email'] }, { channels: ['fax'] },
      { memberIds: [id] }, { gymId: otherId }, { status: 'scheduled' }])
      expect(schema.safeParse({ revision: 1, ...extra }).success).toBe(false);
    for (const revision of [undefined, 0, 1.5, '1']) expect(schema.safeParse({ revision }).success).toBe(false);
    const validSession = { ...session, id, templateId: null, createdAt, revision: 2, status: 'scheduled' as const, cancelBefore: '2026-11-01T00:00:00Z' };
    expect(contract.response).toBe(restoreSessionResponseSchema);
    expect(restoreSessionResponseSchema.parse({ data: validSession })).toEqual({ data: validSession });
    expect(restoreSessionResponseSchema.parse({ data: validSession, restoredBookings: 0 })).toEqual({ data: validSession, restoredBookings: 0 });
    expect(restoreSessionResponseSchema.parse({ data: validSession, restoredBookings: 2 })).toEqual({ data: validSession, restoredBookings: 2 });
    for (const bad of [{ restoredBookings: -1 }, { restoredBookings: 1.5 }, { restoredBookings: null }, { restoredBookings: '0' }, { extra: true }])
      expect(restoreSessionResponseSchema.safeParse({ data: validSession, ...bad }).success).toBe(false);
  });
  it('preserves local wall time and accepts the repeated DST hour as a positive duration', () => {
    expect(createClassTemplateRequestSchema.parse(createTemplate)).toEqual(createTemplate);
    expect(createClassSessionRequestSchema.parse(session)).toEqual(session);
    // Sessions and templates no longer carry a class kind.
    expect(createClassSessionRequestSchema.safeParse({ ...session, kind: 'class' }).success).toBe(false);
    expect(createClassTemplateRequestSchema.safeParse({ ...createTemplate, kind: 'open_mat' }).success).toBe(false);
    expect(createClassTemplateRequestSchema.parse({ ...createTemplate, weekdays: [6], localStartTime: '23:59' }).weekdays).toEqual([6]);
  });
  it('accepts one or several weekdays, and refuses none, a repeat or the old single weekday', () => {
    for (const weekdays of [[1], [1, 3, 5], [6, 0], [0, 1, 2, 3, 4, 5, 6]])
      expect(createClassTemplateRequestSchema.parse({ ...createTemplate, weekdays }).weekdays).toEqual(weekdays);
    for (const weekdays of [[], [1, 1], [1, 3, 1]]) expect(createClassTemplateRequestSchema.safeParse({ ...createTemplate, weekdays }).success).toBe(false);
    expect(createClassTemplateRequestSchema.safeParse(templateFields).success).toBe(false);
    expect(createClassTemplateRequestSchema.safeParse({ ...createTemplate, weekday: 1 }).success).toBe(false);
    // The reply lists every template made, at least one.
    const created = { ...template, id, createdAt, revision: 1 };
    expect(scheduleContracts.createTemplate.response.parse({ data: [created, { ...created, id: otherId, weekday: 2 }] }).data).toHaveLength(2);
    expect(scheduleContracts.createTemplate.response.safeParse({ data: [] }).success).toBe(false);
    expect(scheduleContracts.createTemplate.response.safeParse({ data: created }).success).toBe(false);
    // An edit still carries a single weekday.
    expect(updateClassTemplateRequestSchema.safeParse({ ...template, revision: 1 }).success).toBe(true);
    expect(updateClassTemplateRequestSchema.safeParse({ ...createTemplate, revision: 1 }).success).toBe(false);
  });
  it.each(['24:00', '12:60', '1:30', '01:30:00', '01:30Z', ' 01:30'])('rejects invalid local time %s', (localStartTime) => {
    expect(createClassTemplateRequestSchema.safeParse({ ...createTemplate, localStartTime }).success).toBe(false);
  });
  it.each([-1, 7, 1.5, '1'])('rejects weekday %j', (weekday) => {
    expect(createClassTemplateRequestSchema.safeParse({ ...createTemplate, weekdays: [weekday] }).success).toBe(false);
    expect(createClassTemplateRequestSchema.safeParse({ ...createTemplate, weekdays: [1, weekday] }).success).toBe(false);
  });
  it.each([0, -1, 0.5, 2_147_483_648, '30'])('rejects invalid duration/capacity %j', (value) => {
    expect(createClassTemplateRequestSchema.safeParse({ ...createTemplate, durationMinutes: value }).success).toBe(false);
    expect(createClassTemplateRequestSchema.safeParse({ ...createTemplate, capacity: value }).success).toBe(false);
    expect(updateSessionCapacityRequestSchema.safeParse({ capacity: value, revision: 1 }).success).toBe(false);
  });
  it('requires unique mapping IDs and positive capacity or null', () => {
    for (const change of [{ programIds: [id, id] }, { programIds: ['program-1'] }, { tagIds: [id, id] }, { coachId: 'coach-1' }]) {
      expect(createClassTemplateRequestSchema.safeParse({ ...createTemplate, ...change }).success).toBe(false);
      expect(createClassSessionRequestSchema.safeParse({ ...session, ...change }).success).toBe(false);
    }
    expect(createClassSessionRequestSchema.parse({ ...session, capacity: 1 }).capacity).toBe(1);
    expect(updateSessionCapacityRequestSchema.parse({ capacity: null, revision: 2 }).capacity).toBeNull();
  });
  it('creates and updates a template or session that names no program', () => {
    for (const [schema, body] of [
      [createClassTemplateRequestSchema, createTemplate], [updateClassTemplateRequestSchema, { ...template, revision: 1 }],
      [createClassSessionRequestSchema, session], [updateClassSessionRequestSchema, { ...session, revision: 1 }],
    ] as const) {
      expect(schema.parse({ ...body, programIds: [] }).programIds).toEqual([]);
      // The list itself is still required: a save always states the class's programs.
      expect(schema.safeParse({ ...body, programIds: undefined }).success).toBe(false);
    }
  });
  it('reads a stored class without a program, such as open training that counts toward none', () => {
    const stored = { ...session, programIds: [], id, templateId: null, createdAt, revision: 1, status: 'scheduled', cancelBefore: session.startsAt };
    expect(classSessionSchema.parse(stored).programIds).toEqual([]);
    expect(classSessionSchema.safeParse({ ...stored, programIds: [id, id] }).success).toBe(false);
  });
  it('compares session instants rather than their wall-time strings', () => {
    for (const endsAt of [session.startsAt, '2026-11-01T01:45:00-06:00']) {
      expect(createClassSessionRequestSchema.safeParse({ ...session, endsAt }).success).toBe(false);
      expect(updateClassSessionRequestSchema.safeParse({ ...session, endsAt, revision: 1 }).success).toBe(false);
    }
    expect(classSessionSchema.safeParse({ ...session, id, templateId: null, createdAt, revision: 1, status: 'deleted' }).success).toBe(false);
  });
  it('accepts full replacement edits only with the revision read by the client', () => {
    for (const [schema, body] of [
      [updateClassTagRequestSchema, { name: 'Open training' }],
      [updateClassTemplateRequestSchema, template], [updateClassSessionRequestSchema, session],
    ] as const) {
      expect(schema.safeParse(body).success).toBe(false);
      for (const revision of [0, -1, 1.5, '1']) expect(schema.safeParse({ ...body, revision }).success).toBe(false);
      expect(schema.safeParse({ ...body, revision: 2 }).success).toBe(true);
    }
    expect(scheduleRevisionRequestSchema.safeParse({}).success).toBe(false);
  });
  it('rejects missing revisions on every schedule mutation that edits or deletes a record', () => {
    for (const endpoint of [scheduleContracts.updateTag, scheduleContracts.deleteTag, scheduleContracts.updateTemplate,
      scheduleContracts.deleteTemplate, scheduleContracts.updateSession, scheduleContracts.cancelSession,
      scheduleContracts.restoreSession, scheduleContracts.swapCoach, scheduleContracts.updateNotes, scheduleContracts.updateCapacity]) {
      expect(endpoint.body.safeParse({}).success).toBe(false);
    }
    expect(classTagSchema.safeParse({ id, name: 'Open', createdAt }).success).toBe(false);
    expect(classTemplateSchema.safeParse({ ...template, id, createdAt }).success).toBe(false);
  });
  it('rejects authority and server-owned fields in create requests', () => {
    for (const extra of [{ gymId: otherId }, { id }, { revision: 1 }, { templateId: id }, { status: 'cancelled' }]) {
      expect(createClassSessionRequestSchema.safeParse({ ...session, ...extra }).success).toBe(false);
    }
  });
  it('requires the server-derived cutoff on read responses and rejects it on writes', () => {
    const cancelBefore = '2026-11-01T00:00:00Z';
    const read = { ...session, id, templateId: null, createdAt, revision: 1, status: 'scheduled' };
    expect(classSessionSchema.safeParse(read).success).toBe(false);
    expect(classSessionSchema.parse({ ...read, cancelBefore }).cancelBefore).toBe(cancelBefore);
    expect(createClassSessionRequestSchema.safeParse({ ...session, cancelBefore }).success).toBe(false);
    expect(updateClassSessionRequestSchema.safeParse({ ...session, revision: 1, cancelBefore }).success).toBe(false);
  });
  it('extends strict offset pagination with real schedule filters and a forward interval', () => {
    const query = { from: session.startsAt, until: session.endsAt, programId: id, tagId: otherId };
    expect(classSessionListQuerySchema.parse(query)).toMatchObject({ ...query, limit: 50, offset: 0 });
    expect(classSessionListQuerySchema.parse({ ...query, limit: '10', offset: '5' })).toMatchObject({ limit: 10, offset: 5 });
    expect(classSessionListQuerySchema.safeParse({ ...query, until: query.from }).success).toBe(false);
    expect(classSessionListQuerySchema.safeParse({ ...query, limit: 101 }).success).toBe(false);
    expect(classSessionListQuerySchema.safeParse({ ...query, gymId: otherId }).success).toBe(false);
  });
  it('keeps staff fields aligned with the locked database columns', () => {
    type TemplateRow = typeof classTemplates.$inferSelect;
    type SessionRow = typeof classSessions.$inferSelect;
    type TagRow = typeof classTags.$inferSelect;
    // `kind` stays in both tables, unread, until a later release drops it.
    expectTypeOf<Omit<ClassTemplate, 'programIds' | 'tagIds' | 'createdAt'>>()
      .toExtend<Omit<TemplateRow, 'gymId' | 'createdAt' | 'kind'>>();
    expectTypeOf<Omit<ClassSession, 'programIds' | 'tagIds' | 'createdAt' | 'startsAt' | 'endsAt'>>()
      .toExtend<Omit<SessionRow, 'gymId' | 'createdAt' | 'startsAt' | 'endsAt' | 'occurrenceStartsAt' | 'restoreCount' | 'kind'>>();
    expectTypeOf<Omit<ClassTag, 'createdAt'>>().toExtend<Omit<TagRow, 'gymId' | 'createdAt'>>();
  });
  it('lets all staff read schedules and edit notes; only scheduling roles change sessions', () => {
    for (const endpoint of Object.values(scheduleContracts)) {
      expect(isRoutePermission(endpoint.permission)).toBe(true);
      for (const role of ['owner', 'admin', 'coach'] as const) expect(canStaff([role], endpoint.permission.capability)).toBe(true);
      expect(canStaff([], endpoint.permission.capability)).toBe(false);
      const deskAllowed = endpoint.method === 'get' || endpoint.path.endsWith('/notes');
      expect(canStaff(['front_desk'], endpoint.permission.capability)).toBe(deskAllowed);
    }
    expect(Object.values(scheduleContracts).some((endpoint) => endpoint.method === 'delete' && endpoint.path.includes('/sessions'))).toBe(false);
  });
});
