// SPDX-License-Identifier: AGPL-3.0-only
// An announcement's text as each language's readers get it: the gym's own words, then that language's opt-out line.
import { useEffect, useState } from 'react';
import { announcementStopLine, englishLanguage, languagePacks, resolveLanguage, smsSegments } from '@plaingym/shared';
import { catalogLoaders } from '@plaingym/shared/locale-chunks';

export interface SmsVersion {
  language: string;
  /** The language's own name. */
  name: string;
  /** The whole text, with the gym's name in front. */
  text: string;
  characters: number;
  segments: number;
}

export interface SmsVersions {
  /** What a reader in the gym's language gets: everyone who chose no other. */
  main: SmsVersion;
  /** Every language, the gym's first. A language whose line isn't loaded yet is left out. */
  all: SmsVersion[];
}

/** The opt-out line of each language, loading the other languages' catalogs once texts are on. */
function useStopLines(enabled: boolean): ReadonlyMap<string, string> {
  const [lines, setLines] = useState<ReadonlyMap<string, string>>(() => new Map([[englishLanguage, announcementStopLine]]));
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    for (const [language, load] of Object.entries(catalogLoaders)) {
      // A catalog that fails to load only leaves that language's count out; the server still checks every recipient.
      void load().then(catalog => {
        const line = catalog['announcements/send']?.smsStopLine;
        if (current && typeof line === 'string') setLines(previous => new Map(previous).set(language, line));
      }, () => undefined);
    }
    return () => { current = false; };
  }, [enabled]);
  return lines;
}

export function useSmsVersions(enabled: boolean, gymName: string, gymLanguage?: string): (body: string) => SmsVersions {
  const lines = useStopLines(enabled);
  const gym = resolveLanguage([gymLanguage]);
  return body => {
    const version = (language: string, name: string, line: string): SmsVersion => {
      const text = `${gymName}: ${body.trim()}\n${line}`;
      return { language, name, text, characters: text.length, segments: smsSegments(text).segments };
    };
    const all = [...languagePacks].sort((a, b) => Number(b.tag === gym) - Number(a.tag === gym))
      .flatMap(pack => { const line = lines.get(pack.tag); return line ? [version(pack.tag, pack.name, line)] : []; });
    return { main: all.find(item => item.language === gym) ?? version(englishLanguage, 'English', announcementStopLine), all };
  };
}
