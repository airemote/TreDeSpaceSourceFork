// -----------------------------------------------------------------------------
// Cull pages: the per-meshlet and per-item data the cull passes read and write
// lives in a few large page buffers instead of one buffer set per model, so a
// whole page is culled by ONE dispatch per pass (DESIGN.md "Cull pages"). A
// model owns one region in each of a page's buffers — a region is a plain
// GPUBufferBinding, so a per-model bind site takes it as is — plus its entry
// in the model table, and the page's chunk table maps each 64-meshlet unit to
// its owner.
// -----------------------------------------------------------------------------

import {
  CG_COLOR_BYTES,
  CULL_RECORD_BYTES,
  INFO_RECORD_BYTES,
  ITEM_STATE_BYTES,
  SORT_CANDIDATE_BYTES,
  VIS_BYTES,
} from './drawLayout';
import { sizeFor } from './modelLayout';
import { SORT_STATE_WORDS } from './shaders/cull';
import { type Span, SpanAllocator } from './spanAllocator';

// -----------------------------------------------------------------------------
// Types
// -----------------------------------------------------------------------------

/** A model's slice of one page buffer — bindable as is. */
export type GpuRegion = Readonly<{ buffer: GPUBuffer; offset: number; size: number }>;

/** Sizes a model asks a page for. */
export type PageNeed = Readonly<{ meshlets: number; items: number; colors: number }>;

/** What a model holds in its page: the unit spans to free and its exact sizes. */
export interface PageAlloc {
  readonly page: CullPage;
  readonly need: PageNeed;
  readonly meshlets: Span;
  readonly items: Span;
  readonly colors: Span;
  readonly sort: Span;
}

/** A model's regions, one per page buffer, sized to its exact counts — the
 *  per-model shaders bound-check against the binding length. The size floor
 *  (modelLayout sizeFor) always fits: a unit holds at least 256 B of every
 *  record type. */
export interface ModelRegions {
  meshletCull: GpuRegion;
  meshletInfo: GpuRegion;
  vis: GpuRegion;
  record1: GpuRegion;
  record2: GpuRegion;
  cand: GpuRegion;
  sortState: GpuRegion;
  itemState: GpuRegion;
  cgColor: GpuRegion;
}

/** The model-table fields of one model slot (shaders/cull.ts ModelEntry). */
export type ModelEntryInit = Readonly<{ countWord1: number; countWord2: number }>;

/** What a page is sized for, in elements (sorts = model sort states). */
type PageCapacity = Readonly<{ meshlets: number; items: number; colors: number; sorts: number }>;

// -----------------------------------------------------------------------------
// Constants
// -----------------------------------------------------------------------------

/** Meshlets per allocation unit: one cull workgroup. Every per-meshlet record
 *  size times 64 is a multiple of 256, so region offsets meet
 *  minStorageBufferOffsetAlignment with no padding. */
export const MESHLET_UNIT = 64;
/** Chunk-table word of a unit no model owns. */
export const NO_MODEL = 0xffffffff;
/** Bytes of one model-table entry: 8 words + the live mat4 (ModelEntry). */
export const MODEL_ENTRY_BYTES = 96;
/** Items per unit (12 B states: 768 B, a multiple of 256). */
const ITEM_UNIT = 64;
/** Colour-group colours per unit (16 B each: 256 B). */
const COLOR_UNIT = 16;
/** Bytes of one model's sort state, rounded up to the offset alignment. */
const SORT_STATE_STRIDE = Math.ceil((SORT_STATE_WORDS * 4) / 256) * 256;
/** The first page is small so a small scene stays small in VRAM; each new
 *  page doubles the capacity so far, up to the cap. */
const FIRST_PAGE_MESHLETS = 1 << 16;
const MAX_PAGE_MESHLETS = 1 << 20;
/** Sort states per page: one per model, budgeted at one model per this many
 *  meshlets of capacity (a page of tiny models fills up and opens the next). */
const MESHLETS_PER_SORT_STATE = 256;
const MIN_SORT_STATES = 256;
const IDENTITY = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

const PAGE_USAGE = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;

// -----------------------------------------------------------------------------
// Page
// -----------------------------------------------------------------------------

/** One page: a buffer per cull-side record type, sized for its capacity, and
 *  the chunk table the paged cull resolves each thread's model from. A
 *  shared page holds many models and is culled paged; a private page is one
 *  model's own buffers, sized to it and culled by its own dispatch. */
