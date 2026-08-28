"""Tests for the SQLite plate/job index.

The index is the perf-critical replacement for full-directory scans on every
listing. These tests cover correctness (data round-trips, dedup lookup,
sequence grouping, bulk-latest-by-kind) and the disk-rebuild path so a
deleted index always heals on startup.
"""
from __future__ import annotations

import json
import tempfile
import time
from pathlib import Path

import pytest

from carve.storage.index import PlateIndex


@pytest.fixture
def index(tmp_path: Path) -> PlateIndex:
    return PlateIndex(tmp_path / "test.db")


def _plate(idx: str, **kwargs) -> dict:
    base = {
        "id": idx,
        "filename": f"{idx}.jpg",
        "width": 1920,
        "height": 1080,
        "mime": "image/jpeg",
        "size_bytes": 12345,
        "uploaded_at": time.time(),
        "sequence_id": None,
        "frame_number": None,
        "content_hash": None,
    }
    base.update(kwargs)
    return base


def _job(idx: str, plate_id: str, kind: str = "matte", status: str = "succeeded", **kwargs) -> dict:
    base = {
        "id": idx,
        "params": {"plate_id": plate_id},
        "kind": kind,
        "status": status,
        "created_at": time.time(),
        "started_at": None,
        "finished_at": time.time(),
        "error": None,
    }
    base.update(kwargs)
    return base


def test_plate_round_trip(index: PlateIndex) -> None:
    index.upsert_plate(_plate("p1", content_hash="abc"))
    rows = index.list_plates()
    assert len(rows) == 1
    assert rows[0]["id"] == "p1"
    assert rows[0]["content_hash"] == "abc"


def test_plate_upsert_is_idempotent(index: PlateIndex) -> None:
    index.upsert_plate(_plate("p1", filename="v1.jpg"))
    index.upsert_plate(_plate("p1", filename="v2.jpg"))
    rows = index.list_plates()
    assert len(rows) == 1
    assert rows[0]["filename"] == "v2.jpg"


def test_dedup_lookup_skips_sequence_frames(index: PlateIndex) -> None:
    # A sequence frame with the same content hash should not be returned —
    # otherwise re-uploading a still would dedup against a frame mid-sequence.
    index.upsert_plate(_plate("frame1", content_hash="h1", sequence_id="seqA", frame_number=1))
    index.upsert_plate(_plate("still1", content_hash="h1", sequence_id=None))
    found = index.find_plate_by_hash("h1")
    assert found is not None
    assert found["id"] == "still1"


def test_dedup_lookup_returns_oldest(index: PlateIndex) -> None:
    index.upsert_plate(_plate("newer", content_hash="h", uploaded_at=2000.0))
    index.upsert_plate(_plate("older", content_hash="h", uploaded_at=1000.0))
    found = index.find_plate_by_hash("h")
    assert found is not None
    assert found["id"] == "older"


def test_sequences_excludes_singletons(index: PlateIndex) -> None:
    index.upsert_plate(_plate("a1", sequence_id="seqA", frame_number=1))
    index.upsert_plate(_plate("a2", sequence_id="seqA", frame_number=2))
    index.upsert_plate(_plate("b1", sequence_id="seqB", frame_number=1))  # singleton
    seqs = index.list_sequences()
    seq_ids = {s[0] for s in seqs}
    assert seq_ids == {"seqA"}


def test_sequences_returns_frames_in_order(index: PlateIndex) -> None:
    index.upsert_plate(_plate("a3", sequence_id="seqA", frame_number=3))
    index.upsert_plate(_plate("a1", sequence_id="seqA", frame_number=1))
    index.upsert_plate(_plate("a2", sequence_id="seqA", frame_number=2))
    [(sid, frames)] = index.list_sequences()
    assert sid == "seqA"
    assert [f["frame_number"] for f in frames] == [1, 2, 3]


def test_jobs_for_plate_newest_finished_first(index: PlateIndex) -> None:
    # Apply scheduled an Auto first (older created_at), then later a Matte
    # completed. Matte finished_at is newer → should sort first regardless of
    # which was submitted first.
    index.upsert_plate(_plate("p"))
    index.upsert_job(_job("j_auto", "p", kind="auto", created_at=100, finished_at=200))
    index.upsert_job(_job("j_matte", "p", kind="matte", created_at=150, finished_at=300))
    rows = index.jobs_for_plate("p")
    assert [r["id"] for r in rows] == ["j_matte", "j_auto"]


