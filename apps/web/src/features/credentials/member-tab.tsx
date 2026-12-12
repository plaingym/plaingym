// SPDX-License-Identifier: AGPL-3.0-only
import { useQuery } from '@tanstack/react-query';
import { useBootstrap } from '../../app/context.js';
import type { ExtensionViewProps } from '../../lib/registries.js';
import { credentialClient, credentialKeys } from './api.js';
import { HolderCredentials } from './holder-panel.js';
import { recordsText as text } from './text.js';

/** Whether the gym has a credential type this person may see, archived ones included: nothing shows before a gym adds one. */
export function useCredentialTypesListed() {
  const gym = useBootstrap().data?.gym;
  const types = useQuery({ queryKey: credentialKeys.types(gym?.id ?? '', true), enabled: Boolean(gym),
    queryFn: ({ signal }) => credentialClient.types(true, signal) });
  return Boolean(types.data?.length);
}

/** The member profile's Credentials tab. */
export function CredentialsTab({ memberId }: ExtensionViewProps) {
  return memberId ? <HolderCredentials holder={{ memberId }}/> : null;
}

/** A staff profile's credentials, below its form; a profile linked to a member shows the member's records. */
export function StaffProfileCredentials({ staffProfileId }: { staffProfileId: string }) {
  if (!useCredentialTypesListed()) return null;
  return <section aria-labelledby={'credentials-' + staffProfileId} className="min-w-0 space-y-3 border-t border-border pt-4">
    <h3 id={'credentials-' + staffProfileId} className="font-semibold">{text('staffTitle')}</h3>
    <HolderCredentials holder={{ staffProfileId }} headingLevel={4}/>
  </section>;
}
