// SPDX-License-Identifier: AGPL-3.0-only
import { publicBrandingSchema } from '@plaingym/shared/contracts';

export interface PublicContact { phone?: string | null | undefined; email?: string | null | undefined }
const contactSchema = publicBrandingSchema.pick({ phone: true, email: true }).strip();
/**
 * The phone number and email address the gym published for visitors, kept in the website module's settings. They show on
 * the core public pages and signed links with the website turned off too. A saved value that doesn't read gives neither.
 */
export function publicContact(moduleValue: unknown): PublicContact {
  const contact = contactSchema.safeParse(moduleValue);
  return contact.success ? contact.data : {};
}
/** Whether visitors have a published way to reach the gym: its public phone number or email address. */
export const hasPublicContact = (contact: PublicContact) => Boolean(contact.phone || contact.email);
