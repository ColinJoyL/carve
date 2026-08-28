from __future__ import annotations

import json
import re
import shutil
import uuid
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import BinaryIO

from carve.config import settings
from carve.storage.index import PlateIndex

# Recognize a frame number in the filename's tail. Tries (in order):
#   name.0042.exr     → frame 42, seq "name"
#   name_0042.png     → frame 42, seq "name"
#   name-0042.jpg     → frame 42, seq "name"
#   name42.png        → frame 42, seq "name" (no separator)
#   shot_1_frame0.jpg → frame 0,  seq "shot_1_frame" (1-digit frame)
# Anything without a numeric tail → no sequence; single still.
#
# Frame numbers can be 1-8 digits. The "1 digit OK" case is needed for
# non-VFX naming (frame0, frame1, …); pure-number filenames like 7.png
# still resolve to seq="" which the empty-seq check below rejects, so
# they end up as stills rather than as a frame in some nameless seq.
_FRAME_RE = re.compile(r"^(?P<seq>.*?)[._-]?(?P<frame>\d{1,8})(?P<ext>\.[A-Za-z0-9]+)?$")


@dataclass
class PlateMeta:
    id: str
    filename: str
    width: int
    height: int
    mime: str
    size_bytes: int
    uploaded_at: float
    # Sequence detection — None if no number found or sequence has only one plate.
    sequence_id: str | None = None
    frame_number: int | None = None
    # SHA-256 of the original file bytes. Used by /upload to dedup re-uploads
    # of the same image (same hash → return existing plate). Optional for
    # backward compat with plates uploaded before this field existed.
    content_hash: str | None = None
    # Project this plate belongs to. Nullable for v2-era plates loaded from
    # disk; the index COALESCES to the Default project on read.
    project_id: str | None = None
    # For formats browsers can't render natively (EXR, HDR), the upload
    # route writes a sidecar PNG and stores its filename here. Workers
    # and the GET /plates/{id} display path use this when present;
    # exports + downloads use `filename` (the original upload).
    preview_filename: str | None = None

    def to_dict(self) -> dict:
        return asdict(self)


def detect_sequence(filename: str) -> tuple[str | None, int | None]:
    """Return (sequence_id, frame_number) parsed from `filename`.

    sequence_id is the part before the frame number, normalized (no trailing
    separator). frame_number is the integer. Returns (None, None) for stills
    without a recognizable numeric tail.
    """
    # Strip extension first so we don't accidentally match the codec name
    stem = Path(filename).stem
    m = _FRAME_RE.match(stem + Path(filename).suffix)
    if not m:
        return None, None
    seq = (m.group("seq") or "").rstrip("._-")
    frame_s = m.group("frame")
    if not seq or not frame_s:
        return None, None
    try:
        frame = int(frame_s)
    except ValueError:
        return None, None
    return seq, frame


