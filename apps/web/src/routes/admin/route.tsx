// SPDX-License-Identifier: AGPL-3.0-only
import { useEffect, useRef } from 'react';
import { createFileRoute, Navigate, Outlet, useRouterState } from '@tanstack/react-router';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { t } from '../../lib/i18n.js';
import { Alert } from '../../components/ui/alert.js';
import { ErrorState, LoadingState } from '../../components/ui/states.js';
import { useBootstrap, useShellServices } from '../../app/context.js';
import { clearStoredReturnTo, destinationOptions, isAreaStart, locationPath, loginRedirect, noteSignedInPage, storedAreaReturnTo, underArea } from '../../app/return-to.js';
import { AdminShell } from '../../app/admin-shell.js';
import { UpdateBanner } from '../../features/health/update-banner.js';
import { canStaff } from '@plaingym/shared';
function AdminLayout() {
  const bootstrap = useBootstrap();
  const services = useShellServices();
  const queryClient = useQueryClient();
  const currentPath = useRouterState({ select: state => locationPath(state.location) });
  const atStart = isAreaStart(currentPath, '/admin');
  const forwarded = useRef<string | null>(null);
  const hasSession = Boolean(bootstrap.data?.session);
  useEffect(() => {
    if (hasSession) clearStoredReturnTo();
    if (!atStart) forwarded.current = null;
  }, [hasSession, atStart]);
  // After the clearing above: if the session ends on this page, only the same login returns to it.
  const gymId = bootstrap.data?.gym.id, userId = bootstrap.data?.session?.userId;
  useEffect(() => { if (gymId && userId) noteSignedInPage(gymId, userId, currentPath); }, [gymId, userId, currentPath]);
  const logout = useMutation({ mutationFn: () => services.signOut(), onSuccess: async () => {
    clearStoredReturnTo();
    await queryClient.cancelQueries(); queryClient.clear();
    // Reload removes route caches and any mounted state belonging to the previous account.
    window.location.assign('/login');
  } });
  if (bootstrap.isPending) return <main id="main-content" className="px-4 py-6 sm:px-6"><LoadingState /></main>;
  // A failed background read keeps the screen and its unsaved input; the error shows only while there is no summary.
  if (bootstrap.isError && !bootstrap.data) return <main id="main-content" className="px-4 py-6 sm:px-6"><ErrorState title={t('shell/shell:loadFailed')} onRetry={() => void bootstrap.refetch()} /></main>;
  const { session } = bootstrap.data;
  // The location turns to the next page as soon as it starts loading. While a redirect below is under way, render
  // nothing, so a re-render can't replace it with another; a staff screen stays up until the next page is ready.
  const leaving = !underArea(currentPath, '/admin');
  if (!session) return leaving ? null : <Navigate {...loginRedirect(currentPath)} />;
  if (atStart && !forwarded.current) forwarded.current = storedAreaReturnTo(bootstrap.data.gym.id, session, '/admin');
  if (atStart && forwarded.current) return <Navigate {...destinationOptions(forwarded.current)} />;
  if (session.roles.length === 0) return leaving ? null : session.member ? <Navigate to="/portal" replace /> : <main id="main-content" className="px-4 py-6 sm:px-6"><Alert variant="error">{t('shell/shell:noAccess')}</Alert></main>;
  const banner = canStaff(session.roles, 'settings.manage') ? <UpdateBanner gymId={bootstrap.data.gym.id} /> : null;
  return <AdminShell state={{ ...bootstrap.data, session }} banner={banner} onSignOut={() => logout.mutate()} signingOut={logout.isPending}>
    {logout.isError && <Alert variant="error" focusOnReveal>{t('shell/shell:error')}</Alert>}<Outlet />
  </AdminShell>;
}
export const Route = createFileRoute('/admin')({ component: AdminLayout });
