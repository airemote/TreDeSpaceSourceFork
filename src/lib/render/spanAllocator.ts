// -----------------------------------------------------------------------------
// First-fit span allocator over abstract units — the cull pages' bookkeeping
// (cullPages.ts). Pure: no GPU types, unit-tested in Node.
// -----------------------------------------------------------------------------

/** A free or used run of allocation units. */
export type Span = { start: number; count: number };

/** First-fit allocator over `capacity` units; freed spans merge with their
 *  neighbours so a page frees back to one span when it empties. */
export class SpanAllocator {
  readonly capacity: number;
  private free: Span[];
  private used = 0;

  constructor(capacity: number) {
    this.capacity = capacity;
    this.free = capacity > 0 ? [{ start: 0, count: capacity }] : [];
  }

  get isEmpty(): boolean {
    return this.used === 0;
  }

  /** A span of `count` units, or null when no free run is long enough. */
  alloc(count: number): Span | null {
    const i = this.free.findIndex((s) => s.count >= count);
    if (i < 0) {
      return null;
    }
    const s = this.free[i];
    const out = { start: s.start, count };
    if (s.count === count) {
      this.free.splice(i, 1);
    } else {
      this.free[i] = { start: s.start + count, count: s.count - count };
    }
    this.used += count;
    return out;
  }

  release(span: Span): void {
    this.used -= span.count;
    let i = this.free.findIndex((s) => s.start > span.start);
    if (i < 0) {
      i = this.free.length;
    }
    this.free.splice(i, 0, { ...span });
    const next = this.free[i + 1];
    if (next && span.start + span.count === next.start) {
      this.free[i].count += next.count;
      this.free.splice(i + 1, 1);
    }
    const prev = this.free[i - 1];
    if (prev && prev.start + prev.count === this.free[i].start) {
      prev.count += this.free[i].count;
      this.free.splice(i, 1);
    }
  }
}