def test_latest_jobs_by_kind_bulk(index: PlateIndex) -> None:
    # 2 plates × multiple kinds; expect the latest finished per (plate, kind).
    index.upsert_plate(_plate("p1"))
    index.upsert_plate(_plate("p2"))
    index.upsert_job(_job("p1_auto_old", "p1", kind="auto", finished_at=100))
    index.upsert_job(_job("p1_auto_new", "p1", kind="auto", finished_at=200))
    index.upsert_job(_job("p1_matte", "p1", kind="matte", finished_at=300))
    index.upsert_job(_job("p2_search", "p2", kind="search", finished_at=400))
    # Failed jobs should not be returned.
    index.upsert_job(_job("p2_failed", "p2", kind="matte", status="failed", finished_at=500))

    result = index.latest_jobs_by_kind(["p1", "p2"])
    assert set(result["p1"].keys()) == {"auto", "matte"}
    assert result["p1"]["auto"]["id"] == "p1_auto_new"
    assert result["p1"]["matte"]["id"] == "p1_matte"
    assert set(result["p2"].keys()) == {"search"}  # failed matte excluded


def test_latest_jobs_by_kind_empty_input(index: PlateIndex) -> None:
    assert index.latest_jobs_by_kind([]) == {}


def test_delete_propagates(index: PlateIndex) -> None:
    index.upsert_plate(_plate("p"))
    index.upsert_job(_job("j", "p"))
    index.delete_plate("p")
    index.delete_job("j")
    assert index.list_plates() == []
    assert index.jobs_for_plate("p") == []


def test_multi_plate_job_is_indexed_per_plate(index: PlateIndex) -> None:
    """Propagate jobs touch many plates at once. jobs_for_plate must find them
    via the job_plate_members table, not the (NULL) plate_id column."""
    index.upsert_plate(_plate("p1"))
    index.upsert_plate(_plate("p2"))
    index.upsert_plate(_plate("p3"))
    # Build a propagate-shaped job with plate_ids (plural) instead of plate_id.
    prop_job = _job("prop1", "", kind="propagate")
    prop_job["params"] = {"plate_ids": ["p1", "p2", "p3"]}
    index.upsert_job(prop_job)

    # Each plate sees the propagate job via its history.
    for pid in ("p1", "p2", "p3"):
        rows = index.jobs_for_plate(pid)
        kinds = [r["kind"] for r in rows]
        assert "propagate" in kinds, f"plate {pid} missing propagate job"

    # And the bulk lookup surfaces it under each plate's 'propagate' slot.
    bulk = index.latest_jobs_by_kind(["p1", "p2", "p3"])
    for pid in ("p1", "p2", "p3"):
        assert "propagate" in bulk[pid]
        assert bulk[pid]["propagate"]["id"] == "prop1"


def test_default_project_is_created_on_ensure(index: PlateIndex) -> None:
    p = index.ensure_default_project()
    assert p["id"] == "default"
    assert p["name"] == "Default"
    # Idempotent: re-calling doesn't duplicate.
    p2 = index.ensure_default_project()
    assert p2["id"] == p["id"]
    assert len(index.list_projects()) == 1


def test_plate_falls_back_to_default_project(index: PlateIndex) -> None:
    index.ensure_default_project()
    # upsert without project_id should still write the row, pinned to Default.
    index.upsert_plate(_plate("p1"))
    rows = index.list_plates()
    assert rows[0]["project_id"] == "default"


def test_list_plates_scoped_by_project(index: PlateIndex) -> None:
    index.ensure_default_project()
    import time as _time
    index.upsert_project({
        "id": "proj_a", "name": "Project A", "description": None,
        "created_at": _time.time(), "updated_at": _time.time(), "frame_rate": 24.0,
    })
    index.upsert_plate(_plate("p_a", project_id="proj_a"))
    index.upsert_plate(_plate("p_default"))  # falls into default

    all_rows = index.list_plates()
    proj_a_rows = index.list_plates(project_id="proj_a")
    default_rows = index.list_plates(project_id="default")
    assert {r["id"] for r in all_rows} == {"p_a", "p_default"}
    assert [r["id"] for r in proj_a_rows] == ["p_a"]
    assert [r["id"] for r in default_rows] == ["p_default"]


def test_list_projects_includes_plate_and_sequence_counts(index: PlateIndex) -> None:
    index.ensure_default_project()
    import time as _time
    index.upsert_project({
        "id": "proj_a", "name": "A", "description": None,
        "created_at": _time.time(), "updated_at": _time.time(), "frame_rate": 24.0,
    })
    index.upsert_plate(_plate("a1", project_id="proj_a", sequence_id="seqA", frame_number=1))
    index.upsert_plate(_plate("a2", project_id="proj_a", sequence_id="seqA", frame_number=2))
    index.upsert_plate(_plate("a3", project_id="proj_a"))  # standalone

    rows = {p["id"]: p for p in index.list_projects()}
    assert rows["proj_a"]["n_plates"] == 3
    # seqA has both frames; counted as 1 sequence.
    assert rows["proj_a"]["n_sequences"] == 1
    # Default project has zero plates in this test.
    assert rows["default"]["n_plates"] == 0
    assert rows["default"]["n_sequences"] == 0


