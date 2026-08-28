"""End-to-end test against the actual SAM2 + ViTMatte weights on a real GPU.

Skipped by default — it loads multi-GB models and needs CUDA. Run on the GPU host with:

    cd /data/carve
    CARVE_RUN_REAL_MODELS=1 HF_HOME=/data/hf_cache .venv/bin/python -m pytest tests/test_real_models.py -v

What it certifies:
  - SAM2 auto + prompted both produce non-empty masks
  - ViTMatte produces an alpha bounded in [0, 1]
  - The full HTTP path (upload → auto → prompt → matte chain) succeeds end-to-end
  - Result files exist on disk and EXR outputs open
"""
from __future__ import annotations

import io
import os
import time
from pathlib import Path

import numpy as np
import pytest
from fastapi.testclient import TestClient
from PIL import Image

pytestmark = pytest.mark.skipif(
    os.environ.get("CARVE_RUN_REAL_MODELS") != "1",
    reason="set CARVE_RUN_REAL_MODELS=1 to run real-model E2E tests",
)


@pytest.fixture(scope="module")
def client():
    from carve.api.main import create_app
    return TestClient(create_app())


@pytest.fixture(scope="module")
def plate_id(client) -> str:
    # Prefer the canonical test frame if present; fall back to a synthetic gradient.
    candidate = Path(__file__).parent.parent / "sample_inputs" / "test_frame.jpg"
    if candidate.exists():
        with candidate.open("rb") as f:
            r = client.post("/upload", files={"file": (candidate.name, f, "image/jpeg")})
    else:
        # 512x512 RGB gradient so SAM has something to segment
        arr = np.zeros((512, 512, 3), dtype=np.uint8)
        for y in range(512):
            arr[y, :, 0] = y // 2
        arr[100:300, 100:300] = (250, 50, 50)
        buf = io.BytesIO()
        Image.fromarray(arr).save(buf, format="PNG")
        buf.seek(0)
        r = client.post("/upload", files={"file": ("gradient.png", buf, "image/png")})
    assert r.status_code == 200, r.text
    return r.json()["plate_id"]


def _wait(client, job_id: str, timeout: float = 90.0) -> dict:
    deadline = time.time() + timeout
    while time.time() < deadline:
        r = client.get(f"/jobs/{job_id}")
        assert r.status_code == 200
        body = r.json()
        if body["status"] in ("succeeded", "failed"):
            return body
        time.sleep(0.2)
    pytest.fail(f"job {job_id} did not finish in {timeout}s")


def test_healthz_reports_gpu(client):
    body = client.get("/healthz").json()
    assert body["status"] == "ok"
    assert body["gpu"]["available"], f"CUDA not available in this env: {body['gpu']}"
    assert body["models"]["sam2"]["checkpoint"]
    assert body["models"]["vitmatte"]["checkpoint"]


def test_auto_real(client, plate_id):
    r = client.post("/jobs/auto", json={"plate_id": plate_id, "max_masks": 12})
    assert r.status_code == 200, r.text
    job = _wait(client, r.json()["id"])
    assert job["status"] == "succeeded", job
    n = job["result"]["n_masks"]
    assert 1 <= n <= 12, f"unexpected mask count: {n}"
    # EXR must open
    job_id = job["id"]
    f = client.get(f"/jobs/{job_id}/files/objectid.exr")
    assert f.status_code == 200
    import OpenEXR
    out = Path("/tmp/carve_test_objectid.exr")
    out.write_bytes(f.content)
    with OpenEXR.File(str(out)) as ex:
        p = ex.parts[0]
        assert any(k.startswith("mask.") for k in p.channels), list(p.channels)


def test_prompt_real(client, plate_id):
    r = client.post(
        "/jobs/prompt",
        json={"plate_id": plate_id, "points": [{"x": 1900, "y": 1200, "label": 1}]},
    )
    assert r.status_code == 200, r.text
    job = _wait(client, r.json()["id"])
    assert job["status"] == "succeeded", job
    cands = job["result"]["candidates"]
    assert len(cands) == 3
    assert max(c["score"] for c in cands) > 0.5


def test_matte_from_prompt_real(client, plate_id, tmp_path: Path):
    pr = client.post(
        "/jobs/prompt",
        json={"plate_id": plate_id, "points": [{"x": 1900, "y": 1200, "label": 1}]},
    )
    prompt_job = _wait(client, pr.json()["id"])
    assert prompt_job["status"] == "succeeded"

    mr = client.post(
        "/jobs/matte",
        json={
            "plate_id": plate_id,
            "derive_from_job_id": prompt_job["id"],
            "edge_thickness": 15,
        },
    )
    assert mr.status_code == 200, mr.text
    matte_job = _wait(client, mr.json()["id"])
    assert matte_job["status"] == "succeeded", matte_job
    assert matte_job["result"]["alpha"] == "alpha.png"
    assert matte_job["result"]["alpha_exr"] == "alpha.exr"

    # Verify alpha bounds
    f = client.get(f"/jobs/{matte_job['id']}/files/alpha.exr")
    assert f.status_code == 200
    out = tmp_path / "alpha.exr"
    out.write_bytes(f.content)
    import OpenEXR
    with OpenEXR.File(str(out)) as ex:
        a = ex.parts[0].channels["A"].pixels
        assert a.dtype == np.float32
        assert float(a.min()) >= 0.0 and float(a.max()) <= 1.0
        assert float(a.mean()) > 0.0, "alpha is entirely zero — pipeline broken"


def test_validation_rejects_bad_inputs(client, plate_id):
    # Empty prompt
    r = client.post("/jobs/prompt", json={"plate_id": plate_id})
    assert r.status_code == 422
    # Negative coords
    r = client.post(
        "/jobs/prompt",
        json={"plate_id": plate_id, "points": [{"x": -1, "y": 5, "label": 1}]},
    )
    assert r.status_code == 422
    # Matte with neither source
    r = client.post("/jobs/matte", json={"plate_id": plate_id, "edge_thickness": 10})
    assert r.status_code == 422
    # Matte with both sources
    r = client.post(
        "/jobs/matte",
        json={
            "plate_id": plate_id,
            "trimap_plate_id": "doesnt-matter",
            "derive_from_job_id": "doesnt-matter",
        },
    )
    assert r.status_code == 422
