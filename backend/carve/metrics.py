"""Prometheus metrics for the Carve API.

Exposed at GET /metrics in the standard text exposition format. Designed
for a single-process uvicorn worker; if we ever go multi-worker we'll
need to switch to prometheus_client's multiprocess mode (set PROMETHEUS_MULTIPROC_DIR).
"""
from __future__ import annotations

import time
from typing import Any

from prometheus_client import (
    CONTENT_TYPE_LATEST,
    CollectorRegistry,
    Counter,
    Gauge,
    Histogram,
    generate_latest,
)

registry = CollectorRegistry()

http_requests_total = Counter(
    "carve_http_requests_total",
    "HTTP requests handled by the Carve API.",
    ["method", "path", "status"],
    registry=registry,
)
http_request_duration_seconds = Histogram(
    "carve_http_request_duration_seconds",
    "HTTP request duration in seconds.",
    ["method", "path"],
    buckets=(0.01, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0, 10.0, 30.0, 60.0, 120.0),
    registry=registry,
)

job_duration_seconds = Histogram(
    "carve_job_duration_seconds",
    "Job runtime (queue + GPU work) in seconds.",
    ["kind", "status"],
    buckets=(0.1, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300, 600, 1800),
    registry=registry,
)
job_queue_wait_seconds = Histogram(
    "carve_job_queue_wait_seconds",
    "Seconds a job spent in pending before acquiring the GPU.",
    ["kind"],
    buckets=(0.01, 0.1, 0.5, 1, 5, 10, 30, 60, 300),
    registry=registry,
)
jobs_submitted_total = Counter(
    "carve_jobs_submitted_total",
    "Jobs accepted by the runner.",
    ["kind"],
    registry=registry,
)
jobs_completed_total = Counter(
    "carve_jobs_completed_total",
    "Jobs that reached a terminal state.",
    ["kind", "status"],
    registry=registry,
)
jobs_in_flight = Gauge(
    "carve_jobs_in_flight",
    "Jobs currently pending or running.",
    ["kind"],
    registry=registry,
)
queue_depth = Gauge(
    "carve_queue_depth",
    "GPU-bound jobs waiting on or holding the GPU lock.",
    registry=registry,
)
gpu_busy = Gauge(
    "carve_gpu_busy",
    "1 if the GPU lock is currently held, 0 otherwise.",
    registry=registry,
)

gpu_vram_used_bytes = Gauge(
    "carve_gpu_vram_used_bytes",
    "VRAM allocated by this process on the active CUDA device.",
    registry=registry,
)
gpu_vram_free_bytes = Gauge(
    "carve_gpu_vram_free_bytes",
    "VRAM reported free on the active CUDA device.",
    registry=registry,
)
gpu_vram_total_bytes = Gauge(
    "carve_gpu_vram_total_bytes",
    "Total VRAM on the active CUDA device.",
    registry=registry,
)

disk_free_bytes = Gauge(
    "carve_disk_free_bytes",
    "Free bytes on the storage volume.",
    registry=registry,
)
disk_total_bytes = Gauge(
    "carve_disk_total_bytes",
    "Total bytes on the storage volume.",
    registry=registry,
)

model_loaded = Gauge(
    "carve_model_loaded",
    "1 if the named model's lazy singleton has been instantiated, 0 otherwise.",
    ["model"],
    registry=registry,
)
model_warmup_seconds = Gauge(
    "carve_model_warmup_seconds",
    "Seconds taken to warm up the model at startup (-1 = failed, 0 = not attempted).",
    ["model"],
    registry=registry,
)
model_warmup_success = Gauge(
    "carve_model_warmup_success",
    "1 if the model warmed successfully at startup, 0 if it failed, absent if not attempted.",
    ["model"],
    registry=registry,
)

startup_time = Gauge(
    "carve_startup_unix_seconds",
    "Unix timestamp when the API process started.",
    registry=registry,
)
startup_time.set(time.time())


def render() -> tuple[bytes, str]:
    """Snapshot dynamic gauges from runtime sources, then serialize."""
    _refresh_dynamic_gauges()
    return generate_latest(registry), CONTENT_TYPE_LATEST


def _refresh_dynamic_gauges() -> None:
    # Imported here to avoid circulars at module load and to keep the
    # module importable in unit tests that don't spin up the runner.
    try:
        from carve.config import settings
        from carve.jobs.runner import JobStatus, runner
    except Exception:
        return

    import shutil

    queue_depth.set(runner.queue_depth())
    gpu_busy.set(1 if runner.gpu_busy() else 0)

    counts: dict[str, int] = {}
    for j in runner._jobs.values():  # noqa: SLF001 — internal but stable
        if j.status in (JobStatus.pending, JobStatus.running):
            counts[j.kind] = counts.get(j.kind, 0) + 1
    # Zero out kinds that previously had in-flight work so the gauge
    # doesn't get stuck reporting stale counts.
    for kind in list(jobs_in_flight._metrics.keys()):  # noqa: SLF001
        jobs_in_flight.labels(kind=kind[0]).set(counts.get(kind[0], 0))
    for kind, n in counts.items():
        jobs_in_flight.labels(kind=kind).set(n)

    try:
        import torch
        if torch.cuda.is_available():
            idx = torch.cuda.current_device()
            free, total = torch.cuda.mem_get_info(idx)
            gpu_vram_free_bytes.set(free)
            gpu_vram_total_bytes.set(total)
            gpu_vram_used_bytes.set(torch.cuda.memory_allocated(idx))
    except Exception:
        pass

    try:
        d = shutil.disk_usage(settings.storage_root)
        disk_free_bytes.set(d.free)
        disk_total_bytes.set(d.total)
    except Exception:
        pass

    try:
        from carve.models import birefnet as birefnet_mod
        from carve.models import matanyone as matanyone_mod
        from carve.models import sam as sam_mod
        from carve.models import sam3 as sam3_mod
        from carve.models import vitmatte as vit_mod
        loaded = {
            "sam2": getattr(sam_mod, "_PREDICTOR", None) is not None,
            "sam3": getattr(sam3_mod, "_MODEL", None) is not None,
            "vitmatte": getattr(vit_mod, "_MODEL", None) is not None,
            "birefnet": getattr(birefnet_mod, "_MODEL", None) is not None,
            "matanyone": getattr(matanyone_mod, "_MODEL", None) is not None,
        }
        for name, is_loaded in loaded.items():
            model_loaded.labels(model=name).set(1 if is_loaded else 0)
    except Exception:
        pass


# ---------------------------------------------------------------------------
# Warmup status — populated by api.main._warmup_models and surfaced in both
# /healthz and /metrics so cold-start visibility doesn't depend on tailing logs.
# ---------------------------------------------------------------------------

warmup_status: dict[str, dict[str, Any]] = {}


def record_warmup(name: str, duration_s: float, success: bool, error: str | None = None) -> None:
    warmup_status[name] = {
        "duration_s": round(duration_s, 3),
        "success": success,
        "error": error,
        "finished_at": time.time(),
    }
    model_warmup_seconds.labels(model=name).set(duration_s if success else -1.0)
    model_warmup_success.labels(model=name).set(1 if success else 0)
