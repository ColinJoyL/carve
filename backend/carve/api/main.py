from __future__ import annotations

import asyncio
import logging
import os
import shutil
import sys
import time
import uuid
from contextlib import asynccontextmanager
from typing import Any

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from starlette.responses import Response

from carve import __version__
from carve import metrics
from carve.api.routes_batch import router as batch_router
from carve.api.routes_chat import router as chat_router
from carve.api.routes_jobs import router as jobs_router
from carve.api.routes_projects import router as projects_router
from carve.api.routes_upload import router as upload_router
from carve.api.routes_qc import router as qc_router
from carve.config import settings
from carve.jobs import handlers  # noqa: F401 — registers job handlers
from carve.jobs.runner import runner
from carve.logging_setup import configure_logging, request_id_var

configure_logging()


class _DropHealthz(logging.Filter):
    """Drop uvicorn access-log lines for /healthz.

    The keepalive service hits /healthz every 30 s to keep the tunnel warm;
    that's 2,880 hits/day that drown real signal in the access log. Real
    health checks are surfaced via /healthz responses to clients, not log
    pollution.
    """

    def filter(self, record: logging.LogRecord) -> bool:
        msg = record.getMessage()
        return "/healthz" not in msg


logging.getLogger("uvicorn.access").addFilter(_DropHealthz())


def _gpu_info() -> dict[str, Any]:
    try:
        import torch
    except Exception as e:
        return {"available": False, "error": f"torch import failed: {e}"}
    if not torch.cuda.is_available():
        return {"available": False}
    idx = torch.cuda.current_device()
    free, total = torch.cuda.mem_get_info(idx)
    return {
        "available": True,
        "device": torch.cuda.get_device_name(idx),
        "vram_free_gb": round(free / 1e9, 2),
        "vram_total_gb": round(total / 1e9, 2),
        "vram_used_by_process_gb": round(torch.cuda.memory_allocated(idx) / 1e9, 2),
    }


def _models_info() -> dict[str, Any]:
    """Reflect on the lazy singletons in carve.models.* without forcing a load."""
    from carve.models import birefnet as birefnet_mod
    from carve.models import matanyone as matanyone_mod
    from carve.models import sam as sam_mod
    from carve.models import sam3 as sam3_mod
    from carve.models import vitmatte as vit_mod
    return {
        "sam2": {
            "checkpoint": settings.sam2_checkpoint,
            "loaded": getattr(sam_mod, "_PREDICTOR", None) is not None,
        },
        "sam3": {
            "checkpoint": "facebook/sam3",
            "loaded": getattr(sam3_mod, "_MODEL", None) is not None,
            "license": "SAM License (commercial OK, no military/weapons)",
            "text_prompted": True,
        },
        "vitmatte": {
            "checkpoint": settings.vitmatte_checkpoint,
            "loaded": getattr(vit_mod, "_MODEL", None) is not None,
            "license": "research weights — internal only",
        },
        "pymatting": {
            "engine": "closed-form (Levin 2008)",
            "loaded": True,  # no weights to load
            "license": "MIT",
        },
        "birefnet": {
            "checkpoint": "ZhengPeng7/BiRefNet_HR-matting",
            "loaded": getattr(birefnet_mod, "_MODEL", None) is not None,
            "license": "MIT",
            "trimap_free": True,
        },
        "matanyone": {
            "checkpoint": "PeiqingYang/MatAnyone2",
            "loaded": getattr(matanyone_mod, "_MODEL", None) is not None,
            "license": "NTU S-Lab License 1.0 — research / non-commercial",
            "video_matting": True,
        },
    }


log = logging.getLogger("carve.startup")


READY = {"ready": False, "started_at": time.time(), "finished_at": None}


def _select_preload() -> list[str]:
    """Pick which models to warm based on CARVE_PRELOAD.

    - unset / "all"          → every model (the legacy default)
    - "none" / "0" / ""empty → nothing (sets CARVE_SKIP_WARMUP semantics)
    - "sam2,vitmatte"        → just those two

    CARVE_SKIP_WARMUP=1 still wins for backwards compatibility.
    """
    if os.environ.get("CARVE_SKIP_WARMUP") == "1":
        return []
    raw = os.environ.get("CARVE_PRELOAD", "all").strip().lower()
    all_models = ["sam3", "sam2", "vitmatte", "pymatting", "birefnet", "matanyone"]
    if raw in ("", "none", "0"):
        return []
    if raw == "all":
        return all_models
    picked = [m.strip() for m in raw.split(",") if m.strip()]
    unknown = [m for m in picked if m not in all_models]
    if unknown:
        log.warning("ignoring unknown CARVE_PRELOAD entries", extra={"unknown": unknown})
    return [m for m in picked if m in all_models]


