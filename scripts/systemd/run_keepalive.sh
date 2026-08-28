#!/usr/bin/env bash
# Ping the public tunnel URL every 30s so the Cloudflare quick-tunnel never
# goes idle. Cold-starts (21s+) only happen when no traffic flows for a
# while; a heartbeat keeps the routing circuit hot.
#
# Reads the current tunnel URL from /data/carve/tunnel_url.txt — the
# quick-tunnel writes this file on startup. If the URL rotates (cloudflared
# restart), we re-read on every iteration so we follow it.
set -u

URL_FILE="/data/carve/tunnel_url.txt"
INTERVAL=30

while true; do
  if [[ ! -f "$URL_FILE" ]]; then
    sleep "$INTERVAL"
    continue
  fi
  url=$(<"$URL_FILE")
  if [[ -n "$url" ]]; then
    # 10s budget per ping. Failure is fine — we'll retry next loop.
    curl -fsS --max-time 10 "${url}/healthz" >/dev/null 2>&1 || true
  fi
  sleep "$INTERVAL"
done
