// SPDX-License-Identifier: AGPL-3.0-only
import type { ReactNode } from 'react';

/** The heading of a catalog section (plans, tax rates, charge types, class packs, discounts), with its add button beside it. */
export function CatalogHeader({ title, children }: { title: string; children?: ReactNode }) {
  return <div className="flex min-w-0 flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
    <h2 className="text-lg font-semibold">{title}</h2>
    {children}
  </div>;
}