export class CullPage {
  readonly shared: boolean;
  readonly meshletUnits: SpanAllocator;
  readonly itemUnits: SpanAllocator;
  readonly colorUnits: SpanAllocator;
  readonly sortSlots: SpanAllocator;
  readonly meshletCull: GPUBuffer;
  readonly meshletInfo: GPUBuffer;
  readonly vis: GPUBuffer;
  readonly cand: GPUBuffer;
  readonly sortState: GPUBuffer;
  readonly itemState: GPUBuffer;
  readonly cgColor: GPUBuffer;
  /** One word per meshlet unit: the owning model slot, or NO_MODEL. */
  readonly chunks: GPUBuffer;
  readonly meshletCapacity: number;
  record1: GPUBuffer;
  record2: GPUBuffer;
  /** Bumped whenever a buffer is replaced — bind groups over the page key on it. */
  version = 0;
  /** Set once destroy() ran — pending zeroing skips it. */
  destroyed = false;
  private readonly dev: GPUDevice;
  private entryBytes: number;

  constructor(dev: GPUDevice, shared: boolean, cap: PageCapacity, entryBytes: number) {
    this.dev = dev;
    this.shared = shared;
    this.meshletCapacity = cap.meshlets;
    this.meshletUnits = new SpanAllocator(cap.meshlets / MESHLET_UNIT);
    this.itemUnits = new SpanAllocator(cap.items / ITEM_UNIT);
    this.colorUnits = new SpanAllocator(cap.colors / COLOR_UNIT);
    this.sortSlots = new SpanAllocator(cap.sorts);
    const mk = (label: string, size: number): GPUBuffer => dev.createBuffer({ label, size, usage: PAGE_USAGE });
    this.meshletCull = mk('pageMeshletCull', cap.meshlets * CULL_RECORD_BYTES);
    this.meshletInfo = mk('pageMeshletInfo', cap.meshlets * INFO_RECORD_BYTES);
    this.vis = mk('pageVis', cap.meshlets * VIS_BYTES);
    this.cand = mk('pageCand', cap.meshlets * SORT_CANDIDATE_BYTES);
    this.sortState = mk('pageSortState', cap.sorts * SORT_STATE_STRIDE);
    this.itemState = mk('pageItemState', cap.items * ITEM_STATE_BYTES);
    this.cgColor = mk('pageCgColor', cap.colors * CG_COLOR_BYTES);
    this.chunks = mk('pageChunks', (cap.meshlets / MESHLET_UNIT) * 4);
    dev.queue.writeBuffer(this.chunks, 0, new Uint32Array(cap.meshlets / MESHLET_UNIT).fill(NO_MODEL));
    this.entryBytes = entryBytes;
    this.record1 = this.createRecords('pageRecord1');
    this.record2 = this.createRecords('pageRecord2');
  }

  get isEmpty(): boolean {
    return this.meshletUnits.isEmpty;
  }

  /** Workgroups one paged cull dispatch over this page needs. */
  get unitCount(): number {
    return this.meshletCapacity / MESHLET_UNIT;
  }

  /** Re-lay the draw lists for a new entry size (draw-path switch). The new
   *  buffers start zeroed; every model's record regions must be re-read. */
  setEntryBytes(entryBytes: number): void {
    if (entryBytes === this.entryBytes) {
      return;
    }
    this.entryBytes = entryBytes;
    this.record1.destroy();
    this.record2.destroy();
    this.record1 = this.createRecords('pageRecord1');
    this.record2 = this.createRecords('pageRecord2');
    this.version++;
  }

  /** Reserve room for a model, or null when this page cannot hold it. */
  tryAlloc(need: PageNeed): PageAlloc | null {
    const meshlets = this.meshletUnits.alloc(unitsFor(need.meshlets, MESHLET_UNIT));
    if (!meshlets) {
      return null;
    }
    const items = this.itemUnits.alloc(unitsFor(need.items, ITEM_UNIT));
    const colors = items && this.colorUnits.alloc(unitsFor(need.colors, COLOR_UNIT));
    const sort = colors && this.sortSlots.alloc(1);
    if (!items || !colors || !sort) {
      this.meshletUnits.release(meshlets);
      if (items) {
        this.itemUnits.release(items);
      }
      if (colors) {
        this.colorUnits.release(colors);
      }
      return null;
    }
    return { page: this, need, meshlets, items, colors, sort };
  }

  /** Give back a model's room; its units stop resolving to it at once. */
  release(a: PageAlloc): void {
    this.setOwner(a, NO_MODEL);
    this.meshletUnits.release(a.meshlets);
    this.itemUnits.release(a.items);
    this.colorUnits.release(a.colors);
    this.sortSlots.release(a.sort);
  }

  /** Point the allocation's meshlet units at a model slot (or NO_MODEL). */
  setOwner(a: PageAlloc, slot: number): void {
    this.dev.queue.writeBuffer(this.chunks, a.meshlets.start * 4, new Uint32Array(a.meshlets.count).fill(slot));
  }

