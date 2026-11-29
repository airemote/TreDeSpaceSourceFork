// -----------------------------------------------------------------------------
// Paged cull: both cull passes as ONE dispatch per cull page instead of one
// per model (DESIGN.md "Cull pages"). Each dispatch is a separate WebGPU
// synchronization scope, so hundreds of small per-model dispatches run one
// after another; a page dispatch fills the GPU at once. Same shader logic as
// the per-model cull (shaders/cull.ts, paged=true), which stays the fallback
// for adapters below the storage-buffer limit this one needs.
// -----------------------------------------------------------------------------

import type { CullPage, CullPages } from './cullPages';
import { cullWgsl } from './shaders/cull';

// -----------------------------------------------------------------------------
// Types
// -----------------------------------------------------------------------------

type Emit = 'mdi' | 'vp';
type PassKey = `${Emit}${1 | 2}`;

/** Renderer-owned buffers every page bind group shares. */
export type PagedCullShared = Readonly<{
  params: GPUBuffer;
  clip: GPUBuffer;
  counts: GPUBuffer;
  transforms: GPUBuffer;
}>;

// -----------------------------------------------------------------------------
// Constants
// -----------------------------------------------------------------------------

/** Storage buffers the paged pass-2 shader binds (12 per page + the frame's
 *  new-meshlet budget). */
const PAGED_CULL_STORAGE_BUFFERS = 13;

// -----------------------------------------------------------------------------
// Paged cull
// -----------------------------------------------------------------------------

export class PagedCull {
  /** Whether the device can bind everything the paged shader reads. */
  static supported(dev: GPUDevice): boolean {
    return dev.limits.maxStorageBuffersPerShaderStage >= PAGED_CULL_STORAGE_BUFFERS;
  }

  private readonly dev: GPUDevice;
  private readonly pages: CullPages;
  private readonly shared: PagedCullShared;
  private readonly pipelines: Record<PassKey, GPUComputePipeline>;
  private readonly params: Partial<Record<PassKey, GPUBindGroup>> = {};
  /** Per page: the page version the groups were built for, and the groups. */
  private readonly binds = new WeakMap<CullPage, { version: number; groups: Partial<Record<PassKey, GPUBindGroup>> }>();

  constructor(dev: GPUDevice, pages: CullPages, shared: PagedCullShared) {
    this.dev = dev;
    this.pages = pages;
    this.shared = shared;
    const compute = (key: PassKey): GPUComputePipeline =>
      dev.createComputePipeline({
        label: `pagedCull-${key}`,
        layout: 'auto',
        compute: {
          module: dev.createShaderModule({
            label: `pagedCull-${key}`,
            code: cullWgsl(key.endsWith('2'), key.startsWith('vp'), true),
          }),
          entryPoint: 'main',
        },
      });
    this.pipelines = { mdi1: compute('mdi1'), mdi2: compute('mdi2'), vp1: compute('vp1'), vp2: compute('vp2') };
    for (const key of ['mdi1', 'vp1'] as const) {
      this.params[key] = dev.createBindGroup({
        label: `pagedCullParams-${key}`,
        layout: this.pipelines[key].getBindGroupLayout(1),
        entries: [
          { binding: 0, resource: { buffer: shared.params } },
          { binding: 3, resource: { buffer: shared.clip } },
        ],
      });
    }
  }

  /** Pass 2's parameter groups over the current HZB (rebuilt on resize). */
  setHzb(hzbView: GPUTextureView, newBudget: GPUBuffer): void {
    for (const key of ['mdi2', 'vp2'] as const) {
      this.params[key] = this.dev.createBindGroup({
        label: `pagedCullParams-${key}`,
        layout: this.pipelines[key].getBindGroupLayout(1),
        entries: [
          { binding: 0, resource: { buffer: this.shared.params } },
          { binding: 1, resource: hzbView },
          { binding: 2, resource: { buffer: newBudget } },
          { binding: 3, resource: { buffer: this.shared.clip } },
        ],
      });
    }
  }

  /** Encode one cull pass over every shared page. False when there is
   *  nothing to do (no shared page) or pass 2's groups are not ready yet (no
   *  HZB) — the caller's per-model loop then covers those models. */
  encode(pass: GPUComputePassEncoder, pass2: boolean, vp: boolean): boolean {
    const key: PassKey = `${vp ? 'vp' : 'mdi'}${pass2 ? 2 : 1}`;
    const params = this.params[key];
    if (!params || this.pages.sharedPages.length === 0) {
      return false;
    }
    pass.setPipeline(this.pipelines[key]);
    pass.setBindGroup(1, params);
    const maxDim = this.dev.limits.maxComputeWorkgroupsPerDimension;
    for (const page of this.pages.sharedPages) {
      pass.setBindGroup(0, this.bindOf(page, key));
      const units = page.unitCount;
      const gx = Math.min(units, maxDim);
      pass.dispatchWorkgroups(gx, Math.ceil(units / gx));
    }
    return true;
  }

  private bindOf(page: CullPage, key: PassKey): GPUBindGroup {
    let cached = this.binds.get(page);
    if (!cached || cached.version !== page.version) {
      cached = { version: page.version, groups: {} };
      this.binds.set(page, cached);
    }
    const hit = cached.groups[key];
    if (hit) {
      return hit;
    }
    const pass2 = key.endsWith('2');
    const group = this.dev.createBindGroup({
      label: `pagedCullPage-${key}`,
      layout: this.pipelines[key].getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: page.meshletCull } },
        { binding: 1, resource: { buffer: pass2 ? page.record2 : page.record1 } },
        { binding: 2, resource: { buffer: this.shared.counts } },
        { binding: 3, resource: { buffer: page.vis } },
        { binding: 4, resource: { buffer: page.meshletInfo } },
        { binding: 5, resource: { buffer: page.itemState } },
        { binding: 6, resource: { buffer: this.shared.transforms } },
        { binding: 7, resource: { buffer: this.pages.modelTable } },
        { binding: 8, resource: { buffer: page.cgColor } },
        { binding: 9, resource: { buffer: page.cand } },
        { binding: 10, resource: { buffer: page.sortState } },
        { binding: 11, resource: { buffer: page.chunks } },
      ],
    });
    cached.groups[key] = group;
    return group;
  }
}
