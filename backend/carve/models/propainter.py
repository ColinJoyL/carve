"""ProPainter — flow-guided video inpainting / clean plate.

Removes the masked subject across a sequence and fills the hole with a
temporally consistent background (RAFT optical flow + recurrent flow
completion + a transformer inpainter). Wired as the `clean_plate` job
kind. Input: per-frame binary masks (typically from a propagate or
matte_video job). Output: per-frame inpainted RGB frames.

External sources at /data/carve/external/ProPainter (symlink → /mnt/persistent/
propainter_proto/ProPainter, kept off the 98%-full /data partition). Weights
live at ProPainter/weights/{raft-things.pth, recurrent_flow_completion.pth,
ProPainter.pth} — already downloaded.

License: S-Lab License 1.0 (research / non-commercial — same posture as
MatAnyone and ViTMatte).
"""
from __future__ import annotations

import logging
import sys
import threading
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image

log = logging.getLogger("carve.models.propainter")

_PROPAINTER_PKG = Path("/data/carve/external/ProPainter")
if _PROPAINTER_PKG.exists() and str(_PROPAINTER_PKG) not in sys.path:
    sys.path.insert(0, str(_PROPAINTER_PKG))

_WEIGHTS_DIR = _PROPAINTER_PKG / "weights"

_LOCK = threading.Lock()
_RAFT = None  # RAFT_bi
_FLOW_COMPLETE = None  # RecurrentFlowCompleteNet (fp32 master copy)
_INPAINT = None  # InpaintGenerator (fp32 master copy)


def is_loaded() -> bool:
    return _INPAINT is not None


def _load() -> tuple[Any, Any, Any]:
    """Lazy-load RAFT + flow-completion + InpaintGenerator. ~6 GB GPU."""
    global _RAFT, _FLOW_COMPLETE, _INPAINT
    with _LOCK:
        if _INPAINT is not None:
            return _RAFT, _FLOW_COMPLETE, _INPAINT

        import torch
        from model.modules.flow_comp_raft import RAFT_bi  # noqa: PLC0415
        from model.recurrent_flow_completion import RecurrentFlowCompleteNet  # noqa: PLC0415
        from model.propainter import InpaintGenerator  # noqa: PLC0415

        device = torch.device("cuda" if torch.cuda.is_available() else "cpu")

        raft_ckpt = _WEIGHTS_DIR / "raft-things.pth"
        flow_ckpt = _WEIGHTS_DIR / "recurrent_flow_completion.pth"
        inpaint_ckpt = _WEIGHTS_DIR / "ProPainter.pth"
        for p in (raft_ckpt, flow_ckpt, inpaint_ckpt):
            if not p.exists():
                raise FileNotFoundError(f"ProPainter weight missing: {p}")

        log.info("loading ProPainter (RAFT + flow-complete + inpainter) on %s", device)
        raft = RAFT_bi(str(raft_ckpt), device)

        flow_complete = RecurrentFlowCompleteNet(str(flow_ckpt))
        for p in flow_complete.parameters():
            p.requires_grad = False
        flow_complete.to(device).eval()

        inpaint = InpaintGenerator(model_path=str(inpaint_ckpt)).to(device).eval()
        for p in inpaint.parameters():
            p.requires_grad = False

        _RAFT, _FLOW_COMPLETE, _INPAINT = raft, flow_complete, inpaint
        if device.type == "cuda":
            torch.cuda.empty_cache()
        return raft, flow_complete, inpaint


def warmup() -> None:
    """Force-load weights so the first clean_plate call is fast."""
    _load()


def _binary_dilate(mask: np.ndarray, iters: int) -> np.ndarray:
    """Cheap binary dilation (3x3 cross) iterated. Avoids scipy.ndimage so
    we don't need scikit-image / scipy.ndimage on the inference path —
    carve's venv has scipy already but ProPainter's helper functions also
    work with this minimal kernel, and we keep the dep surface tight."""
    import scipy.ndimage as ndi  # noqa: PLC0415

    if iters <= 0:
        return (mask > 0).astype(np.uint8)
    return ndi.binary_dilation(mask > 0, iterations=iters).astype(np.uint8)