def test_delete_project_moves_plates_to_default(index: PlateIndex) -> None:
    index.ensure_default_project()
    import time as _time
    index.upsert_project({
        "id": "proj_a", "name": "A", "description": None,
        "created_at": _time.time(), "updated_at": _time.time(), "frame_rate": 24.0,
    })
    index.upsert_plate(_plate("a1", project_id="proj_a"))
    index.upsert_plate(_plate("a2", project_id="proj_a"))

    moved = index.delete_project("proj_a", reassign_to="default")
    assert moved == 2
    assert index.get_project("proj_a") is None
    # Both plates landed in Default.
    assert {r["project_id"] for r in index.list_plates()} == {"default"}


def test_default_project_cannot_be_deleted(index: PlateIndex) -> None:
    index.ensure_default_project()
    try:
        index.delete_project("default")
    except ValueError as e:
        assert "Default" in str(e) or "default" in str(e)
        return
    raise AssertionError("Default project deletion should have raised")


def test_dedup_lookup_is_project_scoped(index: PlateIndex) -> None:
    index.ensure_default_project()
    import time as _time
    index.upsert_project({
        "id": "proj_a", "name": "A", "description": None,
        "created_at": _time.time(), "updated_at": _time.time(), "frame_rate": 24.0,
    })
    # Same hash in two projects — should NOT collapse.
    index.upsert_plate(_plate("a1", project_id="proj_a", content_hash="h"))
    index.upsert_plate(_plate("d1", project_id="default", content_hash="h"))

    in_a = index.find_plate_by_hash("h", project_id="proj_a")
    in_default = index.find_plate_by_hash("h", project_id="default")
    assert in_a is not None and in_a["id"] == "a1"
    assert in_default is not None and in_default["id"] == "d1"


def test_multi_plate_job_membership_clears_on_delete(index: PlateIndex) -> None:
    index.upsert_plate(_plate("p1"))
    index.upsert_plate(_plate("p2"))
    prop_job = _job("prop", "", kind="propagate")
    prop_job["params"] = {"plate_ids": ["p1", "p2"]}
    index.upsert_job(prop_job)
    index.delete_job("prop")
    # Both plates' histories should no longer include this job.
    assert index.jobs_for_plate("p1") == []
    assert index.jobs_for_plate("p2") == []


def test_rebuild_from_disk(tmp_path: Path) -> None:
    """Deleting the index file should never lose data — startup re-scans
    plate.json sidecars and {job_id}.json files to repopulate."""
    storage_root = tmp_path / "storage"
    (storage_root / "plates" / "abc").mkdir(parents=True)
    (storage_root / "jobs").mkdir(parents=True)
    (storage_root / "plates" / "abc" / "plate.json").write_text(
        json.dumps(_plate("abc", content_hash="h1"))
    )
    (storage_root / "jobs" / "job1.json").write_text(
        json.dumps(_job("job1", "abc", kind="auto"))
    )

    idx = PlateIndex(tmp_path / "rebuild.db")
    n_plates, n_jobs = idx.rebuild_from_disk(storage_root)
    assert (n_plates, n_jobs) == (1, 1)
    plates = idx.list_plates()
    assert plates[0]["id"] == "abc"
    assert plates[0]["content_hash"] == "h1"
    jobs = idx.jobs_for_plate("abc")
    assert len(jobs) == 1 and jobs[0]["kind"] == "auto"


def test_rebuild_is_idempotent(tmp_path: Path) -> None:
    storage_root = tmp_path / "storage"
    (storage_root / "plates" / "abc").mkdir(parents=True)
    (storage_root / "plates" / "abc" / "plate.json").write_text(
        json.dumps(_plate("abc"))
    )

    idx = PlateIndex(tmp_path / "rebuild.db")
    idx.rebuild_from_disk(storage_root)
    idx.rebuild_from_disk(storage_root)
    idx.rebuild_from_disk(storage_root)
    assert len(idx.list_plates()) == 1


def test_corrupt_plate_json_is_skipped(tmp_path: Path) -> None:
    """A garbage plate.json on disk should not abort the whole rebuild —
    we log + skip and keep going so one bad file doesn't take down the index."""
    storage_root = tmp_path / "storage"
    (storage_root / "plates" / "good").mkdir(parents=True)
    (storage_root / "plates" / "good" / "plate.json").write_text(
        json.dumps(_plate("good"))
    )
    (storage_root / "plates" / "bad").mkdir(parents=True)
    (storage_root / "plates" / "bad" / "plate.json").write_text("{not json")
    (storage_root / "jobs").mkdir(parents=True)

    idx = PlateIndex(tmp_path / "rebuild.db")
    n_plates, _ = idx.rebuild_from_disk(storage_root)
    assert n_plates == 1
    assert idx.list_plates()[0]["id"] == "good"
