#!/usr/bin/env bash
# Provision a fresh Azure H100 VM (Ubuntu 24.04 LTS, NVIDIA drivers + CUDA
# 12.2 pre-installed) to run Carve from scratch. Idempotent — safe to re-run
# on a partially-provisioned box. Run as `azureuser`, NOT as root.
#
# Usage:
#   bash scripts/provision_vm.sh
#
# Assumes:
#   • Azure VM image with the NVIDIA driver baked in (the H100 image we
#     use ships with driver 535.x + CUDA 12.2). nvidia-smi must work.
#   • /data is mounted on a roomy disk (we keep storage + hf_cache + venv
#     there; the OS disk is too small for the 89 GB model cache).
#   • Outbound internet works (we pull from GitHub, HuggingFace, and
#     cloudflared's release page).
#
# When this finishes you should see:
#   • carve-api.service active and serving on 127.0.0.1:8787
#   • carve-tunnel.service active, with a fresh URL in /data/carve/tunnel_url.txt
#   • carve-keepalive.service active

set -euo pipefail

REPO_URL="${REPO_URL:-https://github.com/colinjoylobo/carve.git}"
DATA_ROOT="${DATA_ROOT:-/data}"
APP_DIR="${DATA_ROOT}/carve"
HF_CACHE="${DATA_ROOT}/hf_cache"
UV_CACHE="${DATA_ROOT}/uv_cache"
USER_NAME="${USER:-azureuser}"

log()  { echo "[$(date +%H:%M:%S)] $*"; }
fail() { echo "FAIL: $*" >&2; exit 1; }

[[ "$(id -u)" != "0" ]] || fail "run as a normal user (not root); sudo is invoked where needed"
[[ -d "$DATA_ROOT" ]] || fail "$DATA_ROOT not mounted — attach the data disk first"

# ── 1. system packages ──────────────────────────────────────────────────
log "installing system packages"
sudo apt-get update -qq
sudo apt-get install -y -qq \
    git curl ca-certificates \
    python3 python3-venv python3-pip python3-dev \
    build-essential pkg-config \
    ffmpeg libgl1 libglib2.0-0 \
    sqlite3

# ── 2. cloudflared (for the quick-tunnel) ───────────────────────────────
if ! command -v cloudflared >/dev/null 2>&1; then
    log "installing cloudflared"
    arch=$(dpkg --print-architecture)  # amd64 on H100 boxes
    curl -fsSL -o /tmp/cloudflared.deb \
        "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${arch}.deb"
    sudo dpkg -i /tmp/cloudflared.deb
    rm -f /tmp/cloudflared.deb
fi

# ── 3. clone (or update) the repo into /data/carve ──────────────────────
if [[ -d "$APP_DIR/.git" ]]; then
    log "repo already cloned, pulling latest"
    git -C "$APP_DIR" fetch --quiet
    git -C "$APP_DIR" reset --hard origin/main
elif [[ -d "$APP_DIR" ]] && [[ -n "$(ls -A "$APP_DIR" 2>/dev/null)" ]]; then
    fail "$APP_DIR exists and is non-empty but not a git repo — refuse to clobber"
else
    log "cloning $REPO_URL → $APP_DIR"
    sudo mkdir -p "$APP_DIR"
    sudo chown "$USER_NAME:$USER_NAME" "$APP_DIR"
    git clone --depth 50 "$REPO_URL" "$APP_DIR"
fi

mkdir -p "$APP_DIR/logs" "$APP_DIR/storage" "$HF_CACHE" "$UV_CACHE"

# ── 4. python venv + dependencies ───────────────────────────────────────
if [[ ! -d "$APP_DIR/.venv" ]]; then
    log "creating venv"
    python3 -m venv "$APP_DIR/.venv"
fi
# shellcheck source=/dev/null
source "$APP_DIR/.venv/bin/activate"
pip install --quiet --upgrade pip
if [[ -f "$APP_DIR/uv.lock" ]] && [[ -f "$APP_DIR/pyproject.toml" ]]; then
    log "installing deps via uv (locked)"
    pip install --quiet uv
    cd "$APP_DIR"
    UV_CACHE_DIR="$UV_CACHE" uv sync --frozen
else
    log "installing deps via pip from pyproject.toml"
    pip install --quiet -e "$APP_DIR"
fi
deactivate

# ── 5. systemd units ────────────────────────────────────────────────────
log "installing systemd units"
for unit in carve-api carve-tunnel carve-keepalive; do
    sudo cp "$APP_DIR/scripts/systemd/${unit}.service" "/etc/systemd/system/${unit}.service"
done
sudo chmod +x "$APP_DIR/scripts/systemd/"*.sh
sudo systemctl daemon-reload

# Drop in logrotate so /data/carve/logs/*.log don't grow forever. Without
# this the api.log gets noisy fast (especially before the healthz filter
# landed).
log "installing logrotate config"
sudo cp "$APP_DIR/scripts/systemd/carve.logrotate" "/etc/logrotate.d/carve"

# ── 6. SAM 3 weights (optional; downloaded on first job otherwise) ──────
# The image predictors (SAM 2, ViTMatte, BiRefNet) all lazy-download to
# $HF_CACHE on first job. Don't pre-fetch here to keep provision fast —
# the first /jobs/auto + /jobs/propagate will spend ~30 s pulling weights.
# Set CARVE_PREFETCH=1 if you want them resident before serving traffic.
if [[ "${CARVE_PREFETCH:-0}" = "1" ]]; then
    log "pre-fetching model weights (this can take 5+ minutes)"
    HF_HOME="$HF_CACHE" "$APP_DIR/.venv/bin/python" -c "
from carve.models import sam, vitmatte, birefnet, sam2_video
sam._load_predictor()
vitmatte._load_model()
birefnet._load_model()
sam2_video._load_video_predictor()
print('weights ready')
"
fi

# ── 7. start services ───────────────────────────────────────────────────
log "starting services"
sudo systemctl enable --now carve-api carve-tunnel carve-keepalive

log "waiting for carve-api to come up…"
for _ in $(seq 1 30); do
    if curl -fsS http://127.0.0.1:8787/healthz >/dev/null 2>&1; then
        log "carve-api healthy"
        break
    fi
    sleep 2
done

log "waiting for tunnel URL…"
for _ in $(seq 1 30); do
    if [[ -s "$APP_DIR/tunnel_url.txt" ]]; then
        url=$(<"$APP_DIR/tunnel_url.txt")
        log "tunnel URL: $url"
        break
    fi
    sleep 2
done

echo
echo "── DONE ──────────────────────────────────────────────────────────"
echo "  systemctl status carve-api carve-tunnel carve-keepalive"
echo "  tunnel: $(<"$APP_DIR/tunnel_url.txt")"
echo "  point your Vercel frontend's NEXT_PUBLIC_CARVE_API at the tunnel URL"
echo "──────────────────────────────────────────────────────────────────"
