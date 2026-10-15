/** Bounded set of keys that expire after a TTL; the oldest key is evicted when full. */
export class TtlSet {
  private readonly entries = new Map<string, number>();

  constructor(
    private readonly ttlMs: number,
    private readonly max: number,
    private readonly now: () => number,
  ) {}

  /**
   * Record a key, pruning expired ones first.
   * @param key - the key.
   * @returns true when the key was new (or had expired), false when still live.
   */
  add(key: string): boolean {
    const t = this.now();
    this.prune(t);
    if (this.entries.has(key)) return false;
    if (this.entries.size >= this.max)
      this.entries.delete(this.entries.keys().next().value as string);
    this.entries.set(key, t);
    return true;
  }

  /**
   * Inspect a key without recording it, pruning expired ones first.
   * @param key - the key.
   * @returns 'seen' when live, 'full' when new but the set holds max unexpired keys, else 'new'.
   */
  status(key: string): 'new' | 'seen' | 'full' {
    this.prune(this.now());
    if (this.entries.has(key)) return 'seen';
    return this.entries.size >= this.max ? 'full' : 'new';
  }

  /** Number of live-or-unpruned keys. */
  get size(): number {
    return this.entries.size;
  }

  private prune(t: number): void {
    for (const [key, at] of this.entries) {
      if (t - at < this.ttlMs) break;
      this.entries.delete(key);
    }
  }
}