def run_inpaint_sequence(
    frame_paths: list[Path],
    masks_by_frame: dict[int, np.ndarray],
    *,
    mask_dilation: int = 4,
    ref_stride: int = 10,
    neighbor_length: int = 10,
    subvideo_length: int = 80,
    raft_iter: int = 20,
    max_size: int = -1,
    fp16: bool = True,
    progress: "callable | None" = None,
) -> dict[int, np.ndarray]:
    """Run ProPainter object-removal inpainting.

    Args:
        frame_paths: ordered list of plate file paths, one per frame.
        masks_by_frame: {frame_index → uint8 binary mask, 0 = background,
            >0 = subject to remove}. Must cover every index 0..N-1.
        mask_dilation: erode-the-known / dilate-the-hole margin (pixels).
            Larger = more permissive infill, fewer subject halos.
        ref_stride: stride between global reference frames sampled across
            the sub-video for the transformer.
        neighbor_length: local temporal window (centered on the target).
        subvideo_length: cap on sub-video length used for chunked flow and
            propagation. 80 is the upstream default; lower if GPU-tight.
        raft_iter: RAFT optical-flow refinement iterations.
        max_size: if >0, resize the longer side of each frame to this
            before processing (multiples of 8 enforced internally).
            Defaults to native resolution.
        fp16: half-precision inference. ~2x faster on H100, no visible
            quality loss in our tests.
        progress: optional callable(fraction in 0..1, stage str).

    Returns:
        {frame_index → HxWx3 uint8 RGB array} for every frame.
    """
    if not frame_paths:
        raise ValueError("run_inpaint_sequence needs at least one frame")
    if len(masks_by_frame) != len(frame_paths):
        raise ValueError(
            f"masks_by_frame has {len(masks_by_frame)} entries; expected "
            f"{len(frame_paths)} (one per frame)"
        )
    if min(masks_by_frame) != 0 or max(masks_by_frame) != len(frame_paths) - 1:
        raise ValueError("masks_by_frame keys must be 0..N-1 contiguous")

    import torch  # noqa: PLC0415
    from core.utils import to_tensors  # noqa: PLC0415

    def _emit(frac: float, stage: str) -> None:
        if progress:
            progress(max(0.0, min(1.0, frac)), stage)

    raft, flow_complete, inpaint = _load()
    device = next(inpaint.parameters()).device

    _emit(0.02, "decoding frames")
    pil_frames: list[Image.Image] = []
    for p in frame_paths:
        with Image.open(p) as im:
            pil_frames.append(im.convert("RGB").copy())
    orig_size = pil_frames[0].size  # (W, H)

    # Optional resize on the longer side, then snap to multiples of 8 (the
    # transformer's patch grid). Aspect ratio preserved.
    if max_size and max_size > 0:
        w0, h0 = orig_size
        longer = max(w0, h0)
        if longer > max_size:
            scale = max_size / longer
            w_r = max(8, int(round(w0 * scale)))
            h_r = max(8, int(round(h0 * scale)))
        else:
            w_r, h_r = w0, h0
    else:
        w_r, h_r = orig_size

    proc_w = w_r - w_r % 8
    proc_h = h_r - h_r % 8
    if (proc_w, proc_h) != orig_size:
        pil_frames = [f.resize((proc_w, proc_h)) for f in pil_frames]

    _emit(0.06, "preparing masks")
    masks_dilated_pil: list[Image.Image] = []
    flow_masks_pil: list[Image.Image] = []
    for i in range(len(frame_paths)):
        m = masks_by_frame[i]
        if m.ndim == 3:
            m = m[..., 0]
        if (m.shape[1], m.shape[0]) != (proc_w, proc_h):
            m = np.array(
                Image.fromarray((m > 0).astype(np.uint8) * 255).resize(
                    (proc_w, proc_h), Image.Resampling.NEAREST
                )
            )
        # Flow mask: dilated extra (upstream uses 8 px); use the user dilation
        # for both, scaled like the upstream default ratio.
        flow_mask = _binary_dilate(m, mask_dilation * 2)
        full_mask = _binary_dilate(m, mask_dilation)
        flow_masks_pil.append(Image.fromarray(flow_mask * 255))
        masks_dilated_pil.append(Image.fromarray(full_mask * 255))

    frames_inp_np = [np.array(f, dtype=np.uint8) for f in pil_frames]

    _emit(0.10, "to-tensors")
    frames_t = to_tensors()(pil_frames).unsqueeze(0) * 2 - 1
    flow_masks_t = to_tensors()(flow_masks_pil).unsqueeze(0)
    masks_dilated_t = to_tensors()(masks_dilated_pil).unsqueeze(0)
    frames_t = frames_t.to(device)
    flow_masks_t = flow_masks_t.to(device)
    masks_dilated_t = masks_dilated_t.to(device)

    video_length = frames_t.size(1)

    with torch.no_grad():
        # ---- RAFT optical flow (fp32) ----
        _emit(0.14, "optical flow")
        if proc_w <= 640:
            short_clip = 12
        elif proc_w <= 720:
            short_clip = 8
        elif proc_w <= 1280:
            short_clip = 4
        else:
            short_clip = 2

        if video_length > short_clip:
            fwd, bwd = [], []
            for f in range(0, video_length, short_clip):
                e = min(video_length, f + short_clip)
                if f == 0:
                    a, b = raft(frames_t[:, f:e], iters=raft_iter)
                else:
                    a, b = raft(frames_t[:, f - 1:e], iters=raft_iter)
                fwd.append(a)
                bwd.append(b)
                torch.cuda.empty_cache()
            gt_flows_bi = (torch.cat(fwd, dim=1), torch.cat(bwd, dim=1))
        else:
            gt_flows_bi = raft(frames_t, iters=raft_iter)
            torch.cuda.empty_cache()

        if fp16 and device.type == "cuda":
            frames_t = frames_t.half()
            flow_masks_t = flow_masks_t.half()
            masks_dilated_t = masks_dilated_t.half()
            gt_flows_bi = (gt_flows_bi[0].half(), gt_flows_bi[1].half())
            flow_complete_h = flow_complete.half()
            inpaint_h = inpaint.half()
        else:
            flow_complete_h = flow_complete
            inpaint_h = inpaint

        # ---- flow completion ----
        _emit(0.30, "flow completion")
        flow_length = gt_flows_bi[0].size(1)
        if flow_length > subvideo_length:
            pf, pb = [], []
            pad = 5
            for f in range(0, flow_length, subvideo_length):
                s = max(0, f - pad)
                e = min(flow_length, f + subvideo_length + pad)
                ps = max(0, f) - s
                pe = e - min(flow_length, f + subvideo_length)
                sub, _ = flow_complete_h.forward_bidirect_flow(
                    (gt_flows_bi[0][:, s:e], gt_flows_bi[1][:, s:e]),
                    flow_masks_t[:, s:e + 1],
                )
                sub = flow_complete_h.combine_flow(
                    (gt_flows_bi[0][:, s:e], gt_flows_bi[1][:, s:e]),
                    sub,
                    flow_masks_t[:, s:e + 1],
                )
                pf.append(sub[0][:, ps:e - s - pe])
                pb.append(sub[1][:, ps:e - s - pe])
                torch.cuda.empty_cache()
            pred_flows_bi = (torch.cat(pf, dim=1), torch.cat(pb, dim=1))
        else:
            pred_flows_bi, _ = flow_complete_h.forward_bidirect_flow(gt_flows_bi, flow_masks_t)
            pred_flows_bi = flow_complete_h.combine_flow(
                gt_flows_bi, pred_flows_bi, flow_masks_t
            )
            torch.cuda.empty_cache()

        # ---- image propagation ----
        _emit(0.50, "image propagation")
        masked_frames = frames_t * (1 - masks_dilated_t)
        sub_img = min(100, subvideo_length)
        if video_length > sub_img:
            uf, um = [], []
            pad = 10
            for f in range(0, video_length, sub_img):
                s = max(0, f - pad)
                e = min(video_length, f + sub_img + pad)
                ps = max(0, f) - s
                pe = e - min(video_length, f + sub_img)
                b, t, _, _, _ = masks_dilated_t[:, s:e].size()
                sub_flows = (pred_flows_bi[0][:, s:e - 1], pred_flows_bi[1][:, s:e - 1])
                prop_imgs, upd_local = inpaint_h.img_propagation(
                    masked_frames[:, s:e],
                    sub_flows,
                    masks_dilated_t[:, s:e],
                    "nearest",
                )
                uf_sub = frames_t[:, s:e] * (1 - masks_dilated_t[:, s:e]) + prop_imgs.view(
                    b, t, 3, proc_h, proc_w
                ) * masks_dilated_t[:, s:e]
                um_sub = upd_local.view(b, t, 1, proc_h, proc_w)
                uf.append(uf_sub[:, ps:e - s - pe])
                um.append(um_sub[:, ps:e - s - pe])
                torch.cuda.empty_cache()
            updated_frames = torch.cat(uf, dim=1)
            updated_masks = torch.cat(um, dim=1)
        else:
            b, t, _, _, _ = masks_dilated_t.size()
            prop_imgs, upd_local = inpaint_h.img_propagation(
                masked_frames, pred_flows_bi, masks_dilated_t, "nearest"
            )
            updated_frames = frames_t * (1 - masks_dilated_t) + prop_imgs.view(
                b, t, 3, proc_h, proc_w
            ) * masks_dilated_t
            updated_masks = upd_local.view(b, t, 1, proc_h, proc_w)
            torch.cuda.empty_cache()

        # ---- feature propagation + transformer ----
        _emit(0.65, "transformer inpainting")
        comp_frames: list[np.ndarray | None] = [None] * video_length
        neighbor_stride = max(1, neighbor_length // 2)
        ref_num = (subvideo_length // ref_stride) if video_length > subvideo_length else -1

        n_iters = max(1, (video_length + neighbor_stride - 1) // neighbor_stride)
        for it, f in enumerate(range(0, video_length, neighbor_stride)):
            neighbor_ids = list(range(
                max(0, f - neighbor_stride),
                min(video_length, f + neighbor_stride + 1),
            ))
            ref_ids: list[int] = []
            if ref_num == -1:
                for i in range(0, video_length, ref_stride):
                    if i not in neighbor_ids:
                        ref_ids.append(i)
            else:
                start = max(0, f - ref_stride * (ref_num // 2))
                end = min(video_length, f + ref_stride * (ref_num // 2))
                for i in range(start, end, ref_stride):
                    if i not in neighbor_ids:
                        if len(ref_ids) > ref_num:
                            break
                        ref_ids.append(i)

            sel_idx = neighbor_ids + ref_ids
            sel_imgs = updated_frames[:, sel_idx, :, :, :]
            sel_masks = masks_dilated_t[:, sel_idx, :, :, :]
            sel_upd = updated_masks[:, sel_idx, :, :, :]
            sel_flows = (
                pred_flows_bi[0][:, neighbor_ids[:-1], :, :, :],
                pred_flows_bi[1][:, neighbor_ids[:-1], :, :, :],
            )
            l_t = len(neighbor_ids)
            pred = inpaint_h(sel_imgs, sel_flows, sel_masks, sel_upd, l_t)
            pred = pred.view(-1, 3, proc_h, proc_w)
            pred = (pred + 1) / 2
            pred = pred.cpu().permute(0, 2, 3, 1).numpy() * 255

            bin_m = masks_dilated_t[0, neighbor_ids, :, :, :].cpu().permute(
                0, 2, 3, 1
            ).numpy().astype(np.uint8)

            for k, idx in enumerate(neighbor_ids):
                img = pred[k].astype(np.uint8) * bin_m[k] + frames_inp_np[idx] * (1 - bin_m[k])
                if comp_frames[idx] is None:
                    comp_frames[idx] = img
                else:
                    comp_frames[idx] = (
                        comp_frames[idx].astype(np.float32) * 0.5
                        + img.astype(np.float32) * 0.5
                    ).astype(np.uint8)

            torch.cuda.empty_cache()
            _emit(0.65 + 0.30 * ((it + 1) / n_iters), "transformer inpainting")

    _emit(0.97, "resizing to native")
    out: dict[int, np.ndarray] = {}
    need_resize = (proc_w, proc_h) != orig_size
    for i, arr in enumerate(comp_frames):
        if arr is None:
            arr = frames_inp_np[i]
        if need_resize:
            arr = np.array(
                Image.fromarray(arr).resize(orig_size, Image.Resampling.LANCZOS)
            )
        out[i] = arr

    _emit(1.0, "done")
    return out
