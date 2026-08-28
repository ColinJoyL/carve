from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, Field, model_validator


class UploadResponse(BaseModel):
    plate_id: str
    filename: str
    size_bytes: int
    width: int
    height: int
    mime: str
    sequence_id: str | None = None
    frame_number: int | None = None
    # For EXR plates (and any future format browsers can't render natively),
    # this names the sRGB PNG sidecar that GET /plates/{id} returns. None
    # for plates that ARE browser-renderable.
    preview_filename: str | None = None


class AutoJobRequest(BaseModel):
    plate_id: str = Field(..., min_length=1)
    max_masks: int = Field(50, ge=1, le=300)
    # 24 = ~30% faster than the SAM2 default of 32 with minimal quality loss
    # on production plates. Power users can crank it.
    points_per_side: int = Field(24, ge=8, le=96)
    pred_iou_thresh: float = Field(0.7, ge=0.0, le=1.0)
    stability_score_thresh: float = Field(0.85, ge=0.0, le=1.0)
    min_mask_region_area: int = Field(200, ge=0)
    export_all_exr: bool = True


class Point(BaseModel):
    x: float = Field(..., ge=0.0)
    y: float = Field(..., ge=0.0)
    label: Literal[0, 1] = 1  # 1 = positive, 0 = negative


class BatchRequest(BaseModel):
    """Apply the same job to a list of plates. Each plate gets its own child
    job; the batch_id ties them together for progress + zip download."""

    plate_ids: list[str] = Field(..., min_length=1, max_length=2000)
    kind: Literal["auto", "search", "matte_birefnet"] = "auto"
    # Free-form params that get merged into each child job's request body.
    # For "auto": max_masks, etc. For "search": text, max_instances.
    params: dict[str, Any] = Field(default_factory=dict)


# ─── Sequence apply (blueprint replay) ──────────────────────────────────────
# A Blueprint is a chain of ops captured from one frame and replayed on every
# frame of a sequence. The chain runs in order; each subsequent step can
# reference the previous step's output as its source.

class BlueprintStep(BaseModel):
    op: Literal["auto", "prompt", "search", "crowd", "matte"]
    params: dict[str, Any] = Field(default_factory=dict)
    # For matte: which step (by 0-based index) in the chain produced the source mask.
    # If omitted on a matte step, BiRefNet (trimap-free) is assumed.
    source_step: int | None = None
    # For auto/search/prompt: which result element to feed downstream as "the mask".
    #   auto:   layer index (0-based, defaults to 0 = largest layer)
    #   search: instance index (defaults to 0 = highest-scoring)
    #   prompt: candidate index (defaults to "best")
    source_index: int | None = None


class SequenceApplyRequest(BaseModel):
    """Apply a blueprint to a sequence. Optionally clamp to a frame range so
    artists don't burn GPU on frames they don't care about."""

    blueprint: list[BlueprintStep] = Field(..., min_length=1, max_length=8)
    # Inclusive on both ends. Frames outside [frame_start, frame_end] are
    # skipped. Omitting either is treated as -∞ / +∞.
    frame_start: int | None = None
    frame_end: int | None = None
    # Scope the resolution of sequence_id → plate_ids to a single project.
    # Without this, the same sequence stem in another project leaks plates
    # into the apply and produces cross-project chaos.
    project_id: str | None = None


class SequenceApplyInfo(BaseModel):
    id: str
    sequence_id: str
    blueprint: list[BlueprintStep]
    plate_ids: list[str]
    # One row per plate, each containing the chain of child job ids in execution order.
    chain_job_ids: list[list[str]]
    created_at: float


class BatchInfo(BaseModel):
    id: str
    kind: str
    plate_ids: list[str]
    child_job_ids: list[str]
    params: dict[str, Any]
    created_at: float


SearchEngine = Literal["sam3", "owlv2_sam2"]


