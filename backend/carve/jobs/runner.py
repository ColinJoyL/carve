from __future__ import annotations

import asyncio
import json
import logging
import os
import time
from collections import OrderedDict
from dataclasses import asdict, dataclass, field
from enum import StrEnum
from pathlib import Path
from typing import Any

from carve import metrics
from carve.config import settings
from carve.jobs.registry import HANDLERS
from carve.logging_setup import job_id_var, request_id_var
from carve.storage import storage


def _atomic_write_json(path: Path, data: dict[str, Any]) -> None:
    """Write JSON via tempfile+rename so a kill mid-write can't truncate the
    sidecar. Without this, a process restart in the middle of persist() leaves
    a half-written file that rebuild_from_disk skips with a parse error,
    losing the job's record entirely."""
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(data, indent=2))
    os.replace(tmp, path)

log = logging.getLogger("carve.jobs")


class JobStatus(StrEnum):
    pending = "pending"
    running = "running"
    succeeded = "succeeded"
    failed = "failed"


@dataclass
class Job:
    id: str
    kind: str
    status: JobStatus
    params: dict[str, Any]
    result: dict[str, Any] | None = None
    error: str | None = None
    created_at: float = field(default_factory=time.time)
    started_at: float | None = None
    finished_at: float | None = None
    progress: float = 0.0          # 0..1
    progress_stage: str | None = None  # human-readable stage label
    request_id: str | None = None  # propagates from the submitting HTTP request
    # Throttle bookkeeping for set_progress; not persisted.
    _last_progress_persist: float = field(default=0.0, repr=False)

    def to_dict(self) -> dict[str, Any]:
        d = asdict(self)
        d["status"] = self.status.value
        # Drop the internal throttle counter so it never reaches disk/clients.
        d.pop("_last_progress_persist", None)
        return d

    def persist(self) -> None:
        _atomic_write_json(storage.job_path(self.id), self.to_dict())
        # Mirror lifecycle into the SQL index. Progress-only updates skip this
        # (see set_progress) since the index doesn't track progress fields.
        storage.index.upsert_job(self.to_dict())

    # Internal: persist only the JSON sidecar, not the SQL index. Used by
    # set_progress, which fires up to dozens of times per job and would
    # otherwise spam the index with no-op writes.
    def _persist_json_only(self) -> None:
        _atomic_write_json(storage.job_path(self.id), self.to_dict())

    def set_progress(self, fraction: float, stage: str) -> None:
        self.progress = max(0.0, min(1.0, fraction))
        self.progress_stage = stage
        now = time.time()
        # Throttle disk writes to ~2 Hz. Status transitions (running/done/failed)
        # go through persist() and aren't affected by this throttle.
        if now - self._last_progress_persist < 0.5:
            return
        self._last_progress_persist = now
        self._persist_json_only()


