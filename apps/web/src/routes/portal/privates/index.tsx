// SPDX-License-Identifier: AGPL-3.0-only
import { createFileRoute } from '@tanstack/react-router';
import { PortalPrivatesView } from '../../../features/privates/list/portal.js';

export const Route = createFileRoute('/portal/privates/')({ component: PortalPrivatesView });
