from __future__ import annotations

import os
import shutil
import tempfile
from pathlib import Path

import pytest

# Sandbox storage to a tmpdir before any carve module loads settings.
_tmp = Path(tempfile.mkdtemp(prefix="carve-test-"))
os.environ["CARVE_STORAGE_ROOT"] = str(_tmp / "storage")
os.environ["CARVE_WEIGHTS_ROOT"] = str(_tmp / "weights")
os.environ["CARVE_HF_CACHE"] = str(_tmp / "hf_cache")
os.environ.setdefault("CARVE_DEVICE", "cpu")


@pytest.fixture(scope="session", autouse=True)
def _cleanup_tmp():
    yield
    shutil.rmtree(_tmp, ignore_errors=True)
