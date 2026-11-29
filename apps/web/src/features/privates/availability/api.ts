// SPDX-License-Identifier: AGPL-3.0-only
import * as c from '@plaingym/shared/contracts';
import { memberRequest } from '../../members/api.js';

const at = (id: string) => encodeURIComponent(id);
export const availabilityClient = {
  /** Every instructor, by display name, from the general instructor list every staff role reads. */
  async instructors(signal?: AbortSignal): Promise<c.PrivateInstructor[]> {
    const rows: c.PrivateInstructor[] = [];
    for (;;) {
      const page = await memberRequest(c.privateInstructorListResponseSchema, `/api/privates/instructors?limit=100&offset=${rows.length}`, 'GET',
        undefined, signal);
      rows.push(...page.data);
      if (rows.length >= page.pagination.total) return rows;
      if (!page.data.length) throw new Error('Incomplete instructor list');
    }
  },
  async read(instructorId: string, signal?: AbortSignal) {
    return (await memberRequest(c.privateAvailabilityResponseSchema, `/api/privates/instructors/${at(instructorId)}/availability`, 'GET',
      undefined, signal)).data;
  },
  async createWindow(instructorId: string, input: c.CreatePrivateWindowRequest) {
    return (await memberRequest(c.privateWindowResponseSchema, `/api/privates/instructors/${at(instructorId)}/windows`, 'POST',
      c.createPrivateWindowRequestSchema.parse(input))).data;
  },
  async updateWindow(windowId: string, input: c.UpdatePrivateWindowRequest) {
    return (await memberRequest(c.privateWindowResponseSchema, `/api/privates/windows/${at(windowId)}`, 'PATCH',
      c.updatePrivateWindowRequestSchema.parse(input))).data;
  },
  async deleteWindow(windowId: string, revision: number) {
    await memberRequest(c.privateAvailabilityDeletedResponseSchema, `/api/privates/windows/${at(windowId)}`, 'DELETE', { revision });
  },
  async createTimeOff(instructorId: string, input: c.CreatePrivateTimeOffRequest) {
    return (await memberRequest(c.privateTimeOffResponseSchema, `/api/privates/instructors/${at(instructorId)}/time-off`, 'POST',
      c.createPrivateTimeOffRequestSchema.parse(input))).data;
  },
  async deleteTimeOff(timeOffId: string, revision: number) {
    await memberRequest(c.privateAvailabilityDeletedResponseSchema, `/api/privates/time-off/${at(timeOffId)}`, 'DELETE', { revision });
  },
};
export type AvailabilityClient = typeof availabilityClient;
