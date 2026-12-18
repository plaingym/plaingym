// SPDX-License-Identifier: AGPL-3.0-only
import { createFileRoute, Outlet } from '@tanstack/react-router';
import { useBrandTheme } from '../../app/brand.js';

export const Route = createFileRoute('/kiosk')({ component: KioskRoute });

function KioskRoute() {
  const ready = useBrandTheme();
  return ready ? <Outlet /> : null;
}
