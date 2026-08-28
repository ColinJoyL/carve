from __future__ import annotations

import io

import numpy as np
import pytest
from fastapi.testclient import TestClient
from PIL import Image


@pytest.fixture(scope="module")
def client():
    from carve.api.main import create_app

    return TestClient(create_app())


def test_healthz(client):
    r = client.get("/healthz")
    assert r.status_code == 200
    assert r.json()["status"] == "ok"


def test_upload(client):
    img = Image.fromarray(np.full((64, 64, 3), 200, dtype=np.uint8))
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    buf.seek(0)
    r = client.post("/upload", files={"file": ("tiny.png", buf, "image/png")})
    assert r.status_code == 200, r.text
    data = r.json()
    assert "plate_id" in data
    assert data["size_bytes"] > 0


def test_job_404(client):
    r = client.get("/jobs/does-not-exist")
    assert r.status_code == 404


def test_upload_rejects_unsupported_mime(client):
    r = client.post("/upload", files={"file": ("notes.txt", b"hello", "text/plain")})
    assert r.status_code in (400, 415), r.text


def test_upload_rejects_too_small(client):
    img = Image.fromarray(np.zeros((8, 8, 3), dtype=np.uint8))
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    buf.seek(0)
    r = client.post("/upload", files={"file": ("tiny.png", buf, "image/png")})
    assert r.status_code == 400, r.text


def test_prompt_requires_points_or_box(client):
    r = client.post("/jobs/prompt", json={"plate_id": "anything"})
    assert r.status_code == 422


def test_matte_requires_a_source(client):
    r = client.post("/jobs/matte", json={"plate_id": "anything"})
    assert r.status_code == 422


def test_matte_rejects_double_source(client):
    r = client.post(
        "/jobs/matte",
        json={"plate_id": "x", "trimap_plate_id": "y", "derive_from_job_id": "z"},
    )
    assert r.status_code == 422


def test_refine_rejects_zero_edge_thickness(client):
    # Regression: the bulk runner used to send edge_thickness=0 for
    # hard-mask-only recipes, which silently broke the queue. The schema must
    # reject it as a contract violation rather than 404-ing on sequence lookup.
    r = client.post(
        "/sequences/any-sequence/refine",
        json={
            "propagate_job_id": "abcdef12",
            "engine": "pymatting",
            "edge_thickness": 0,
        },
    )
    assert r.status_code == 422, r.text
    body = r.json()
    assert any(
        "edge_thickness" in (loc[-1] if loc else "") for loc in (e.get("loc", []) for e in body.get("detail", []))
    ), body


def test_refine_accepts_minimum_edge_thickness(client):
    # The bulk runner's hard-mask path sends edge_thickness=1; the schema must
    # accept it (downstream 404s on missing sequence/propagate, which is fine).
    r = client.post(
        "/sequences/any-sequence/refine",
        json={
            "propagate_job_id": "abcdef12",
            "engine": "pymatting",
            "edge_thickness": 1,
        },
    )
    # Schema accepted → handler ran → 404 because the sequence/propagate
    # don't exist in this sandbox. Anything other than 422 proves the schema
    # itself didn't reject the payload.
    assert r.status_code != 422, r.text
