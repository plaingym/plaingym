// SPDX-License-Identifier: AGPL-3.0-only
import { createFileRoute } from '@tanstack/react-router';
import { PortalPrivatePacks } from '../../../features/portal/privates/packs/page.js';

export const Route = createFileRoute('/portal/privates/packs')({ component: PortalPrivatePacks });
