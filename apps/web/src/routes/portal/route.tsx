// SPDX-License-Identifier: AGPL-3.0-only
import { createFileRoute } from '@tanstack/react-router';
import { useBrandTheme } from '../../app/brand.js';
import { usePortalChunks } from '../../features/portal/shell/chunks.js';
import { PortalShell } from '../../features/portal/shell/shell.js';

export const Route = createFileRoute('/portal')({ component: PortalRoute });

function PortalRoute() {
  usePortalChunks();
  const ready = useBrandTheme();
  return ready ? <PortalShell /> : null;
}
