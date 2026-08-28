#!/usr/bin/env bash
# Start uvicorn + cloudflared on the GPU host, leaving them running after ssh disconnects.
# Idempotent: kills prior instances first.

set -e
cd /data/carve

pkill -f 'uvicorn carve.api.main' 2>/dev/null || true
pkill -f 'cloudflared.*8787'          2>/dev/null || true
sleep 1

setsid bash -c '
  HF_HOME=/data/hf_cache PYTHONPATH=backend \
  /data/carve/.venv/bin/uvicorn carve.api.main:app \
      --host 127.0.0.1 --port 8787 \
      >> /data/carve/uvicorn.log 2>&1
' </dev/null >/dev/null 2>&1 &

sleep 3
curl -fsS http://127.0.0.1:8787/healthz && echo
echo "uvicorn pid: $(pgrep -f 'uvicorn carve.api.main')"

setsid cloudflared tunnel --url http://localhost:8787 --no-autoupdate \
    >> /data/carve/cloudflared.log 2>&1 </dev/null &

# Wait for the tunnel URL to appear
for i in $(seq 1 30); do
  url=$(grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' /data/carve/cloudflared.log | head -1 || true)
  if [ -n "$url" ]; then
    echo "tunnel: $url"
    break
  fi
  sleep 1
done
echo "cloudflared pid: $(pgrep -f 'cloudflared.*8787')"
