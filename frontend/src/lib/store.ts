import { create } from "zustand";

import type { PromptPoint } from "./api";

export type ViewerMode = "auto" | "prompt" | "search" | "matte";
export type MatteEngine = "pymatting" | "vitmatte" | "birefnet";

export interface PlateInfo {
  id: string;
  width: number;
  height: number;
}

export interface MatteSource {
  /** Stable id so React keys + dedupe work. */
  key: string;
  /** Job that produced this mask. "" for synthetic painted sources. */
  jobId: string;
  /** Layer index within that job (auto: index in layers[]; prompt: candidate idx).
   *  Ignored for kind === "painted". */
  layerIndex: number;
  /** "auto", "prompt", or "painted" — controls how MattePanel submits this
   *  source. auto/prompt go through derive_from_job_id; painted carries a
   *  base64 mask and uses painted_mask_png_b64 directly. */
  kind: "auto" | "prompt" | "painted";
  /** Human-readable label, e.g. "auto · layer 3" */
  label: string;
  /** Direct mask file URL for previews + overlay rendering. For painted
   *  sources this is a data:image/png;base64,... URL. */
  maskUrl: string;
  /** Present iff kind === "painted". Base64 PNG body (no data: prefix) of
   *  the synthetic mask, ready to feed into createMatteJob as
   *  painted_mask_png_b64. */
  paintedMaskB64?: string;
  /** Wall-clock when added. */
  addedAt: number;
}

interface CarveState {
  mode: ViewerMode;
  setMode: (m: ViewerMode) => void;

  plate: PlateInfo | null;
  setPlate: (p: PlateInfo | null) => void;

  // Auto mode
  autoJobId: string | null;
  setAutoJobId: (id: string | null) => void;
  activeLayerId: number | null; // which layer is highlighted on canvas
  setActiveLayerId: (id: number | null) => void;

  // Prompt mode
  promptJobId: string | null;
  setPromptJobId: (id: string | null) => void;
  points: PromptPoint[];
  setPoints: (pts: PromptPoint[]) => void;
  selectedCandidate: number;
  setSelectedCandidate: (i: number) => void;

  /** Last successful SAM 2 video-propagate job. Carries hard masks across
   *  every plate in the sequence — sourced from a Prompt "Track" run.
   *  When present, the Matte panel's tracked path can skip the propagate
   *  stage and refine directly. Cleared on plate change. */
  propagateJobId: string | null;
  /** Sequence the propagate ran on — used to guard refine-from-propagate
   *  so we don't accidentally refine the wrong sequence. */
  propagateSequenceId: string | null;
  setPropagate: (jobId: string | null, sequenceId: string | null) => void;

  // Search mode (SAM 3 text-prompted)
  searchJobId: string | null;
  setSearchJobId: (id: string | null) => void;
  searchText: string;
  setSearchText: (s: string) => void;
  selectedSearchInstance: number;
  setSelectedSearchInstance: (i: number) => void;

  // Matte mode
  matteJobId: string | null;
  setMatteJobId: (id: string | null) => void;
  edgeThickness: number;
  setEdgeThickness: (n: number) => void;
  // Hair / soft-edge boosters for trimap-driven engines (Fast/Hero). Each
  // adds modest CPU/GPU cost in exchange for materially more soft-edge
  // detail. Defaulted to TRUE because soft mattes without them produce
  // near-binary alphas on hair-heavy plates.
  adaptiveTrimap: boolean;
  setAdaptiveTrimap: (b: boolean) => void;
  refineAlpha: boolean;
  setRefineAlpha: (b: boolean) => void;
  estimateForeground: boolean;
  setEstimateForeground: (b: boolean) => void;
  // Multi-source queue. The active source feeds Run; others stay in the queue.
  sources: MatteSource[];
  activeSourceKey: string | null;
  appendSource: (s: Omit<MatteSource, "key" | "addedAt">) => void;
  removeSource: (key: string) => void;
  /** Add a "painted" (synthetic) matte source — a base64 PNG mask not
   *  tied to any backend job. Used by Search's Union mode where we
   *  composite N instance masks client-side into one combined alpha. */
  addPaintedMatteSource: (label: string, dataUrl: string, b64: string) => void;
  setActiveSource: (key: string | null) => void;
  /** Legacy compatibility — returns the active source's job/layer. */
  matteSourceJobId: string | null;
  matteSourceLayer: number;
  /** Legacy setter — wraps appendSource then sets active. */
  setMatteSource: (jobId: string | null, layer?: number, kind?: "auto" | "prompt", label?: string, maskUrl?: string) => void;
  matteView: "alpha" | "trimap" | "sam" | "comp";
  setMatteView: (v: "alpha" | "trimap" | "sam" | "comp") => void;
  matteEngine: MatteEngine;
  setMatteEngine: (e: MatteEngine) => void;

