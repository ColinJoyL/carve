#!/usr/bin/env bash
# One-shot migration from the Cloudflare quick-tunnel to a named tunnel.
#
# Why: quick tunnels rotate URLs on restart, throttle aggressively, and
# add 0.5–20 s of latency per request. Named tunnels are stable and fast.
#
# This script is meant to be run *on the GPU host* as the deploy user. The only step
# that needs human attention is `cloudflared tunnel login`, which prints a
# URL you open in any browser and click Authorize. Everything else here is
# automatic. Re-running is safe — each step checks for prior state.
#
# Usage:
#   curl ... or scp this file to the GPU host, then
#   bash setup_named_tunnel.sh
set -euo pipefail

TUNNEL_NAME="carve"
SYSTEMD_UNIT="/etc/systemd/system/carve-tunnel.service"
SERVICE_USER="azureuser"
TUNNEL_DIR="/data/carve"

echo "──────────────────────────────────────────────────────────────"
echo "  Carve: Cloudflare named-tunnel setup"
echo "──────────────────────────────────────────────────────────────"
echo

# 1. cloudflared present?
if ! command -v cloudflared >/dev/null 2>&1; then
  echo "ERROR: cloudflared not on PATH. Install it first:"
  echo "  curl -L https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 -o /tmp/cloudflared"
  echo "  sudo install /tmp/cloudflared /usr/local/bin/cloudflared"
  exit 1
fi
echo "✓ cloudflared $(cloudflared --version 2>&1 | head -1)"

# 2. Cloudflare cert.pem present? If not, log in interactively.
CERT="${HOME}/.cloudflared/cert.pem"
if [[ ! -f "$CERT" ]]; then
  echo
  echo "→ Cloudflare login required (one-time)."
  echo "  cloudflared will print a URL. Open it in your browser, sign in to"
  echo "  Cloudflare, pick ANY zone you control (a free Cloudflare account"
  echo "  with one parked domain works). Hit Authorize."
  echo
  cloudflared tunnel login
  if [[ ! -f "$CERT" ]]; then
    echo "ERROR: cert.pem still missing. Did you complete the login flow?"
    exit 1
  fi
fi
echo "✓ cert.pem present at $CERT"

# 3. Create the tunnel (idempotent — check if it already exists).
TUNNEL_ID=$(cloudflared tunnel list 2>/dev/null | awk -v n="$TUNNEL_NAME" '$2==n{print $1}' | head -1)
if [[ -z "$TUNNEL_ID" ]]; then
  echo
  echo "→ Creating tunnel '$TUNNEL_NAME'…"
  cloudflared tunnel create "$TUNNEL_NAME"
  TUNNEL_ID=$(cloudflared tunnel list 2>/dev/null | awk -v n="$TUNNEL_NAME" '$2==n{print $1}' | head -1)
fi
if [[ -z "$TUNNEL_ID" ]]; then
  echo "ERROR: couldn't resolve tunnel id."
  exit 1
fi
echo "✓ Tunnel id: $TUNNEL_ID"

CREDS="${HOME}/.cloudflared/${TUNNEL_ID}.json"
if [[ ! -f "$CREDS" ]]; then
  echo "ERROR: credentials file $CREDS not found. cloudflared tunnel create should have written it."
  exit 1
fi

# 4. Write a config.yml that forwards everything to the local API on 8787.
CONFIG_DIR="${HOME}/.cloudflared"
CONFIG="${CONFIG_DIR}/config.yml"
cat >"$CONFIG" <<EOF
tunnel: ${TUNNEL_ID}
credentials-file: ${CREDS}

ingress:
  - hostname: ${TUNNEL_ID}.cfargotunnel.com
    service: http://localhost:8787
  - service: http_status:404
EOF
echo "✓ Config written to $CONFIG"

# 5. Update the systemd unit to run the named tunnel.
echo
echo "→ Updating systemd unit (will need sudo)…"
sudo tee "$SYSTEMD_UNIT" >/dev/null <<EOF
[Unit]
Description=Cloudflare named tunnel for Carve API
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${SERVICE_USER}
WorkingDirectory=${TUNNEL_DIR}
ExecStart=/usr/local/bin/cloudflared --config ${CONFIG} tunnel run ${TUNNEL_NAME}
Restart=on-failure
RestartSec=10
StandardOutput=append:${TUNNEL_DIR}/logs/tunnel.log
StandardError=append:${TUNNEL_DIR}/logs/tunnel.log

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl restart carve-tunnel
sleep 5
sudo systemctl is-active carve-tunnel || { echo "ERROR: tunnel service failed"; exit 1; }

# 6. Record the new URL where the deploy script expects it.
NEW_URL="https://${TUNNEL_ID}.cfargotunnel.com"
echo "$NEW_URL" >"${TUNNEL_DIR}/tunnel_url.txt"

# 7. Verify it's reachable.
sleep 3
echo
echo "→ Verifying tunnel is live…"
if curl -fsS --max-time 10 "${NEW_URL}/healthz" >/dev/null; then
  echo "✓ Tunnel reachable. Latency:"
  for i in 1 2 3; do
    curl -s -o /dev/null -w "  ping $i: %{time_total}s\n" "${NEW_URL}/healthz"
  done
else
  echo "WARN: ${NEW_URL}/healthz did not respond. Check 'journalctl -u carve-tunnel' for details."
fi

echo
echo "──────────────────────────────────────────────────────────────"
echo "  Done."
echo "  New stable API URL:"
echo "    ${NEW_URL}"
echo
echo "  Paste this back to Claude so the Vercel frontend env is updated."
echo "──────────────────────────────────────────────────────────────"
