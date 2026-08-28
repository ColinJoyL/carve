"""SQLite-backed index for plates and jobs.

The on-disk source of truth is still the per-plate `plate.json` sidecar and the
per-job `{job_id}.json` file. This module maintains a thin SQLite index over
that data so the API doesn't have to iterdir + parse JSON on every listing.

Why stdlib `sqlite3` instead of SQLAlchemy / aiosqlite:
  * Single writer (the in-process job runner), zero contention.
  * Queries return in <1 ms even with thousands of rows.
  * Result payloads stay in JSON, so the index schema is intentionally narrow.
  * One stdlib dep instead of three (SQLAlchemy + aiosqlite + Alembic).

WAL + synchronous=NORMAL give us good crash safety with great read throughput
under our access pattern (many readers, occasional writer).

The index is *rebuildable from disk*. If the SQLite file is deleted, the next
process startup re-scans `plates/` and `jobs/` and repopulates. This means
the index can never get permanently out of sync.
"""
from __future__ import annotations

import json
import logging
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any

log = logging.getLogger("carve.index")

# Bump this when the schema changes — _open() will drop + recreate.
#   v2: added job_plate_members for many-plate jobs (propagate).
#   v3: added projects table + plates.project_id (nullable). Existing rows
#       get migrated into a "Default" project at startup, see rebuild_from_disk.
#   v4: added plates.preview_filename for EXR sidecar previews.
_SCHEMA_VERSION = 4

_SCHEMA = """
-- Note: schema_version is created separately in _open() *before* this
-- script runs, so the version check can happen on stale DBs without
-- tripping over column-doesn't-exist errors in the index DDL below.

-- Top-level container — the new (v3) organising layer. A plate / sequence
-- always belongs to exactly one project. When the schema is upgraded from
-- v2 we create a "Default" project and reassign every existing plate to it
-- so old data stays reachable.
CREATE TABLE IF NOT EXISTS projects (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    description TEXT,
    created_at  REAL NOT NULL,
    updated_at  REAL NOT NULL,
    frame_rate  REAL DEFAULT 24.0
);
CREATE INDEX IF NOT EXISTS projects_updated_at ON projects(updated_at DESC);

CREATE TABLE IF NOT EXISTS plates (
    id              TEXT PRIMARY KEY,
    project_id      TEXT,
    filename        TEXT NOT NULL,
    width           INTEGER NOT NULL,
    height          INTEGER NOT NULL,
    mime            TEXT NOT NULL,
    size_bytes      INTEGER NOT NULL,
    uploaded_at     REAL NOT NULL,
    sequence_id     TEXT,
    frame_number    INTEGER,
    content_hash    TEXT,
    preview_filename TEXT
);
CREATE INDEX IF NOT EXISTS plates_project_id ON plates(project_id);
CREATE INDEX IF NOT EXISTS plates_sequence_id ON plates(sequence_id);
CREATE INDEX IF NOT EXISTS plates_content_hash ON plates(content_hash) WHERE content_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS plates_uploaded_at ON plates(uploaded_at);

CREATE TABLE IF NOT EXISTS jobs (
    id            TEXT PRIMARY KEY,
    plate_id      TEXT,
    kind          TEXT NOT NULL,
    status        TEXT NOT NULL,
    created_at    REAL NOT NULL,
    started_at    REAL,
    finished_at   REAL,
    error         TEXT
);
CREATE INDEX IF NOT EXISTS jobs_plate_kind_finished ON jobs(plate_id, kind, finished_at DESC);
CREATE INDEX IF NOT EXISTS jobs_status ON jobs(status);

-- Many-to-many between jobs and plates, for kinds that operate on multiple
-- plates at once (currently "propagate"). The jobs.plate_id column above
-- only fits 1:1 jobs; this table closes that gap.
CREATE TABLE IF NOT EXISTS job_plate_members (
    job_id   TEXT NOT NULL,
    plate_id TEXT NOT NULL,
    PRIMARY KEY (job_id, plate_id)
);
CREATE INDEX IF NOT EXISTS job_plate_members_plate ON job_plate_members(plate_id);
"""


