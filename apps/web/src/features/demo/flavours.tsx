// SPDX-License-Identifier: AGPL-3.0-only
import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { createJsonTransport } from '../../lib/api.js';
import { t } from '../../lib/i18n.js';
import { inPageLanguage } from './copy.js';
import { DemoMenuLink, useDemoSandbox } from './notice.js';

const request = createJsonTransport();
/** The gym's own flavour, whether it has ranks, and each flavour the install runs with its showcase's address (none while starting). */
export interface DemoFlavours {
  readonly flavour: string; readonly ranks: boolean;
  readonly flavours: readonly { readonly id: string; readonly showcase: string | null }[];
}
const flavourId = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const isFlavourId = (value: unknown): value is string => typeof value === 'string' && value.length <= 40 && flavourId.test(value);
const isAddress = (value: unknown): value is string => {
  if (typeof value !== 'string') return false;
  try { return new URL(value).protocol === 'https:'; } catch { return false; }
};
// TODO(CCR): parse with the shared contract once `demoFlavoursResponse` moves from `apps/server/src/demo/demo.routes.ts` to `@plaingym/shared/contracts`.
export function parseDemoFlavours(value: unknown): DemoFlavours {
  const data = (value as { data?: unknown } | null)?.data as Partial<Record<keyof DemoFlavours, unknown>> | undefined;
  const flavours = data?.flavours;
  if (!data || !isFlavourId(data.flavour) || typeof data.ranks !== 'boolean' || !Array.isArray(flavours)
    || !flavours.every((item: { id?: unknown; showcase?: unknown } | null) => item && isFlavourId(item.id) && (item.showcase === null || isAddress(item.showcase))))
    throw new Error('Invalid demo flavours response');
  return { flavour: data.flavour, ranks: data.ranks, flavours: flavours as DemoFlavours['flavours'] };
}
/** The sandbox's flavours. Fetched only in a sandbox or showcase, where they are shown. */
export function useDemoFlavours(enabled = true) {
  const sandbox = useDemoSandbox();
  return useQuery({ queryKey: ['demo', 'flavours'], enabled: sandbox && enabled, retry: false, staleTime: 60_000,
    queryFn: async ({ signal }) => parseDemoFlavours(await request('/api/demo/flavours', undefined, signal)) });
}
/** Whether the sandbox's gym has ranks; a gym whose flavours haven't loaded reads as having them, as every demo gym did before flavours. */
export function useDemoRanks(): boolean {
  return useDemoFlavours().data?.ranks ?? true;
}
/** A flavour's name as a kind of gym; a flavour no message names shows its id. */
export function flavourLabel(id: string): string {
  const key = `demo/demo:flavour.${id}`, label = t(key);
  return label === key ? id : label;
}
/**
 * The other kinds of gym the demo runs as, each opening its own shared demo: on the start page and in the Demo menu. A
 * flavour still starting has no link yet. Nothing shows when the install runs one flavour.
 * A showcase opened with `?flavour=<id>` naming another flavour that is ready moves to that flavour's showcase.
 */
export function SwitchGymType({ headingId, headingClassName }: { headingId: string; headingClassName: string }) {
  const { data } = useDemoFlavours();
  const others = data?.flavours.filter(({ id }) => id !== data.flavour) ?? [];
  if (!others.length) return null;
  return <section className="space-y-2" aria-labelledby={headingId}>
    <h3 id={headingId} className={headingClassName}>{t('demo/demo:switchType')}</h3>
    <p className="text-sm">{t('demo/demo:switchTypeHelp')}</p>
    <ul className="space-y-2">{others.map(({ id, showcase }) => <li key={id}>
      {showcase ? <DemoMenuLink href={inPageLanguage(showcase)}>{flavourLabel(id)}</DemoMenuLink>
        : <p className="flex min-h-11 items-center rounded-md border border-dashed border-border px-3 py-2 text-sm text-muted-foreground">
          {t('demo/demo:switchTypeStarting', { name: flavourLabel(id) })}</p>}
    </li>)}</ul>
  </section>;
}
const replaceLocation = (url: string) => window.location.replace(url);
/** On a showcase, `?flavour=<id>` naming another ready flavour opens that flavour's showcase; an unknown or starting one stays here. */
export function useFlavourLink(showcase: boolean, navigate: (url: string) => void = replaceLocation) {
  const [wanted] = useState(() => new URLSearchParams(window.location.search).get('flavour'));
  const { data } = useDemoFlavours(showcase && !!wanted);
  useEffect(() => {
    if (!showcase || !data || !wanted || wanted === data.flavour) return;
    const target = data.flavours.find(({ id }) => id === wanted)?.showcase;
    if (target) navigate(inPageLanguage(target));
  }, [showcase, data, wanted, navigate]);
}
