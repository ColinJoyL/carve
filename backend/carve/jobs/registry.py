from __future__ import annotations

from collections.abc import Awaitable, Callable
from typing import Any

JobHandler = Callable[[str, dict[str, Any]], Awaitable[dict[str, Any]]]

HANDLERS: dict[str, JobHandler] = {}


def register(kind: str) -> Callable[[JobHandler], JobHandler]:
    def deco(fn: JobHandler) -> JobHandler:
        if kind in HANDLERS:
            raise RuntimeError(f"Job kind {kind!r} already registered")
        HANDLERS[kind] = fn
        return fn

    return deco