class PlateIndex:
    def __init__(self, db_path: Path) -> None:
        self.db_path = db_path
        # Concurrent reads from API request handlers (each FastAPI worker thread)
        # share a single connection guarded by this lock. sqlite3 is happy with
        # this pattern as long as we serialize writes — which we do.
        self._lock = threading.RLock()
        db_path.parent.mkdir(parents=True, exist_ok=True)
        self._conn = self._open()

    def _open(self) -> sqlite3.Connection:
        conn = sqlite3.connect(
            self.db_path,
            check_same_thread=False,
            isolation_level=None,  # autocommit; we do explicit BEGIN as needed
        )
        conn.row_factory = sqlite3.Row
        # WAL + NORMAL: durable across crash, ~10x faster than DELETE/FULL.
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA synchronous=NORMAL")
        conn.execute("PRAGMA foreign_keys=ON")

        # Make sure the version table exists *before* we look at it, but
        # don't apply the rest of the schema yet — that would touch tables
        # using columns the existing on-disk version may not have, and the
        # index-creation lines would die ("no such column: project_id").
        conn.execute(
            "CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY)"
        )
        row = conn.execute("SELECT version FROM schema_version LIMIT 1").fetchone()
        current = row[0] if row else None

        if current is not None and current != _SCHEMA_VERSION:
            # Out-of-date DB. Drop the old data tables before applying the new
            # schema so the new column/index DDL has clean ground. We can
            # afford this because the index is rebuildable from disk in
            # rebuild_from_disk().
            log.warning("Index schema %s != expected %s, recreating", current, _SCHEMA_VERSION)
            conn.executescript(
                "DROP TABLE IF EXISTS projects;"
                "DROP TABLE IF EXISTS plates;"
                "DROP TABLE IF EXISTS jobs;"
                "DROP TABLE IF EXISTS job_plate_members;"
            )

        # Apply the current schema. CREATE IF NOT EXISTS is the right tool —
        # for a fresh DB it creates everything; for an up-to-date DB it's
        # a no-op; for an out-of-date DB we already dropped above.
        conn.executescript(_SCHEMA)

        if current != _SCHEMA_VERSION:
            conn.execute("DELETE FROM schema_version")
            conn.execute("INSERT INTO schema_version(version) VALUES (?)", (_SCHEMA_VERSION,))
        return conn

    # ─── project ops ──────────────────────────────────────────────────────

    DEFAULT_PROJECT_ID = "default"
    DEFAULT_PROJECT_NAME = "Default"

    def ensure_default_project(self) -> dict[str, Any]:
        """Create the Default project if it doesn't exist. Returns the row.

        Called from rebuild_from_disk and any time a write needs a fallback
        project_id (e.g. an upload without project_id specified).
        """
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM projects WHERE id = ?", (self.DEFAULT_PROJECT_ID,)
            ).fetchone()
            if row:
                return dict(row)
            now = time.time()
            self._conn.execute(
                """
                INSERT INTO projects(id, name, description, created_at, updated_at, frame_rate)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                (
                    self.DEFAULT_PROJECT_ID,
                    self.DEFAULT_PROJECT_NAME,
                    "Auto-created for plates that don't belong to a named project.",
                    now,
                    now,
                    24.0,
                ),
            )
            row = self._conn.execute(
                "SELECT * FROM projects WHERE id = ?", (self.DEFAULT_PROJECT_ID,)
            ).fetchone()
            return dict(row)

    def upsert_project(self, project: dict[str, Any]) -> None:
        with self._lock:
            self._conn.execute(
                """
                INSERT INTO projects(id, name, description, created_at, updated_at, frame_rate)
                VALUES (:id, :name, :description, :created_at, :updated_at, :frame_rate)
                ON CONFLICT(id) DO UPDATE SET
                    name = excluded.name,
                    description = excluded.description,
                    updated_at = excluded.updated_at,
                    frame_rate = excluded.frame_rate
                """,
                {
                    "id": project["id"],
                    "name": project["name"],
                    "description": project.get("description"),
                    "created_at": project.get("created_at") or time.time(),
                    "updated_at": project.get("updated_at") or time.time(),
                    "frame_rate": project.get("frame_rate") or 24.0,
                },
            )

    def list_projects(self) -> list[dict[str, Any]]:
        """All projects, newest-touched first. Joins per-project plate counts
        so the list page can show "12 plates · 3 sequences" inline without
        an N+1."""
        with self._lock:
            cur = self._conn.execute(
                """
                SELECT
                    p.*,
                    COALESCE(c.n_plates, 0) AS n_plates,
                    COALESCE(c.n_sequences, 0) AS n_sequences
                FROM projects p
                LEFT JOIN (
                    SELECT
                        project_id,
                        COUNT(*) AS n_plates,
                        COUNT(DISTINCT CASE
                            WHEN sequence_id IS NOT NULL AND frame_number IS NOT NULL
                            THEN sequence_id
                        END) AS n_sequences
                    FROM plates
                    GROUP BY project_id
                ) c ON c.project_id = p.id
                ORDER BY p.updated_at DESC
                """
            )
            return [dict(r) for r in cur.fetchall()]

    def get_project(self, project_id: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM projects WHERE id = ?", (project_id,)
            ).fetchone()
            return dict(row) if row else None

    def delete_project(self, project_id: str, *, reassign_to: str | None = None) -> int:
        """Remove a project. Plates inside are either reassigned (default) or
        their project_id is set to NULL. Returns the number of plates touched.
        """
        if project_id == self.DEFAULT_PROJECT_ID:
            raise ValueError("cannot delete the Default project")
        with self._lock:
            n = self._conn.execute(
                "UPDATE plates SET project_id = ? WHERE project_id = ?",
                (reassign_to, project_id),
            ).rowcount
            self._conn.execute("DELETE FROM projects WHERE id = ?", (project_id,))
            return n

    def touch_project(self, project_id: str) -> None:
        """Bump updated_at so the project sorts to the top of the list."""
        with self._lock:
            self._conn.execute(
                "UPDATE projects SET updated_at = ? WHERE id = ?",
                (time.time(), project_id),
            )

    # ─── plate ops ────────────────────────────────────────────────────────

    def upsert_plate(self, meta: dict[str, Any]) -> None:
        with self._lock:
            self._conn.execute(
                """
                INSERT INTO plates(id, project_id, filename, width, height, mime, size_bytes,
                                   uploaded_at, sequence_id, frame_number, content_hash,
                                   preview_filename)
                VALUES (:id, :project_id, :filename, :width, :height, :mime, :size_bytes,
                        :uploaded_at, :sequence_id, :frame_number, :content_hash,
                        :preview_filename)
                ON CONFLICT(id) DO UPDATE SET
                    project_id = excluded.project_id,
                    filename = excluded.filename,
                    width = excluded.width,
                    height = excluded.height,
                    mime = excluded.mime,
                    size_bytes = excluded.size_bytes,
                    uploaded_at = excluded.uploaded_at,
                    sequence_id = excluded.sequence_id,
                    frame_number = excluded.frame_number,
                    content_hash = excluded.content_hash,
                    preview_filename = excluded.preview_filename
                """,
                {
                    "id": meta["id"],
                    "project_id": meta.get("project_id") or self.DEFAULT_PROJECT_ID,
                    "filename": meta["filename"],
                    "width": meta["width"],
                    "height": meta["height"],
                    "mime": meta["mime"],
                    "size_bytes": meta["size_bytes"],
                    "uploaded_at": meta["uploaded_at"],
                    "sequence_id": meta.get("sequence_id"),
                    "frame_number": meta.get("frame_number"),
                    "content_hash": meta.get("content_hash"),
                    "preview_filename": meta.get("preview_filename"),
                },
            )

    def delete_plate(self, plate_id: str) -> None:
        with self._lock:
            self._conn.execute("DELETE FROM plates WHERE id = ?", (plate_id,))

    def list_plates(self, project_id: str | None = None) -> list[dict[str, Any]]:
        """Plates ordered by upload time. Pass project_id to scope to a single
        project; pass None to get every plate across every project (used by
        the legacy /plates endpoint + the disk rebuild)."""
        with self._lock:
            if project_id is None:
                cur = self._conn.execute(
                    "SELECT * FROM plates ORDER BY uploaded_at ASC"
                )
            else:
                cur = self._conn.execute(
                    "SELECT * FROM plates WHERE project_id = ? ORDER BY uploaded_at ASC",
                    (project_id,),
                )
            return [dict(row) for row in cur.fetchall()]

    def plates_in_sequence(
        self,
        sequence_id: str,
        project_id: str | None = None,
    ) -> list[dict[str, Any]]:
        """All plates with this sequence_id, optionally scoped to a project.

        sequence_id isn't globally unique — the same stem can live in
        multiple projects (a deliberate v3 choice). Callers that have
        project context should pass project_id; otherwise the union
        across projects comes back, which is what every consumer
        historically assumed but which breaks cross-frame counts and
        export numbering when stems collide.
        """
        with self._lock:
            if project_id is None:
                cur = self._conn.execute(
                    """
                    SELECT * FROM plates
                    WHERE sequence_id = ? AND frame_number IS NOT NULL
                    ORDER BY frame_number ASC
                    """,
                    (sequence_id,),
                )
            else:
                cur = self._conn.execute(
                    """
                    SELECT * FROM plates
                    WHERE sequence_id = ?
                      AND frame_number IS NOT NULL
                      AND project_id = ?
                    ORDER BY frame_number ASC
                    """,
                    (sequence_id, project_id),
                )
            return [dict(row) for row in cur.fetchall()]

    def find_plate_in_sequence_by_hash(
        self,
        content_hash: str,
        sequence_id: str,
        project_id: str,
    ) -> dict[str, Any] | None:
        """Return an existing plate inside (project_id, sequence_id) whose
        bytes match `content_hash`, if any.

        Used by /upload to dedup accidental same-file-twice drops within a
        sequence — drop sample_02.jpg, then drop it again by mistake → the
        second upload returns the first plate instead of creating frame N+1
        with identical pixels. A legit static-plate sequence (same plate
        intentionally duplicated as 100 frames) can't trigger this in the
        first place: the artist drops 100 differently-named files and each
        has its own hash.
        """
        with self._lock:
            row = self._conn.execute(
                """
                SELECT * FROM plates
                WHERE content_hash = ?
                  AND sequence_id = ?
                  AND project_id = ?
                ORDER BY uploaded_at ASC LIMIT 1
                """,
                (content_hash, sequence_id, project_id),
            ).fetchone()
            return dict(row) if row else None

    def find_plate_by_hash(
        self, content_hash: str, project_id: str | None = None,
    ) -> dict[str, Any] | None:
        """Return the oldest standalone plate with the given content hash, if any.

        Standalone-only is enforced here so a sequence frame's bytes can't dedup
        against an unrelated still upload. project_id constrains dedup to a
        single project so an image uploaded into two different projects creates
        two plates — artists expect their work to be project-scoped.
        """
        with self._lock:
            if project_id is None:
                row = self._conn.execute(
                    """
                    SELECT * FROM plates
                    WHERE content_hash = ? AND sequence_id IS NULL
                    ORDER BY uploaded_at ASC LIMIT 1
                    """,
                    (content_hash,),
                ).fetchone()
            else:
                row = self._conn.execute(
                    """
                    SELECT * FROM plates
                    WHERE content_hash = ? AND sequence_id IS NULL AND project_id = ?
                    ORDER BY uploaded_at ASC LIMIT 1
                    """,
                    (content_hash, project_id),
                ).fetchone()
            return dict(row) if row else None

    def list_sequences(
        self, project_id: str | None = None,
    ) -> list[tuple[str, list[dict[str, Any]]]]:
        """Return [(sequence_id, [plate rows in frame order]), …] for every
        sequence that has ≥2 frames. project_id scopes to a single project."""
        with self._lock:
            if project_id is None:
                cur = self._conn.execute(
                    """
                    SELECT * FROM plates
                    WHERE sequence_id IS NOT NULL AND frame_number IS NOT NULL
                    ORDER BY sequence_id, frame_number
                    """
                )
            else:
                cur = self._conn.execute(
                    """
                    SELECT * FROM plates
                    WHERE sequence_id IS NOT NULL AND frame_number IS NOT NULL
                      AND project_id = ?
                    ORDER BY sequence_id, frame_number
                    """,
                    (project_id,),
                )
            rows = [dict(r) for r in cur.fetchall()]
        groups: dict[str, list[dict[str, Any]]] = {}
        for r in rows:
            groups.setdefault(r["sequence_id"], []).append(r)
        # Return every group with a sequence_id, including singletons. A
        # single-frame sequence is an intentionally-started sequence
        # awaiting more frames — hiding it leaves the user with an upload
        # that vanished from the UI. The rail surfaces "1 frame" + the
        # per-row "+ Add frames" button so they can extend it.
        return list(groups.items())

    # ─── job ops ──────────────────────────────────────────────────────────

    def upsert_job(self, job: dict[str, Any]) -> None:
        params = job.get("params") or {}
        # Single-plate jobs (auto, prompt, search, matte) carry plate_id;
        # multi-plate jobs (propagate) carry plate_ids. Index both so
        # jobs_for_plate finds the job either way.
        plate_id = params.get("plate_id")
        plate_ids = params.get("plate_ids") or []
        with self._lock:
            self._conn.execute(
                """
                INSERT INTO jobs(id, plate_id, kind, status, created_at, started_at, finished_at, error)
                VALUES (:id, :plate_id, :kind, :status, :created_at, :started_at, :finished_at, :error)
                ON CONFLICT(id) DO UPDATE SET
                    plate_id = excluded.plate_id,
                    kind = excluded.kind,
                    status = excluded.status,
                    started_at = excluded.started_at,
                    finished_at = excluded.finished_at,
                    error = excluded.error
                """,
                {
                    "id": job["id"],
                    "plate_id": plate_id,
                    "kind": job["kind"],
                    "status": job["status"],
                    "created_at": job.get("created_at") or time.time(),
                    "started_at": job.get("started_at"),
                    "finished_at": job.get("finished_at"),
                    "error": job.get("error"),
                },
            )
            if plate_ids:
                # Refresh the many-to-many membership. Rewriting the rows on
                # every upsert keeps the table in sync if plate_ids ever
                # changes mid-job (it doesn't today, but cheap insurance).
                self._conn.execute(
                    "DELETE FROM job_plate_members WHERE job_id = ?", (job["id"],)
                )
                self._conn.executemany(
                    "INSERT INTO job_plate_members(job_id, plate_id) VALUES (?, ?)",
                    [(job["id"], pid) for pid in plate_ids],
                )

    def delete_job(self, job_id: str) -> None:
        with self._lock:
            self._conn.execute("DELETE FROM job_plate_members WHERE job_id = ?", (job_id,))
            self._conn.execute("DELETE FROM jobs WHERE id = ?", (job_id,))

    def jobs_by_kind_for_plates(
        self,
        plate_ids: list[str],
        kind: str,
        status: str | None = "succeeded",
    ) -> list[dict[str, Any]]:
        """Every job of `kind` for any plate in `plate_ids`, filtered by status
        if given. Used by the bulk delete-by-kind path so the UI can wipe an
        entire layer (latest + history) in one call instead of peeling off
        one job per click.
        """
        if not plate_ids:
            return []
        marks = ",".join("?" for _ in plate_ids)
        # Same UNION pattern as latest_jobs_by_kind: a job can be associated
        # with a plate either directly (jobs.plate_id) or via the membership
        # table (propagate jobs touch many plates), so we have to look both.
        sql_parts = [
            f"""
            SELECT DISTINCT j.* FROM jobs j
            LEFT JOIN job_plate_members m ON m.job_id = j.id
            WHERE (j.plate_id IN ({marks}) OR m.plate_id IN ({marks}))
              AND j.kind = ?
            """
        ]
        params: list[Any] = [*plate_ids, *plate_ids, kind]
        if status is not None:
            sql_parts.append(" AND j.status = ?")
            params.append(status)
        sql_parts.append(" ORDER BY COALESCE(j.finished_at, j.created_at) DESC")
        sql = "".join(sql_parts)
        with self._lock:
            cur = self._conn.execute(sql, params)
            return [dict(row) for row in cur.fetchall()]

    def jobs_for_plate(self, plate_id: str) -> list[dict[str, Any]]:
        # Union of single-plate matches (jobs.plate_id) and multi-plate
        # member matches (job_plate_members). DISTINCT collapses any job that
        # shows up via both paths (defensive — shouldn't happen).
        with self._lock:
            cur = self._conn.execute(
                """
                SELECT DISTINCT j.* FROM jobs j
                LEFT JOIN job_plate_members m ON m.job_id = j.id
                WHERE j.plate_id = ? OR m.plate_id = ?
                ORDER BY COALESCE(j.finished_at, j.created_at) DESC
                """,
                (plate_id, plate_id),
            )
            return [dict(row) for row in cur.fetchall()]

    def latest_jobs_by_kind(
        self, plate_ids: list[str], status: str = "succeeded"
    ) -> dict[str, dict[str, dict[str, Any]]]:
        """Bulk lookup: {plate_id → {kind → job row}} for the latest successful
        job of each kind per plate.

        Eliminates the N+1 fanout the sequence page used to do.
        """
        if not plate_ids:
            return {}
        # SQLite needs literal placeholders, not arrays.
        marks = ",".join("?" for _ in plate_ids)
        # Window: rank jobs per (plate_id, kind) by finished_at desc, take
        # rank=1. The inner UNION pulls jobs from both the direct plate_id
        # column and the job_plate_members membership table so propagate
        # jobs surface alongside per-plate jobs.
        sql = f"""
            WITH per_plate AS (
                SELECT j.*, j.plate_id AS member_plate
                FROM jobs j
                WHERE j.plate_id IN ({marks}) AND j.status = ?
                UNION ALL
                SELECT j.*, m.plate_id AS member_plate
                FROM jobs j
                JOIN job_plate_members m ON m.job_id = j.id
                WHERE m.plate_id IN ({marks}) AND j.status = ?
            ),
            ranked AS (
                SELECT *,
                       ROW_NUMBER() OVER (
                           PARTITION BY member_plate, kind
                           ORDER BY COALESCE(finished_at, created_at) DESC
                       ) AS rn
                FROM per_plate
            )
            SELECT * FROM ranked WHERE rn = 1
        """
        out: dict[str, dict[str, dict[str, Any]]] = {pid: {} for pid in plate_ids}
        with self._lock:
            cur = self._conn.execute(sql, (*plate_ids, status, *plate_ids, status))
            for row in cur.fetchall():
                d = dict(row)
                rn = d.pop("rn", None)
                member_plate = d.pop("member_plate", None)
                _ = rn  # explicit unused
                if member_plate is None:
                    continue
                out[member_plate][d["kind"]] = d
        return out

    # ─── bulk rebuild ─────────────────────────────────────────────────────

    def rebuild_from_disk(self, storage_root: Path) -> tuple[int, int]:
        """Re-scan plates/ and jobs/ on disk and reindex everything.

        Idempotent; safe to run on startup. Returns (plate_count, job_count).
        """
        plates_dir = storage_root / "plates"
        jobs_dir = storage_root / "jobs"

        plate_count = 0
        job_count = 0
        with self._lock:
            self._conn.execute("BEGIN")
            try:
                self._conn.execute("DELETE FROM plates")
                self._conn.execute("DELETE FROM jobs")

                # Default project is the v3-migration fallback. Always ensure
                # it exists before scanning plates so upsert_plate's COALESCE
                # to DEFAULT_PROJECT_ID resolves to a real row.
                self.ensure_default_project()

                if plates_dir.exists():
                    for sub in plates_dir.iterdir():
                        if not sub.is_dir():
                            continue
                        meta_path = sub / "plate.json"
                        if not meta_path.exists():
                            continue
                        try:
                            meta = json.loads(meta_path.read_text())
                        except (OSError, json.JSONDecodeError) as e:
                            log.warning("skipping plate %s: %s", sub.name, e)
                            continue
                        # Plates uploaded before v3 don't have project_id in
                        # their sidecar; upsert_plate's COALESCE pins them
                        # to Default. No need to touch the sidecar here —
                        # the next save_plate_meta will write project_id.
                        self.upsert_plate(meta)
                        plate_count += 1

                if jobs_dir.exists():
                    for f in jobs_dir.glob("*.json"):
                        try:
                            j = json.loads(f.read_text())
                        except (OSError, json.JSONDecodeError) as e:
                            log.warning("skipping job %s: %s", f.name, e)
                            continue
                        self.upsert_job(j)
                        job_count += 1

                self._conn.execute("COMMIT")
            except Exception:
                self._conn.execute("ROLLBACK")
                raise
        log.info("Index rebuilt from disk: %d plates, %d jobs", plate_count, job_count)
        return plate_count, job_count

    def close(self) -> None:
        with self._lock:
            self._conn.close()