async def _warmup_models(selected: list[str]) -> None:
    """Force-load engines so the first artist request doesn't pay the
    cold-load tax. Runs in a thread pool so we don't block the event loop
    while CUDA kernels JIT."""
    from carve.models import birefnet as birefnet_mod
    from carve.models import matanyone as matanyone_mod
    from carve.models import pymatting_engine as pym_mod
    from carve.models import sam as sam_mod
    from carve.models import sam3 as sam3_mod
    from carve.models import vitmatte as vit_mod

    warmups = {
        "sam3": sam3_mod.warmup,
        "sam2": sam_mod.warmup,
        "vitmatte": vit_mod.warmup,
        "pymatting": pym_mod.warmup,
        "birefnet": birefnet_mod.warmup,
        "matanyone": matanyone_mod.warmup,
    }
    # Honor caller-provided ordering, but keep SAM3 first if present —
    # the other models flip torch into autocast / mixed-precision modes
    # that confuse SAM 3's matmul dispatch if it loads after them.
    if "sam3" in selected:
        selected = ["sam3"] + [m for m in selected if m != "sam3"]

    loop = asyncio.get_running_loop()

    def _warm() -> None:
        for name in selected:
            fn = warmups[name]
            t0 = time.time()
            try:
                fn()
                dur = time.time() - t0
                log.info("model warmed", extra={"model": name, "duration_s": round(dur, 2)})
                metrics.record_warmup(name, dur, success=True)
            except Exception as e:  # noqa: BLE001
                dur = time.time() - t0
                log.exception("model warmup failed", extra={"model": name, "duration_s": round(dur, 2)})
                metrics.record_warmup(name, dur, success=False, error=str(e))

    await loop.run_in_executor(None, _warm)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    selected = _select_preload()
    if selected:
        log.info("warming models at startup", extra={"models": selected})
        await _warmup_models(selected)
    else:
        log.info("model preload skipped")
    READY["ready"] = True
    READY["finished_at"] = time.time()
    yield


