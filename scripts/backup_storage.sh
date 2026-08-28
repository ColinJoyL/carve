#!/usr/bin/env bash
# Snapshot /data/carve/storage to a configurable destination. The storage
# tree holds the only data the repo can't recreate:
#
#   storage/index.db            — plate + sequence + job metadata (SQLite)
#   storage/index.db-wal    — WAL journal (transactions in flight)
#   storage/index.db-shm    — shared-memory state for WAL
#   storage/plates/<plate_id>/  — original uploaded plate bytes + sidecar
#   storage/jobs/<job_id>.json  — job records (status, params, error)
#   storage/outputs/<job_id>/   — Auto layers, mattes, propagated masks
#   storage/batches/<id>.json   — batch records
#   storage/applies/<id>.json   — sequence-apply records
#
# Model weights (HF cache) and the venv are NOT backed up — those rebuild
# from the network in minutes. Only this tree is irreplaceable.
#
# WAL safety: we run an `.backup` via sqlite3 first so the snapshot is
# consistent even if writes are in flight. Plate / output files are then
# rsynced — they're append-only at the file level so a concurrent write
# can't corrupt what's already on disk.
#
# Usage:
#   bash scripts/backup_storage.sh                          # → ~/carve-backups/<timestamp>/
#   DEST=/mnt/backup/carve bash scripts/backup_storage.sh   # custom destination
#   DEST=s3://my-bucket/carve bash scripts/backup_storage.sh # s3 (needs aws cli)
#
# Schedule with cron:
#   0 */6 * * * bash /data/carve/scripts/backup_storage.sh >>/data/carve/logs/backup.log 2>&1

set -euo pipefail

SRC="${SRC:-/data/carve/storage}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
DEFAULT_DEST="${HOME}/carve-backups/${STAMP}"
DEST="${DEST:-$DEFAULT_DEST}"

log() { echo "[$(date +%H:%M:%S)] $*"; }
fail() { echo "FAIL: $*" >&2; exit 1; }

[[ -d "$SRC" ]] || fail "$SRC missing — nothing to back up"

# ── 1. WAL-safe sqlite snapshot ─────────────────────────────────────────
# `sqlite3 source ".backup target"` walks the connection lock correctly
# even if uvicorn is writing concurrently. The output is a single
# consistent .db file (no separate WAL/SHM needed).
SQLITE_SRC="$SRC/index.db"
SQLITE_TMP="$(mktemp -t carve-index.XXXXXX.db)"
trap 'rm -f "$SQLITE_TMP"' EXIT

if [[ -f "$SQLITE_SRC" ]]; then
    log "snapshotting sqlite index (WAL-safe)"
    sqlite3 "$SQLITE_SRC" ".backup '$SQLITE_TMP'"
else
    log "no sqlite index found — backing up files only"
fi

# ── 2. dispatch by DEST scheme ──────────────────────────────────────────
case "$DEST" in
    s3://*)
        command -v aws >/dev/null || fail "aws cli required for s3:// destinations"
        log "syncing to $DEST (S3)"
        if [[ -f "$SQLITE_TMP" ]]; then
            aws s3 cp "$SQLITE_TMP" "${DEST%/}/index.db" --only-show-errors
        fi
        # rsync-via-s3-sync: --delete makes the remote mirror local exactly,
        # which means a deleted plate locally is also gone in the backup.
        # If you want history, point each run at a timestamped DEST.
        aws s3 sync "$SRC/plates"  "${DEST%/}/plates"  --only-show-errors --exclude "index.db*"
        aws s3 sync "$SRC/jobs"    "${DEST%/}/jobs"    --only-show-errors
        aws s3 sync "$SRC/outputs" "${DEST%/}/outputs" --only-show-errors
        aws s3 sync "$SRC/batches" "${DEST%/}/batches" --only-show-errors 2>/dev/null || true
        aws s3 sync "$SRC/applies" "${DEST%/}/applies" --only-show-errors 2>/dev/null || true
        ;;
    *)
        mkdir -p "$DEST"
        log "rsyncing to $DEST"
        if [[ -f "$SQLITE_TMP" ]]; then
            cp "$SQLITE_TMP" "$DEST/index.db"
        fi
        # Exclude the live sqlite files (we already snapshotted them above).
        rsync -a --delete \
            --exclude "index.db" --exclude "index.db-wal" --exclude "index.db-shm" \
            "$SRC/" "$DEST/"
        ;;
esac

# ── 3. write a tiny manifest for sanity ─────────────────────────────────
MANIFEST="$(mktemp -t carve-manifest.XXXXXX.json)"
cat > "$MANIFEST" <<EOF
{
  "snapshot_taken_utc": "$STAMP",
  "source": "$SRC",
  "destination": "$DEST",
  "host": "$(hostname)",
  "carve_commit": "$(git -C "$(dirname "$0")/.." rev-parse HEAD 2>/dev/null || echo unknown)"
}
EOF
case "$DEST" in
    s3://*) aws s3 cp "$MANIFEST" "${DEST%/}/MANIFEST.json" --only-show-errors ;;
    *)      cp "$MANIFEST" "$DEST/MANIFEST.json" ;;
esac
rm -f "$MANIFEST"

log "done · destination: $DEST"