class SearchJobRequest(BaseModel):
    """Text-prompted segmentation. Two engines:

    - sam3 (default): one-shot text→mask, Meta SAM 3.
    - owlv2_sam2: OWLv2 grounds text → boxes, then HQ-SAM 2 refines each box
      into a mask. Materially better on small / cluttered / occluded subjects
      where SAM 3's localization drifts. Apache-2.0 + SAM License.
    """

    plate_id: str = Field(..., min_length=1)
    text: str = Field(..., min_length=1, max_length=200)
    max_instances: int = Field(30, ge=1, le=100)
    score_threshold: float = Field(0.0, ge=0.0, le=1.0)
    engine: SearchEngine = "sam3"


class CrowdJobRequest(BaseModel):
    plate_id: str = Field(..., min_length=1)
    engine: SearchEngine = "sam3"
    # Text prompt fed to SAM 3 inside each tile. Defaults to "person" because
    # that's the original use case (stadium crowds), but any noun works:
    # "squirrel", "fan", "soldier", "head", etc. Drives dense same-class
    # instance segmentation, not free-form scene description.
    text: str = Field("person", min_length=1, max_length=200)
    max_people: int = Field(1000, ge=1, le=5000)
    tile_size: int = Field(1024, ge=256, le=4096)
    tile_overlap: float = Field(0.2, ge=0.0, le=0.5)
    score_threshold: float = Field(0.05, ge=0.0, le=1.0)
    mask_dedupe_iou: float = Field(0.9, ge=0.5, le=1.0)
    detector_boost: bool = False


PromptEngine = Literal["sam2", "sam_hq"]


class PromptJobRequest(BaseModel):
    plate_id: str = Field(..., min_length=1)
    points: list[Point] = Field(default_factory=list, max_length=32)
    box: tuple[float, float, float, float] | None = None
    multimask: bool = True
    # sam_hq is the SysCV HQ-SAM 2 image predictor — sharper boundaries and
    # fewer bright-background false positives. sam2 is the upstream SAM 2.1
    # path kept for rollback. Falls back to sam2 if HQ weights are missing.
    engine: PromptEngine = "sam_hq"

    @model_validator(mode="after")
    def _need_at_least_one_prompt(self) -> PromptJobRequest:
        if not self.points and self.box is None:
            raise ValueError("prompt job needs at least one point or a box")
        if self.box is not None:
            x1, y1, x2, y2 = self.box
            if x1 >= x2 or y1 >= y2:
                raise ValueError("box must have x1<x2 and y1<y2")
            if x1 < 0 or y1 < 0:
                raise ValueError("box coordinates must be non-negative")
        return self


MatteEngine = Literal["pymatting", "vitmatte", "birefnet"]


class MatteJobRequest(BaseModel):
    plate_id: str = Field(..., min_length=1)
    # Engine selects the algorithm. pymatting (classical, MIT) is the default
    # commercial-safe option; vitmatte uses research weights; birefnet is
    # trimap-free and ignores any source mask.
    engine: MatteEngine = "pymatting"
    # Source mask (required for pymatting + vitmatte, ignored for birefnet)
    trimap_plate_id: str | None = None
    derive_from_job_id: str | None = None
    derive_mask_index: int = Field(0, ge=-1)
    # An inline base64-encoded PNG of a hand-painted mask (white = subject,
    # black = bg). Used by the in-app mask paint/erase brush so the artist
    # can refine the SAM source before mattering. Mutually exclusive with the
    # other source fields. Bypasses the upload roundtrip.
    painted_mask_png_b64: str | None = None
    edge_thickness: int = Field(10, ge=1, le=80)
    # Locally widen the trimap's unknown band on textured boundaries (hair,
    # fur, foliage, motion blur) while keeping it narrow on hard body edges.
    # On by default — without it, soft mattes produce near-binary alphas on
    # hair-heavy plates. Ignored when engine == "birefnet" (trimap-free).
    adaptive_trimap: bool = True
    # Post-process the alpha through a guided filter using the plate as the
    # guide image. Aligns alpha transitions to real image edges and removes
    # stair-step artifacts on hair/fur. Cheap (~50 ms). On by default.
    refine_alpha: bool = True
    # Solve I = α·F + (1−α)·B for unmixed foreground RGB so the matte
    # composites onto a new background without color contamination from the
    # original plate. Adds ~300–500 ms.
    estimate_foreground: bool = False

    @model_validator(mode="after")
    def _validate_sources(self) -> MatteJobRequest:
        if self.engine == "birefnet":
            # birefnet doesn't take a trimap — source fields are ignored
            return self
        sources_set = sum(
            1
            for v in (self.trimap_plate_id, self.derive_from_job_id, self.painted_mask_png_b64)
            if v
        )
        if sources_set == 0:
            raise ValueError(
                f"matte engine {self.engine!r} needs trimap_plate_id, derive_from_job_id, "
                "or painted_mask_png_b64"
            )
        if sources_set > 1:
            raise ValueError(
                "provide exactly one of trimap_plate_id / derive_from_job_id / painted_mask_png_b64"
            )
        return self


