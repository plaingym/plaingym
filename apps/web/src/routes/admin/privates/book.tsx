// SPDX-License-Identifier: AGPL-3.0-only
import { createFileRoute } from '@tanstack/react-router';
import { BookPrivatePage } from '../../../features/privates/book/page.js';
export const Route = createFileRoute('/admin/privates/book')({ component: BookPrivatePage });
