// SPDX-License-Identifier: AGPL-3.0-only
import { parseResponse } from '../../lib/response.js';
import { useQuery } from '@tanstack/react-query';
import { healthContracts, updateAvailableResponseSchema, type UpdateChannel } from '@plaingym/shared/contracts';
import { api } from '../../lib/api.js';
import { t } from '../../lib/i18n.js';

const label = (key: string, values?: Record<string, string | number>) => t('health/updates:banner.' + key, values);
export const updatingGuideUrl = 'https://github.com/plaingym/plaingym/blob/main/docs/updating.md';
const linkClass = 'inline-flex min-h-11 items-center font-medium underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';
/** The releases the install follows, as the update details name them; an app that names none follows stable releases. */
export const channelLabel = (channel: UpdateChannel | undefined) => t('health/updates:channel.' + (channel ?? 'stable'));
/**
 * The heading says what the banner is about. A release the check couldn't read has no changelog link (an invalid
 * `RELEASE_REPOSITORY`); a newer patch that shows at all is one that didn't install by itself; anything else is a newer
 * minor or major release. An install on the nightly channel takes every newer version of its major by itself unless it
 * changes the database: a newer one of its own minor that shows didn't, and a newer minor shows until it installs, since
 * it may need an update by hand.
 */
export function bannerTitle(details: BannerDetails) {
  if (details.releaseUrl === null) return label('titleBlocked');
  if (!sameSeries(details)) return label('title');
  return label(details.channel === 'nightly' ? 'titleNightlyHeld' : 'titlePatchHeld');
}
type BannerDetails = { currentVersion: string; latestVersion: string; releaseUrl: string | null; channel?: UpdateChannel | undefined };
/** A newer version of the running minor that shows at all didn't install by itself. */
function sameSeries({ currentVersion, latestVersion }: BannerDetails) {
  const series = (version: string) => version.split('.').slice(0, 2).join('.');
  return series(currentVersion) === series(latestVersion);
}
/**
 * "Update available — changelog" for staff who manage settings, when the latest release is a newer minor or major, or a
 * patch that won't install by itself. The server's message says which and what to do about it, and a link opens the
 * updating guide. The server reads the release list at most once a day; any failure here (offline, a refused request)
 * shows nothing.
 */
export function UpdateBanner({ gymId }: { gymId: string }) {
  // Under the health query's key, so the health page's Refresh also rereads it.
  const query = useQuery({ queryKey: ['health', gymId, 'update'], queryFn: async ({ signal }) => {
    const result = await api.GET(healthContracts.getUpdate.path, { signal, cache: 'no-store' });
    if (!result.response.ok) throw new Error('Update check failed');
    return parseResponse(updateAvailableResponseSchema, result.data).data;
  }, staleTime: 60 * 60_000, retry: false,
    // While the server's first read of the release list is running it answers `unavailable` with no check time, so ask again
    // soon. An `unavailable` with a time is a failed read: the server retries hourly by itself, so the usual pace is enough.
    refetchInterval: (current) => current.state.data?.status === 'unavailable' && current.state.data.checkedAt === null ? 60_000 : 6 * 60 * 60_000 });
  const details = query.data?.details;
  if (!query.data || !details?.available) return null;
  // A release that can't install, or a patch held back, is a caution, in the warning colours; a newer release is a note.
  const caution = details.releaseUrl === null || sameSeries(details);
  return <div role="status" data-testid="update-banner" data-tone={caution ? 'warning' : 'info'}
    className={'flex flex-col gap-2 border-b px-4 py-3 text-sm sm:flex-row sm:items-center sm:gap-4 sm:px-6 ' + (caution ? 'border-warning/40 bg-warning/10' : 'border-border bg-muted')}>
    <p className="min-w-0 max-w-prose flex-1">
      <span className="font-semibold">{bannerTitle(details)}</span>
      <span aria-hidden="true"> — </span>
      {query.data.message}
      <span className="block text-muted-foreground">{label('channel', { channel: channelLabel(details.channel) })}</span>
    </p>
    <div className="flex flex-wrap gap-x-4 sm:ms-auto">
      <a href={updatingGuideUrl} target="_blank" rel="noreferrer" className={linkClass}>{label('guide')}</a>
      {details.releaseUrl && <a href={details.releaseUrl} target="_blank" rel="noreferrer" className={linkClass}>{label('changelog')}</a>}
    </div>
  </div>;
}