  // Mask paint/erase brush — when enabled, an overlay canvas sits on top of
  // the viewer in matte mode and lets the artist refine the source mask
  // before submitting. Painted mask travels with the next matte run as
  // painted_mask_png_b64 and supersedes derive_from_job_id.
  paintMode: boolean;
  setPaintMode: (b: boolean) => void;
  brushSize: number;
  setBrushSize: (n: number) => void;
  brushKind: "paint" | "erase";
  setBrushKind: (k: "paint" | "erase") => void;

  reset: () => void;
}

export const useCarveStore = create<CarveState>((set) => ({
  mode: "auto",
  setMode: (mode) => set({ mode }),

  plate: null,
  setPlate: (plate) => set({ plate }),

  autoJobId: null,
  setAutoJobId: (autoJobId) => set({ autoJobId }),
  activeLayerId: null,
  setActiveLayerId: (activeLayerId) => set({ activeLayerId }),

  promptJobId: null,
  setPromptJobId: (promptJobId) => set({ promptJobId }),
  points: [],
  setPoints: (points) => set({ points }),
  selectedCandidate: 0,
  setSelectedCandidate: (selectedCandidate) => set({ selectedCandidate }),

  propagateJobId: null,
  propagateSequenceId: null,
  setPropagate: (propagateJobId, propagateSequenceId) =>
    set({ propagateJobId, propagateSequenceId }),

  searchJobId: null,
  setSearchJobId: (searchJobId) => set({ searchJobId }),
  searchText: "",
  setSearchText: (searchText) => set({ searchText }),
  selectedSearchInstance: 0,
  setSelectedSearchInstance: (selectedSearchInstance) => set({ selectedSearchInstance }),

  matteJobId: null,
  setMatteJobId: (matteJobId) => set({ matteJobId }),
  edgeThickness: 15,
  setEdgeThickness: (edgeThickness) => set({ edgeThickness }),
  adaptiveTrimap: true,
  setAdaptiveTrimap: (adaptiveTrimap) => set({ adaptiveTrimap }),
  refineAlpha: true,
  setRefineAlpha: (refineAlpha) => set({ refineAlpha }),
  estimateForeground: false,
  setEstimateForeground: (estimateForeground) => set({ estimateForeground }),

  sources: [],
  activeSourceKey: null,
  matteSourceJobId: null,
  matteSourceLayer: 0,
  appendSource: (s) =>
    set((state) => {
      const key = `${s.jobId}:${s.layerIndex}`;
      const existing = state.sources.find((x) => x.key === key);
      if (existing) {
        return {
          activeSourceKey: existing.key,
          matteSourceJobId: existing.jobId,
          matteSourceLayer: existing.layerIndex,
        };
      }
      const next: MatteSource = { ...s, key, addedAt: Date.now() };
      return {
        sources: [...state.sources, next],
        activeSourceKey: key,
        matteSourceJobId: next.jobId,
        matteSourceLayer: next.layerIndex,
      };
    }),
  removeSource: (key) =>
    set((state) => {
      const sources = state.sources.filter((s) => s.key !== key);
      if (state.activeSourceKey !== key) {
        return { sources };
      }
      const newActive = sources[sources.length - 1] ?? null;
      return {
        sources,
        activeSourceKey: newActive?.key ?? null,
        matteSourceJobId: newActive?.jobId ?? null,
        matteSourceLayer: newActive?.layerIndex ?? 0,
      };
    }),
  setActiveSource: (activeSourceKey) =>
    set((state) => {
      const s = state.sources.find((x) => x.key === activeSourceKey);
      return {
        activeSourceKey,
        matteSourceJobId: s?.jobId ?? null,
        matteSourceLayer: s?.layerIndex ?? 0,
      };
    }),
  setMatteSource: (jobId, layer = 0, kind = "auto", label, maskUrl) => {
    if (jobId === null) {
      set({ activeSourceKey: null, matteSourceJobId: null, matteSourceLayer: 0 });
      return;
    }
    const key = `${jobId}:${layer}`;
    set((state) => {
      const existing = state.sources.find((x) => x.key === key);
      if (existing) {
        return {
          activeSourceKey: existing.key,
          matteSourceJobId: existing.jobId,
          matteSourceLayer: existing.layerIndex,
        };
      }
      const next: MatteSource = {
        key,
        jobId,
        layerIndex: layer,
        kind,
        label: label ?? `${kind} · ${kind === "auto" ? "layer " : "cand "}${layer}`,
        maskUrl: maskUrl ?? "",
        addedAt: Date.now(),
      };
      return {
        sources: [...state.sources, next],
        activeSourceKey: key,
        matteSourceJobId: next.jobId,
        matteSourceLayer: next.layerIndex,
      };
    });
  },
  addPaintedMatteSource: (label, dataUrl, b64) => {
    // Synthetic key — painted sources aren't backed by a job, so use the
    // first few bytes of the b64 to dedupe identical composites. Cheap
    // hash; collisions just mean the user re-picks the same union.
    const tag = `painted:${b64.slice(0, 12)}`;
    set((state) => {
      const existing = state.sources.find((x) => x.key === tag);
      if (existing) {
        return {
          activeSourceKey: existing.key,
          matteSourceJobId: null,
          matteSourceLayer: 0,
        };
      }
      const next: MatteSource = {
        key: tag,
        jobId: "",
        layerIndex: 0,
        kind: "painted",
        label,
        maskUrl: dataUrl,
        paintedMaskB64: b64,
        addedAt: Date.now(),
      };
      return {
        sources: [...state.sources, next],
        activeSourceKey: tag,
        matteSourceJobId: null,
        matteSourceLayer: 0,
      };
    });
  },

  matteView: "alpha",
  setMatteView: (matteView) => set({ matteView }),
  matteEngine: "pymatting",
  setMatteEngine: (matteEngine) => set({ matteEngine }),

  paintMode: false,
  setPaintMode: (paintMode) => set({ paintMode }),
  brushSize: 24,
  setBrushSize: (brushSize) => set({ brushSize }),
  brushKind: "paint",
  setBrushKind: (brushKind) => set({ brushKind }),

  reset: () =>
    // NOTE: propagateJobId/propagateSequenceId are sequence-scoped, not
    // plate-scoped. The project page calls reset() on every plate switch
    // to rehydrate per-plate jobs — wiping the propagate here would blank
    // the player's tracked-mask row the moment the user scrubs off the
    // keyframe. Consumers (SequenceTrack, MatteSequenceApply, the player's
    // trackedMaskByPlate map) already guard via propagateSequenceId, so
    // stale propagate becomes inert on its own when the sequence changes.
    set({
      sources: [],
      activeSourceKey: null,
      matteSourceJobId: null,
      matteSourceLayer: 0,
      autoJobId: null,
      activeLayerId: null,
      promptJobId: null,
      points: [],
      selectedCandidate: 0,
      searchJobId: null,
      searchText: "",
      selectedSearchInstance: 0,
      matteJobId: null,
      paintMode: false,
    }),
}));
