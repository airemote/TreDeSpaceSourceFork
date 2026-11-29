// The cull pages' span allocator (src/lib/render/spanAllocator.ts): first fit,
// neighbours merge on release, and a page frees back to one span.
import { describe, expect, it } from 'vitest';
import { SpanAllocator } from '../src/lib/render/spanAllocator';

describe('SpanAllocator', () => {
  it('hands out consecutive spans first-fit and refuses what does not fit', () => {
    const a = new SpanAllocator(10);
    expect(a.alloc(4)).toEqual({ start: 0, count: 4 });
    expect(a.alloc(4)).toEqual({ start: 4, count: 4 });
    expect(a.alloc(3)).toBeNull();
    expect(a.alloc(2)).toEqual({ start: 8, count: 2 });
    expect(a.alloc(1)).toBeNull();
  });

  it('reuses a freed hole and merges neighbours back into one span', () => {
    const a = new SpanAllocator(12);
    const x = a.alloc(4);
    const y = a.alloc(4);
    const z = a.alloc(4);
    if (!x || !y || !z) {
      throw new Error('setup');
    }
    a.release(y);
    expect(a.alloc(5)).toBeNull();
    expect(a.alloc(3)).toEqual({ start: 4, count: 3 });
    a.release({ start: 4, count: 3 });
    a.release(x);
    a.release(z);
    expect(a.isEmpty).toBe(true);
    expect(a.alloc(12)).toEqual({ start: 0, count: 12 });
  });

  it('merges in any release order', () => {
    const a = new SpanAllocator(9);
    const spans = [a.alloc(3), a.alloc(3), a.alloc(3)];
    for (const i of [2, 0, 1]) {
      const s = spans[i];
      if (!s) {
        throw new Error('setup');
      }
      a.release(s);
    }
    expect(a.alloc(9)).toEqual({ start: 0, count: 9 });
  });

  it('has nothing to give at zero capacity', () => {
    const a = new SpanAllocator(0);
    expect(a.alloc(1)).toBeNull();
    expect(a.isEmpty).toBe(true);
  });
});
