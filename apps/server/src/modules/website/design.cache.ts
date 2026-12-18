// SPDX-License-Identifier: AGPL-3.0-only

/**
 * A bounded cache shared by an install's gyms. Each gym keeps at most `share` entries: past it, the gym's own least
 * recently used one goes, so a gym that keeps changing its design can't push out the others'. Past `limit` in all, the
 * least recently used entry of the gym that used the cache longest ago goes. `limit` is at least `share`.
 */
export class GymCache<T> {
  /** By gym, then by key; both in order of use, oldest first. No gym here is empty. */
  private readonly gyms = new Map<string, Map<string, { readonly value: T }>>();
  private size = 0;
  constructor(private readonly share: number, private readonly limit: number) {}

  /** The entry, wrapped so that a kept null or undefined isn't taken for a missing one. */
  get(gymId: string, key: string): { readonly value: T } | undefined {
    const entries = this.gyms.get(gymId), entry = entries?.get(key);
    if (!entries || !entry) return undefined;
    entries.delete(key); entries.set(key, entry);
    this.gyms.delete(gymId); this.gyms.set(gymId, entries);
    return entry;
  }

  set(gymId: string, key: string, value: T): void {
    const entries = this.gyms.get(gymId) ?? new Map<string, { readonly value: T }>();
    if (entries.delete(key)) this.size--;
    entries.set(key, { value }); this.size++;
    this.gyms.delete(gymId); this.gyms.set(gymId, entries);
    if (entries.size > this.share) this.dropOldest(gymId, entries);
    else if (this.size > this.limit) for (const [id, oldest] of this.gyms) { this.dropOldest(id, oldest); break; }
  }

  private dropOldest(gymId: string, entries: Map<string, { readonly value: T }>) {
    for (const key of entries.keys()) { entries.delete(key); this.size--; break; }
    if (!entries.size) this.gyms.delete(gymId);
  }
}