class LocalStorage:
    """Filesystem-backed storage. Layout:

        {storage_root}/plates/{plate_id}/{filename}
        {storage_root}/plates/{plate_id}/plate.json     # PlateMeta sidecar
        {storage_root}/jobs/{job_id}.json
        {storage_root}/outputs/{job_id}/...
    """

    def __init__(self, root: Path | None = None) -> None:
        self.root = root or settings.storage_root
        settings.ensure_dirs()
        # Prune dead sidecars before we let the index re-scan them. Cheap if
        # everything is recent; saves a startup spent JSON-parsing 10k stale
        # jobs from months of testing.
        purge_old_jobs(self.root, ttl_days=settings.job_ttl_days)
        # SQLite index lives alongside the JSON sidecars so it can be rebuilt
        # from them at any time if it's deleted or schema-bumped.
        self.index = PlateIndex(self.root / "index.db")
        # Hydrate the index on startup if it looks empty (fresh install) or
        # if the schema was just upgraded. Cheap when the index is already
        # populated because we hold the lock and the body is a NOP.
        if not self.index.list_plates():
            self.index.rebuild_from_disk(self.root)

    def new_plate_id(self) -> str:
        return uuid.uuid4().hex

    def new_job_id(self) -> str:
        return uuid.uuid4().hex

    def plate_dir(self, plate_id: str) -> Path:
        return self.root / "plates" / plate_id

    def output_dir(self, job_id: str) -> Path:
        return self.root / "outputs" / job_id

    def job_path(self, job_id: str) -> Path:
        return self.root / "jobs" / f"{job_id}.json"

    def save_upload(self, plate_id: str, filename: str, src: BinaryIO) -> Path:
        target_dir = self.plate_dir(plate_id)
        target_dir.mkdir(parents=True, exist_ok=True)
        target = target_dir / filename
        with target.open("wb") as out:
            shutil.copyfileobj(src, out)
        return target

    def save_plate_meta(self, meta: PlateMeta) -> None:
        path = self.plate_dir(meta.id) / "plate.json"
        d = meta.to_dict()
        path.write_text(json.dumps(d, indent=2))
        # Mirror into the SQL index so listings pick it up immediately.
        self.index.upsert_plate(d)

    def load_plate_meta(self, plate_id: str) -> PlateMeta | None:
        path = self.plate_dir(plate_id) / "plate.json"
        if not path.exists():
            return None
        d = json.loads(path.read_text())
        return PlateMeta(**d)

    def list_plates(self) -> list[PlateMeta]:
        # Indexed: a single SQLite SELECT in ~1ms regardless of plate count.
        return [PlateMeta(**_compat_plate_row(row)) for row in self.index.list_plates()]

    def delete_plate(self, plate_id: str) -> bool:
        d = self.plate_dir(plate_id)
        if not d.exists():
            return False
        shutil.rmtree(d)
        self.index.delete_plate(plate_id)
        return True

    def plate_file(self, plate_id: str) -> Path:
        """The working image for this plate — what engines decode and what
        the frontend displays. For an EXR upload that's the sidecar PNG
        preview; for everything else it's the upload itself. Use
        `plate_source_file` to retrieve the original hero deliverable."""
        d = self.plate_dir(plate_id)
        if not d.exists():
            raise FileNotFoundError(f"Plate {plate_id} not found")
        meta = self.load_plate_meta(plate_id)
        if meta is not None:
            name = meta.preview_filename or meta.filename
            path = d / name
            if path.exists():
                return path
        # Legacy plates without a meta sidecar: pick the first non-meta file.
        files = sorted(p for p in d.iterdir() if p.name != "plate.json")
        if not files:
            raise FileNotFoundError(f"Plate {plate_id} has no file")
        return files[0]

    def plate_source_file(self, plate_id: str) -> Path:
        """The original upload file, regardless of any sidecar preview.
        Use for downloads, EXR exports, and anywhere the master plate is
        the deliverable."""
        d = self.plate_dir(plate_id)
        if not d.exists():
            raise FileNotFoundError(f"Plate {plate_id} not found")
        meta = self.load_plate_meta(plate_id)
        if meta is not None:
            path = d / meta.filename
            if path.exists():
                return path
        files = sorted(
            p for p in d.iterdir()
            if p.name != "plate.json" and ".preview." not in p.name
        )
        if not files:
            raise FileNotFoundError(f"Plate {plate_id} has no file")
        return files[0]


def purge_old_jobs(storage_root: Path, ttl_days: int) -> tuple[int, int]:
    """Delete job sidecars + output dirs older than `ttl_days`. Returns
    `(jobs_removed, dirs_removed)`. ttl_days == 0 disables the purge.

    Runs at startup. Cheap when there's nothing to delete (stat-only).
    """
    if ttl_days <= 0:
        return (0, 0)
    import logging
    import time

    log = logging.getLogger("carve.storage.purge")
    cutoff = time.time() - ttl_days * 86400
    jobs_dir = storage_root / "jobs"
    outputs_dir = storage_root / "outputs"

    jobs_removed = 0
    if jobs_dir.exists():
        for f in jobs_dir.glob("*.json"):
            try:
                if f.stat().st_mtime < cutoff:
                    f.unlink(missing_ok=True)
                    jobs_removed += 1
            except OSError:
                continue

    dirs_removed = 0
    if outputs_dir.exists():
        for d in outputs_dir.iterdir():
            if not d.is_dir():
                continue
            try:
                if d.stat().st_mtime < cutoff:
                    shutil.rmtree(d, ignore_errors=True)
                    dirs_removed += 1
            except OSError:
                continue

    if jobs_removed or dirs_removed:
        log.info(
            "purged %d job sidecars + %d output dirs older than %d days",
            jobs_removed,
            dirs_removed,
            ttl_days,
        )
    return (jobs_removed, dirs_removed)


def _compat_plate_row(row: dict) -> dict:
    """Index rows are dicts keyed by SQL column names. PlateMeta tolerates
    every field as kwargs, but newer columns we add later won't exist in
    older rows — strip anything PlateMeta doesn't accept."""
    allowed = {
        "id", "filename", "width", "height", "mime", "size_bytes",
        "uploaded_at", "sequence_id", "frame_number", "content_hash",
        "project_id", "preview_filename",
    }
    return {k: v for k, v in row.items() if k in allowed}


storage = LocalStorage()
