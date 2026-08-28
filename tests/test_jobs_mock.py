"""Mock-model tests: exercise the job runner + handlers without loading SAM2 / ViTMatte."""
from __future__ import annotations

import io

import numpy as np
import pytest
from fastapi.testclient import TestClient
from PIL import Image


@pytest.fixture(scope="module")
def client(monkeypatch_module):
    from carve.api.main import create_app
    from carve.models import sam, vitmatte

    def fake_run_auto(image_rgb, max_masks=50, **kwargs):
        h, w = image_rgb.shape[:2]
        del max_masks, kwargs
        m1 = np.zeros((h, w), dtype=bool)
        m1[: h // 2, : w // 2] = True
        m2 = np.zeros((h, w), dtype=bool)
        m2[h // 2 :, w // 2 :] = True
        return [
            sam.AutoMask(id=1, mask=m1, area=int(m1.sum()), bbox=(0, 0, w // 2, h // 2),
                         predicted_iou=0.9, stability_score=0.95),
            sam.AutoMask(id=2, mask=m2, area=int(m2.sum()), bbox=(w // 2, h // 2, w // 2, h // 2),
                         predicted_iou=0.88, stability_score=0.92),
        ]

    def fake_run_prompted(image_rgb, points=None, point_labels=None, box=None, multimask=True):
        h, w = image_rgb.shape[:2]
        m = np.zeros((h, w), dtype=bool)
        m[h // 4 : 3 * h // 4, w // 4 : 3 * w // 4] = True
        return {"masks": [m, m, m], "scores": [0.9, 0.85, 0.8]}

    def fake_run_matte(image_rgb, trimap):
        del image_rgb
        return np.where(trimap == 255, 1.0, np.where(trimap == 0, 0.0, 0.5)).astype(np.float32)

    monkeypatch_module.setattr(sam, "run_auto", fake_run_auto)
    monkeypatch_module.setattr(sam, "run_prompted", fake_run_prompted)
    monkeypatch_module.setattr(vitmatte, "run_matte", fake_run_matte)

    return TestClient(create_app())


@pytest.fixture(scope="module")
def monkeypatch_module():
    from _pytest.monkeypatch import MonkeyPatch
    mp = MonkeyPatch()
    yield mp
    mp.undo()


@pytest.fixture(scope="module")
def plate_id(client):
    img = Image.fromarray((np.random.rand(128, 128, 3) * 255).astype(np.uint8))
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    buf.seek(0)
    r = client.post("/upload", files={"file": ("p.png", buf, "image/png")})
    return r.json()["plate_id"]


def _wait(client, job_id, timeout=10.0):
    import time
    deadline = time.time() + timeout
    while time.time() < deadline:
        r = client.get(f"/jobs/{job_id}")
        assert r.status_code == 200
        st = r.json()["status"]
        if st in ("succeeded", "failed"):
            return r.json()
        time.sleep(0.05)
    raise AssertionError(f"job {job_id} did not finish")


def test_auto_job(client, plate_id):
    r = client.post("/jobs/auto", json={"plate_id": plate_id})
    assert r.status_code == 200, r.text
    job = r.json()
    final = _wait(client, job["id"])
    assert final["status"] == "succeeded", final
    res = final["result"]
    assert res["n_masks"] == 2
    assert res["exr"] == "objectid.exr"
    assert len(res["layers"]) == 2
    # Foreground-prior scoring should attach a `score` field per layer.
    for layer in res["layers"]:
        assert "score" in layer
        assert isinstance(layer["score"], (int, float))
    # Verify files exist via the file route
    r = client.get(f"/jobs/{job['id']}/files/overlay.png")
    assert r.status_code == 200
    r = client.get(f"/jobs/{job['id']}/files/objectid.exr")
    assert r.status_code == 200
    r = client.get(f"/jobs/{job['id']}/files/objectid.manifest.json")
    assert r.status_code == 200


def test_foreground_score_prefers_centered_over_top_edge_background():
    """Window/sky masks touch the top edge and sit high in the frame — the
    foreground prior must rank a smaller, centered subject above them.

    Regression for the 8217123 comparison run, where layer_001 (the largest
    by area) was the window. Auto-picking that as the "default subject"
    sent the rest of the pipeline tracking glass instead of a person.
    """
    from carve.jobs.handlers import _foreground_score

    W, H = 1080, 1920
    # Big top-anchored "window" — covers the upper half, touches top + sides.
    window = _foreground_score(area=W * (H // 2), bbox=(0, 0, W, H // 2), W=W, H=H)
    # Smaller "person" centered slightly below middle, no edge contact.
    person = _foreground_score(area=int(W * H * 0.12), bbox=(W // 3, H // 3, W // 3, H // 2), W=W, H=H)
    assert person > window, f"person={person:.3f} should beat window={window:.3f}"


def test_foreground_score_does_not_penalise_bottom_crop():
    """Subjects routinely crop at the bottom of the frame (feet leave shot).
    The score must not penalise bottom-touching the way it does top/side
    contact, or every walking-shot subject loses to a centered tabletop.
    """
    from carve.jobs.handlers import _foreground_score

    W, H = 1080, 1920
    # Bottom-cropped subject — feet leave the frame.
    cropped = _foreground_score(
        area=int(W * H * 0.15), bbox=(W // 3, H // 2, W // 3, H // 2), W=W, H=H,
    )
    # Same subject one row up — fully inside the frame.
    inside = _foreground_score(
        area=int(W * H * 0.15), bbox=(W // 3, H // 2 - 50, W // 3, H // 2 - 50), W=W, H=H,
    )
    # Both should score similarly — within 0.05.
    assert abs(cropped - inside) < 0.05, f"cropped={cropped:.3f} inside={inside:.3f}"


def test_prompt_job(client, plate_id):
    r = client.post(
        "/jobs/prompt",
        json={"plate_id": plate_id, "points": [{"x": 64.0, "y": 64.0, "label": 1}]},
    )
    assert r.status_code == 200, r.text
    final = _wait(client, r.json()["id"])
    assert final["status"] == "succeeded", final
    assert final["result"]["best"] == "best.png"


def test_matte_from_prompt(client, plate_id):
    r = client.post(
        "/jobs/prompt",
        json={"plate_id": plate_id, "points": [{"x": 64.0, "y": 64.0, "label": 1}]},
    )
    prompt_job = _wait(client, r.json()["id"])
    assert prompt_job["status"] == "succeeded"

    r = client.post(
        "/jobs/matte",
        json={
            "plate_id": plate_id,
            "derive_from_job_id": prompt_job["id"],
            "edge_thickness": 4,
        },
    )
    assert r.status_code == 200, r.text
    final = _wait(client, r.json()["id"])
    assert final["status"] == "succeeded", final
    assert final["result"]["alpha"] == "alpha.png"