  /** The regions of an allocation, sized to its exact counts (fresh objects:
   *  the record buffers may have been replaced since the last call). */
  regionsOf(a: PageAlloc): ModelRegions {
    const m0 = a.meshlets.start * MESHLET_UNIT;
    const per = (buffer: GPUBuffer, bytes: number): GpuRegion => ({
      buffer,
      offset: m0 * bytes,
      size: sizeFor(a.need.meshlets * bytes),
    });
    return {
      meshletCull: per(this.meshletCull, CULL_RECORD_BYTES),
      meshletInfo: per(this.meshletInfo, INFO_RECORD_BYTES),
      vis: per(this.vis, VIS_BYTES),
      record1: per(this.record1, this.entryBytes),
      record2: per(this.record2, this.entryBytes),
      cand: per(this.cand, SORT_CANDIDATE_BYTES),
      sortState: { buffer: this.sortState, offset: a.sort.start * SORT_STATE_STRIDE, size: SORT_STATE_WORDS * 4 },
      itemState: {
        buffer: this.itemState,
        offset: a.items.start * ITEM_UNIT * ITEM_STATE_BYTES,
        size: sizeFor(a.need.items * ITEM_STATE_BYTES),
      },
      cgColor: {
        buffer: this.cgColor,
        offset: a.colors.start * COLOR_UNIT * CG_COLOR_BYTES,
        size: sizeFor(a.need.colors * CG_COLOR_BYTES),
      },
    };
  }

  /** Zero what a previous owner of these spans left behind over the WHOLE
   *  units (the paged cull reads past a model's exact size up to its unit
   *  end): visibility, both draw lists and the sort state. */
  zero(a: PageAlloc, enc: GPUCommandEncoder): void {
    const m0 = a.meshlets.start * MESHLET_UNIT;
    const mn = a.meshlets.count * MESHLET_UNIT;
    enc.clearBuffer(this.vis, m0 * VIS_BYTES, mn * VIS_BYTES);
    enc.clearBuffer(this.record1, m0 * this.entryBytes, mn * this.entryBytes);
    enc.clearBuffer(this.record2, m0 * this.entryBytes, mn * this.entryBytes);
    enc.clearBuffer(this.sortState, a.sort.start * SORT_STATE_STRIDE, SORT_STATE_STRIDE);
  }

  destroy(): void {
    this.destroyed = true;
    for (const b of [
      this.meshletCull,
      this.meshletInfo,
      this.vis,
      this.cand,
      this.sortState,
      this.itemState,
      this.cgColor,
      this.chunks,
      this.record1,
      this.record2,
    ]) {
      b.destroy();
    }
  }

  private createRecords(label: string): GPUBuffer {
    // INDIRECT: the MDI path reads its draw records straight from the list
    return this.dev.createBuffer({
      label,
      size: this.meshletCapacity * this.entryBytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST,
    });
  }
}

// -----------------------------------------------------------------------------
// Page set
// -----------------------------------------------------------------------------

/** The renderer's pages and the model table. A shared model goes to the
 *  first shared page with room; a new shared page doubles the shared capacity
 *  so far (FIRST_PAGE_MESHLETS … MAX_PAGE_MESHLETS) or fits one oversized
 *  model exactly. A private model gets a page of its own, sized to it. An
 *  emptied private page is released at once; ONE emptied shared page is kept
 *  for the next model, so a lone model leaving and coming back (variant swap,
 *  recovery tombstones) does not create and destroy a page each time. */
export class CullPages {
  /** One ModelEntry per renderer model slot (shaders/cull.ts). */
  readonly modelTable: GPUBuffer;
  private readonly dev: GPUDevice;
  private list: CullPage[] = [];
  private entryBytes: number;
  /** Allocations whose reused space is not zeroed yet (flushZero). */
  private pendingZero: PageAlloc[] = [];