class JobRunner:
    """Single-process async job runner. Jobs are persisted as JSON so polling
    survives an API restart, but in-flight work does not (caller must retry).
    Suitable for v1 single-VM deployment; swap for Celery when we scale out.
    """

    GPU_KINDS = frozenset({"auto", "prompt", "matte", "search", "propagate", "matte_video", "crowd"})

    def __init__(self) -> None:
        self._jobs: OrderedDict[str, Job] = OrderedDict()
        self._tasks: set[asyncio.Task[None]] = set()
        # Single mutex guards the GPU. Multiple jobs serialize cleanly under one
        # uvicorn worker; if we ever multi-worker we'd move to a fcntl flock or
        # a Redis lock keyed by GPU index.
        self._gpu_lock = asyncio.Lock()

    def submit(self, kind: str, params: dict[str, Any]) -> Job:
        if kind not in HANDLERS:
            raise ValueError(f"Unknown job kind: {kind}")
        job = Job(
            id=storage.new_job_id(),
            kind=kind,
            status=JobStatus.pending,
            params=params,
            request_id=request_id_var.get(),
        )
        self._jobs[job.id] = job
        self._evict()
        job.persist()
        metrics.jobs_submitted_total.labels(kind=kind).inc()
        log.info(
            "job submitted",
            extra={"job_id": job.id, "kind": kind, "request_id": job.request_id},
        )
        task = asyncio.create_task(self._run(job))
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)
        return job

    def get(self, job_id: str) -> Job | None:
        job = self._jobs.get(job_id)
        if job is not None:
            return job
        path = storage.job_path(job_id)
        if not path.exists():
            return None
        data = json.loads(path.read_text())
        data["status"] = JobStatus(data["status"])
        return Job(**data)

    async def _run(self, job: Job) -> None:
        handler = HANDLERS[job.kind]
        needs_gpu = job.kind in self.GPU_KINDS
        # Propagate IDs into every log line emitted while this job runs.
        # Jobs run on a background task — contextvars don't auto-inherit
        # across asyncio.create_task in a way that survives the GPU lock
        # await, so we set them explicitly here.
        rid_token = request_id_var.set(job.request_id) if job.request_id else None
        jid_token = job_id_var.set(job.id)
        # Acquire GPU lock before flipping to "running" so the wait time is
        # visible to clients (job stays "pending" while queued).
        queued_at = time.time()
        if needs_gpu:
            await self._gpu_lock.acquire()
        try:
            queue_wait = time.time() - queued_at
            if needs_gpu:
                metrics.job_queue_wait_seconds.labels(kind=job.kind).observe(queue_wait)
            job.status = JobStatus.running
            job.started_at = time.time()
            job.persist()
            log.info(
                "job running",
                extra={"job_id": job.id, "kind": job.kind, "queue_wait_s": round(queue_wait, 3)},
            )
            try:
                result = await handler(job.id, job.params)
                job.result = result
                job.status = JobStatus.succeeded
            except Exception as e:
                log.exception("job %s (%s) failed", job.id, job.kind)
                # Prefer the exception's message verbatim — handlers raise
                # user-facing strings like "source mask is empty after
                # preprocessing". Falling back to the class name only when
                # the message is empty keeps debugging info for surprise
                # bugs like KeyError where str(e) is just a key repr.
                msg = str(e).strip()
                job.error = msg if msg else type(e).__name__
                job.status = JobStatus.failed
            finally:
                job.finished_at = time.time()
                job.persist()
                duration = (job.finished_at or 0) - (job.started_at or job.finished_at or 0)
                metrics.job_duration_seconds.labels(
                    kind=job.kind, status=job.status.value
                ).observe(max(duration, 0.0))
                metrics.jobs_completed_total.labels(
                    kind=job.kind, status=job.status.value
                ).inc()
                log.info(
                    "job finished",
                    extra={
                        "job_id": job.id,
                        "kind": job.kind,
                        "status": job.status.value,
                        "duration_s": round(duration, 3),
                        "error": job.error,
                    },
                )
        finally:
            if rid_token is not None:
                request_id_var.reset(rid_token)
            job_id_var.reset(jid_token)
            if needs_gpu:
                # Idempotent: a handler may have called release_gpu_early()
                # to let the next GPU job start while this one's disk writes
                # finish on CPU. asyncio.Lock.release() raises RuntimeError
                # if the lock isn't held — swallow it here so the path
                # remains correct whether or not the handler released early.
                try:
                    self._gpu_lock.release()
                except RuntimeError:
                    pass

    def release_gpu_early(self) -> None:
        """Handlers call this when their GPU work is done but disk writes
        remain. Lets the next queued GPU job start immediately instead of
        waiting for this job's PNG/EXR encode to finish on CPU. Idempotent
        — calling twice (or never) is fine; _run's finally block handles
        both cases."""
        if self._gpu_lock.locked():
            try:
                self._gpu_lock.release()
            except RuntimeError:
                pass

    def gpu_busy(self) -> bool:
        return self._gpu_lock.locked()

    def list(self) -> list[Job]:
        """All in-memory jobs in submit order (FIFO)."""
        return list(self._jobs.values())

    def queue_depth(self) -> int:
        """Approximate number of jobs waiting on or holding the GPU."""
        return sum(
            1
            for j in self._jobs.values()
            if j.kind in self.GPU_KINDS and j.status in (JobStatus.pending, JobStatus.running)
        )

    def queue_position(self, job_id: str) -> int | None:
        """1-indexed position of `job_id` in the GPU queue.

        - 0 means the job is currently running.
        - N >= 1 means it is queued behind N-1 pending jobs plus the running one.
        - None means it isnt a GPU kind, has finished, or isnt in the in-memory map.
        """
        target = self._jobs.get(job_id)
        if target is None or target.kind not in self.GPU_KINDS:
            return None
        if target.status == JobStatus.running:
            return 0
        if target.status != JobStatus.pending:
            return None
        pos = 0
        for j in self._jobs.values():
            if j.id == job_id:
                break
            if j.kind in self.GPU_KINDS and j.status in (JobStatus.pending, JobStatus.running):
                pos += 1
        return pos + 1

    def _evict(self) -> None:
        # Status-aware eviction: never drop a pending or running job from the
        # in-memory map. Without this guard, a busy in-flight job could be
        # popped by FIFO eviction when the history fills, and gpu_busy() /
        # queue_depth() would silently undercount until the job finished.
        limit = settings.job_history_limit
        if len(self._jobs) <= limit:
            return
        # Walk oldest-first, popping anything that's already settled until we
        # fit. If we still don't fit (all in-flight), accept the bloat —
        # correctness over the soft cap.
        for jid, job in list(self._jobs.items()):
            if len(self._jobs) <= limit:
                return
            if job.status in (JobStatus.pending, JobStatus.running):
                continue
            self._jobs.pop(jid, None)


runner = JobRunner()
