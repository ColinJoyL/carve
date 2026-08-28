"""Centralized logging configuration.

JSON-by-default so log aggregators (Loki, ELK, Datadog) can index fields
directly. A `request_id` contextvar is set by the HTTP middleware and the
job runner; any log line emitted inside that scope automatically carries
the ID, so a single failure can be traced from HTTP receipt through job
completion without manual plumbing in every call site.

Set CARVE_LOG_FORMAT=text for human-readable output in dev.
"""
from __future__ import annotations

import contextvars
import json
import logging
import os
import sys
import time
from typing import Any

request_id_var: contextvars.ContextVar[str | None] = contextvars.ContextVar(
    "carve_request_id", default=None
)
job_id_var: contextvars.ContextVar[str | None] = contextvars.ContextVar(
    "carve_job_id", default=None
)

_RESERVED = {
    "name", "msg", "args", "levelname", "levelno", "pathname", "filename",
    "module", "exc_info", "exc_text", "stack_info", "lineno", "funcName",
    "created", "msecs", "relativeCreated", "thread", "threadName",
    "processName", "process", "message", "asctime", "taskName",
}


class JsonFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        payload: dict[str, Any] = {
            "ts": time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(record.created))
            + f".{int(record.msecs):03d}Z",
            "level": record.levelname,
            "logger": record.name,
            "msg": record.getMessage(),
        }
        rid = request_id_var.get()
        if rid:
            payload["request_id"] = rid
        jid = job_id_var.get()
        if jid:
            payload["job_id"] = jid
        if record.exc_info:
            payload["exc"] = self.formatException(record.exc_info)
        # Pass-through of any `extra={...}` fields the caller attached.
        for k, v in record.__dict__.items():
            if k in _RESERVED or k.startswith("_"):
                continue
            try:
                json.dumps(v)
            except (TypeError, ValueError):
                v = repr(v)
            payload[k] = v
        return json.dumps(payload, ensure_ascii=False)


class TextFormatter(logging.Formatter):
    """Human-readable fallback. Mirrors the previous basicConfig layout but
    appends request_id/job_id when set so dev logs stay traceable."""

    def __init__(self) -> None:
        super().__init__(
            fmt="%(asctime)s %(levelname)s %(name)s | %(message)s",
        )

    def format(self, record: logging.LogRecord) -> str:
        base = super().format(record)
        rid = request_id_var.get()
        jid = job_id_var.get()
        tags = []
        if rid:
            tags.append(f"rid={rid}")
        if jid:
            tags.append(f"jid={jid}")
        return f"{base} [{' '.join(tags)}]" if tags else base


def configure_logging() -> None:
    """Install the chosen formatter on the root logger. Idempotent so
    repeated imports (tests, reloader) don't stack handlers."""
    fmt = os.environ.get("CARVE_LOG_FORMAT", "json").lower()
    level_name = os.environ.get("CARVE_LOG_LEVEL", "INFO").upper()
    level = getattr(logging, level_name, logging.INFO)

    formatter: logging.Formatter = JsonFormatter() if fmt == "json" else TextFormatter()
    handler = logging.StreamHandler(sys.stdout)
    handler.setFormatter(formatter)

    root = logging.getLogger()
    # Drop existing handlers so we don't double-emit when the module is
    # reimported (uvicorn --reload, tests).
    for h in list(root.handlers):
        root.removeHandler(h)
    root.addHandler(handler)
    root.setLevel(level)

    # uvicorn installs its own handlers on these loggers; align them so
    # access logs render in the same format as our app logs.
    for name in ("uvicorn", "uvicorn.error", "uvicorn.access"):
        lg = logging.getLogger(name)
        for h in list(lg.handlers):
            lg.removeHandler(h)
        lg.addHandler(handler)
        lg.propagate = False
        lg.setLevel(level)