class PropagateKeyframe(BaseModel):
    """A single user-painted keyframe inside a propagate request."""

    frame_index: int = Field(..., ge=0, description="Position in plate_ids list")
    # Base64 PNG. White = subject, black = bg. Resized to plate dims server-side.
    mask_png_b64: str = Field(..., min_length=16)


class PropagateJobRequest(BaseModel):
    """Propagate keyframe masks across a sequence using SAM 2's video predictor."""

    plate_ids: list[str] = Field(..., min_length=1, max_length=2000)
    keyframes: list[PropagateKeyframe] = Field(..., min_length=1)


class CleanPlateJobRequest(BaseModel):
    """Remove the masked subject across a sequence and inpaint the background.

    Per-frame masks come from a prior `propagate` or `matte_video` job whose
    output covers the same plate_ids in the same order. We pull those masks
    via the existing `_load_parent_mask` helper, so any improvement to the
    mask loader benefits this job for free.
    """

    plate_ids: list[str] = Field(..., min_length=1, max_length=2000)
    # Parent job that produced per-frame masks. Must be a `propagate` or
    # `matte_video` result. We re-load its mask for each plate index.
    mask_job_id: str = Field(..., min_length=1)
    # Inpainting engine. `propainter` is the fast flow-propagation default;
    # `diffueraser` runs ProPainter as a prior then refines with a
    # video-diffusion pass — visibly cleaner on locked-off shots / no-
    # parallax footage at ~3× the wall-clock. Apache-2.0.
    engine: Literal["propainter", "diffueraser", "void"] = "propainter"
    # Erosion-of-known / dilation-of-hole margin (pixels). Larger = more
    # permissive infill, fewer subject halos. Default tuned for SAM-derived
    # masks where the boundary is already tight.
    mask_dilation: int = Field(4, ge=0, le=64)
    # Local temporal window centered on the target frame.
    neighbor_length: int = Field(10, ge=2, le=40)
    # Stride between global reference frames sampled across the sub-video.
    ref_stride: int = Field(10, ge=2, le=40)
    # Cap on sub-video length for chunked flow / propagation. Smaller =
    # less peak VRAM, slightly worse long-range temporal consistency.
    subvideo_length: int = Field(80, ge=20, le=240)
    # RAFT optical-flow refinement iterations.
    raft_iter: int = Field(20, ge=4, le=32)
    # If >0, resize the longer side of each frame to this before processing.
    # -1 = native resolution (best quality, highest VRAM + slowest).
    max_size: int = Field(-1, ge=-1, le=4096)
    # Half-precision inference. ~2x faster on H100, no visible quality loss.
    fp16: bool = True
    # FPS for the preview MP4 the handler writes alongside the per-frame
    # PNGs. Cosmetic only — the source-of-truth output is the frame PNGs.
    preview_fps: int = Field(24, ge=1, le=60)


class JobInfo(BaseModel):
    id: str
    kind: str
    status: str
    params: dict[str, Any]
    result: dict[str, Any] | None
    error: str | None
    created_at: float
    started_at: float | None
    finished_at: float | None
    progress: float = 0.0
    progress_stage: str | None = None
    queue_position: int | None = None
    queue_depth: int | None = None