def create_app() -> FastAPI:
    settings.ensure_dirs()
    app = FastAPI(title="Carve", version=__version__, lifespan=lifespan)

    # Dev: allow any origin since auth is deferred and the frontend may run from
    # localhost, a trycloudflare.com URL, or a Vercel preview. Tighten before prod.
    app.add_middleware(
        CORSMiddleware,
        allow_origins=["*"],
        allow_credentials=False,
        allow_methods=["*"],
        allow_headers=["*"],
        expose_headers=["*"],
    )

    # Tag every request with an ID (echoed via X-Request-ID) and emit a
    # structured access log + Prometheus metric. The contextvar set here is
    # picked up by JsonFormatter, so every log line in the request scope
    # carries request_id without manual plumbing in route handlers.
    access_log = logging.getLogger("carve.access")

    @app.middleware("http")
    async def request_context(request: Request, call_next):
        rid = request.headers.get("X-Request-ID") or uuid.uuid4().hex
        token_ctx = request_id_var.set(rid)
        # Route-template path (e.g. /jobs/{id}) avoids per-id label explosion.
        # Resolved post-routing; fall back to raw path before that point.
        path_label = request.url.path
        start = time.perf_counter()
        status_code = 500
        try:
            response: Response = await call_next(request)
            status_code = response.status_code
            return response
        finally:
            duration = time.perf_counter() - start
            route = request.scope.get("route")
            if route is not None and getattr(route, "path", None):
                path_label = route.path
            metrics.http_requests_total.labels(
                method=request.method, path=path_label, status=str(status_code)
            ).inc()
            metrics.http_request_duration_seconds.labels(
                method=request.method, path=path_label
            ).observe(duration)
            if request.url.path != "/healthz":
                access_log.info(
                    "request",
                    extra={
                        "method": request.method,
                        "path": request.url.path,
                        "route": path_label,
                        "status": status_code,
                        "duration_ms": round(duration * 1000, 1),
                        "client": request.client.host if request.client else None,
                    },
                )
            request_id_var.reset(token_ctx)
            if "response" in locals():
                response.headers["X-Request-ID"] = rid

    @app.get("/metrics")
    async def metrics_endpoint() -> Response:
        body, content_type = metrics.render()
        return Response(content=body, media_type=content_type)

    @app.get("/readyz")
    async def readyz() -> Response:
        """Readiness distinct from /healthz: returns 503 until lifespan
        warmup completes. Wire load balancers to this instead of /healthz
        so traffic isn't routed during a cold start. Any model warmup
        failure shows up in the body but does NOT flip the status — a
        single missing engine shouldn't pull the whole service offline."""
        import json as _json

        body = {
            "ready": READY["ready"],
            "warmup": metrics.warmup_status,
            "started_at": READY["started_at"],
            "finished_at": READY["finished_at"],
        }
        return Response(
            content=_json.dumps(body),
            media_type="application/json",
            status_code=200 if READY["ready"] else 503,
        )

    # Optional bearer-token auth. When CARVE_API_TOKEN is set in the
    # environment, every request (except /healthz, /, /docs, /openapi.json,
    # and preflight OPTIONS) must include `Authorization: Bearer <token>`.
    # When the env var is unset, requests pass through — the dev default
    # so localhost development keeps working without ceremony.
    token = os.environ.get("CARVE_API_TOKEN", "").strip()
    if token:
        from starlette.responses import JSONResponse

        OPEN_PATHS = {"/", "/healthz", "/readyz", "/metrics", "/docs", "/openapi.json", "/redoc"}

        @app.middleware("http")
        async def require_bearer(request: Request, call_next):
            if request.method == "OPTIONS":
                return await call_next(request)
            if request.url.path in OPEN_PATHS or request.url.path.startswith(("/docs/", "/openapi", "/redoc")):
                return await call_next(request)
            auth = request.headers.get("Authorization", "")
            expected = f"Bearer {token}"
            if not auth or auth != expected:
                return JSONResponse(
                    status_code=401,
                    content={"detail": "Missing or invalid bearer token"},
                )
            return await call_next(request)

    @app.get("/")
    async def root() -> dict[str, Any]:
        return {
            "service": "carve",
            "version": __version__,
            "description": "ML-assisted segmentation and matting for VFX",
            "endpoints": {
                "POST /upload": "Upload a plate (JPEG/PNG/WEBP/TIFF/BMP, 16-8192px)",
                "POST /jobs/auto": "SAM2 automatic multi-ID segmentation",
                "POST /jobs/prompt": "SAM2 prompted (points/box) segmentation",
                "POST /jobs/matte": "ViTMatte alpha refinement from a SAM mask or trimap",
                "GET /jobs/{id}": "Job status + result manifest",
                "GET /jobs/{id}/files/{name}": "Download a job output file",
                "GET /plates/{id}": "Download an uploaded plate",
                "GET /healthz": "Service / GPU / model / disk status",
                "GET /metrics": "Prometheus metrics (text exposition format)",
                "GET /docs": "Interactive OpenAPI documentation",
            },
        }

    @app.get("/healthz")
    async def healthz() -> dict[str, Any]:
        disk = shutil.disk_usage(settings.storage_root)
        return {
            "status": "ok",
            "service": "carve",
            "version": __version__,
            "python": sys.version.split()[0],
            "gpu": _gpu_info(),
            "models": _models_info(),
            "warmup": metrics.warmup_status,
            "jobs": {
                "gpu_busy": runner.gpu_busy(),
                "queue_depth": runner.queue_depth(),
            },
            "storage": {
                "root": str(settings.storage_root),
                "disk_free_gb": round(disk.free / 1e9, 2),
                "disk_total_gb": round(disk.total / 1e9, 2),
            },
        }

    app.include_router(upload_router)
    app.include_router(jobs_router)
    app.include_router(batch_router)
    app.include_router(projects_router)
    app.include_router(qc_router)
    app.include_router(chat_router)
    return app


app = create_app()
