// SPDX-License-Identifier: AGPL-3.0-only
import { createFileRoute } from '@tanstack/react-router';
import { PortalPrivateBookingView } from '../../../features/portal/privates/book/page.js';

export const Route = createFileRoute('/portal/privates/book')({ component: PortalPrivateBookingView });
