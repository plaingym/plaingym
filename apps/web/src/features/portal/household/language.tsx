// SPDX-License-Identifier: AGPL-3.0-only
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { portalContracts, type PortalMember } from '@plaingym/shared/contracts';
import { t } from '../../../lib/i18n.js';
import { LanguageSaveStatus, LanguageSelect, MenuLanguage, reloadInto, useGymLanguage, VisitorLanguageChoice } from '../../account/language.js';
import { usePortalScope, type PortalScope } from './api.js';

type Reloading = Parameters<typeof reloadInto>[1];
const text = (key: string, values?: Record<string, string>) => t('shell/language:' + key, values);
/** Saves a member's own language through the portal: an adult's own, or the payer's choice for a child. */
const saveLanguage = async (scope: PortalScope, member: Pick<PortalMember, 'id' | 'revision'>, language: string | null) =>
  scope.own(await scope.call(portalContracts.changeMemberLanguage, { language, revision: member.revision }, { memberId: member.id })).data;

/**
 * The portal header's switcher, in the account menu. A login with a member of its own saves that member's language and the
 * portal reloads in it, when it decides it (not a child's own login); a payer who isn't on the roster switches like a
 * visitor. Hidden while the gym has the switcher off.
 */
export function PortalLanguageChoice({ memberId, location }: { memberId: string | null; location?: Reloading }) {
  const { switcher } = useGymLanguage();
  if (!switcher) return null;
  return memberId ? <OwnLanguage memberId={memberId} location={location} /> : <MenuLanguage><VisitorLanguageChoice location={location} /></MenuLanguage>;
}

function OwnLanguage({ memberId, location }: { memberId: string; location?: Reloading }) {
  const scope = usePortalScope();
  // Under the household's subtree, so a profile save elsewhere in the portal reads it again.
  const member = useQuery({ queryKey: [...scope.key, 'household', 'language', memberId], enabled: scope.ready, staleTime: 0,
    queryFn: async () => scope.own(await scope.call(portalContracts.profile, undefined, { memberId })).data });
  const save = useMutation({ mutationFn: (language: string | null) => saveLanguage(scope, member.data!, language), onSuccess: () => reloadInto(undefined, location) });
  // A child's own login reads its member but doesn't decide its language: the payer does, on the household page.
  if (member.data?.manageable !== true) return null;
  const busy = save.isPending || save.isSuccess;
  return <MenuLanguage>
    <LanguageSelect label={text('label')} value={busy ? save.variables ?? null : member.data.language ?? null} fallback={member.data.leadLanguage ?? null} disabled={busy}
      onChange={language => { if (language !== (member.data?.language ?? null)) save.mutate(language); }} />
    <LanguageSaveStatus pending={busy} failed={save.isError} />
  </MenuLanguage>;
}

/**
 * The household page's language for one member the login decides for: the adult's own (the portal then reloads in it), or
 * a child's for the payer. `start` and `finish` share the page's one pending flag per member.
 */
export function MemberLanguage({ member, scope, self, pending, start, finish, location }: {
  member: PortalMember; scope: PortalScope; self: boolean; pending: boolean; start(): boolean; finish(): void; location?: Reloading;
}) {
  const cache = useQueryClient();
  const save = useMutation({
    mutationFn: async (language: string | null) => {
      if (!start()) return false;
      try { await saveLanguage(scope, member, language); return true; } finally { finish(); }
    },
    onSuccess: async saved => {
      if (!saved) return;
      if (self) reloadInto(undefined, location);
      else await cache.invalidateQueries({ queryKey: [...scope.key, 'household'] });
    },
  });
  const reloading = self && save.isSuccess && save.data;
  return <div className="max-w-sm space-y-2">
    <LanguageSelect label={self ? text('label') : text('labelFor', { name: `${member.firstName} ${member.lastName}` })}
      value={reloading ? save.variables ?? null : member.language ?? null} fallback={member.leadLanguage ?? null} disabled={pending || save.isPending || !!reloading}
      onChange={language => { if (language !== (member.language ?? null)) save.mutate(language); }} />
    <LanguageSaveStatus pending={save.isPending || !!reloading} failed={save.isError} />
  </div>;
}