  constructor(dev: GPUDevice, entryBytes: number, maxModels: number) {
    this.dev = dev;
    this.entryBytes = entryBytes;
    this.modelTable = dev.createBuffer({
      label: 'cullModelTable',
      size: maxModels * MODEL_ENTRY_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
  }

  /** The shared pages — the ones the paged cull dispatches. */
  get sharedPages(): readonly CullPage[] {
    return this.list.filter((p) => p.shared);
  }

  /** Reserve a model slot's room — in a shared page (opening one when none
   *  has room) or a private page of its own — map its units to the slot and
   *  write its model entry. Its mutable state is zeroed by the next
   *  flushZero, which the renderer encodes before anything reads it. */
  alloc(need: PageNeed, slot: number, init: ModelEntryInit, shared: boolean): PageAlloc {
    const a = shared ? this.sharedPages.reduce<PageAlloc | null>((hit, p) => hit ?? p.tryAlloc(need), null) : null;
    const alloc = a ?? (shared ? this.openSharedPage(need) : this.openPrivatePage(need)).tryAlloc(need);
    if (!alloc) {
      throw new Error('cull page sized for a model cannot hold it');
    }
    this.pendingZero.push(alloc);
    this.writeEntry(alloc, slot, init);
    alloc.page.setOwner(alloc, slot);
    return alloc;
  }

  /** Free a slot's room; its model entry is left for the next owner. */
  release(a: PageAlloc): void {
    const page = a.page;
    page.release(a);
    if (!page.isEmpty) {
      return;
    }
    const keep = page.shared && !this.list.some((p) => p !== page && p.shared && p.isEmpty);
    if (!keep) {
      page.destroy();
      this.list = this.list.filter((p) => p !== page);
    }
  }

  /** Zero what previous owners left in newly allocated space — visibility,
   *  both draw lists, the sort state — into the caller's encoder, ahead of
   *  any pass that reads them. One clear set per allocation, no own submit. */
  flushZero(enc: GPUCommandEncoder): void {
    for (const a of this.pendingZero) {
      if (!a.page.destroyed) {
        a.page.zero(a, enc);
      }
    }
    this.pendingZero = [];
  }

  /** The live gizmo-drag preview of a slot (mirrors its ModelUni). */
  setLive(slot: number, matrix: Float32Array | null): void {
    const off = slot * MODEL_ENTRY_BYTES;
    this.dev.queue.writeBuffer(this.modelTable, off + 28, new Uint32Array([matrix ? 1 : 0]));
    if (matrix) {
      this.dev.queue.writeBuffer(this.modelTable, off + 32, matrix, 0, 16);
    }
  }

  /** Switch every page's draw lists to a new entry size (draw-path change). */
  setEntryBytes(entryBytes: number): void {
    this.entryBytes = entryBytes;
    for (const p of this.list) {
      p.setEntryBytes(entryBytes);
    }
  }

  destroy(): void {
    for (const p of this.list) {
      p.destroy();
    }
    this.list = [];
    this.modelTable.destroy();
  }

  private openSharedPage(need: PageNeed): CullPage {
    const sofar = this.sharedPages.reduce((n, p) => n + p.meshletCapacity, 0);
    const grown = Math.min(MAX_PAGE_MESHLETS, Math.max(FIRST_PAGE_MESHLETS, sofar));
    const meshlets = Math.max(grown, unitsFor(need.meshlets, MESHLET_UNIT) * MESHLET_UNIT);
    const items = Math.max(meshlets, unitsFor(need.items, ITEM_UNIT) * ITEM_UNIT);
    const colors = Math.max(meshlets / 4, unitsFor(need.colors, COLOR_UNIT) * COLOR_UNIT);
    const sorts = Math.max(MIN_SORT_STATES, meshlets / MESHLETS_PER_SORT_STATE);
    const page = new CullPage(this.dev, true, { meshlets, items, colors, sorts }, this.entryBytes);
    this.list.push(page);
    return page;
  }

  /** A page holding exactly one model: its own buffers, rounded to units. */
  private openPrivatePage(need: PageNeed): CullPage {
    const cap = {
      meshlets: unitsFor(need.meshlets, MESHLET_UNIT) * MESHLET_UNIT,
      items: unitsFor(need.items, ITEM_UNIT) * ITEM_UNIT,
      colors: unitsFor(need.colors, COLOR_UNIT) * COLOR_UNIT,
      sorts: 1,
    };
    const page = new CullPage(this.dev, false, cap, this.entryBytes);
    this.list.push(page);
    return page;
  }

  /** ModelEntry: [meshlet_base, meshlet_count, item_base, color_base,
   *  count_word1, count_word2, sort_base, live] + the live mat4. */
  private writeEntry(a: PageAlloc, slot: number, init: ModelEntryInit): void {
    const e = new ArrayBuffer(MODEL_ENTRY_BYTES);
    new Uint32Array(e, 0, 8).set([
      a.meshlets.start * MESHLET_UNIT,
      a.need.meshlets,
      a.items.start * ITEM_UNIT,
      a.colors.start * COLOR_UNIT,
      init.countWord1,
      init.countWord2,
      (a.sort.start * SORT_STATE_STRIDE) / 4,
      0,
    ]);
    new Float32Array(e, 32, 16).set(IDENTITY);
    this.dev.queue.writeBuffer(this.modelTable, slot * MODEL_ENTRY_BYTES, e);
  }
}

// -----------------------------------------------------------------------------
// Helpers
// -----------------------------------------------------------------------------

/** Units covering `n` elements — at least one, so an empty model (a fully
 *  cut coarse variant) still has bindable, non-zero regions. */
function unitsFor(n: number, unit: number): number {
  return Math.max(1, Math.ceil(n / unit));
}
