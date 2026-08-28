#!/usr/bin/env bash
# Migrate Carve from the Cloudflare quick-tunnel to Tailscale Funnel.
#
# Why: quick tunnels rotate URLs on restart, throttle aggressively, and add
# 0.6-21s of latency per request. Tailscale Funnel gives a stable HTTPS
# hostname like <machine>.<tailnet>.ts.net, free tier is plenty, and
# no domain needed.
#
# Run this on the GPU host as the deploy user. The one interactive step is the
# `tailscale up` browser login — same as the cloudflared flow but Tailscale
# doesn't require you to own a domain.
#
# Usage:
#   bash setup_tailscale_funnel.sh
set -euo pipefail

API_PORT=8787

echo "──────────────────────────────────────────────────────────────"
echo "  Carve: Tailscale Funnel setup"
echo "──────────────────────────────────────────────────────────────"
echo

# 1. Install tailscale if it's not present.
if ! command -v tailscale >/dev/null 2>&1; then
  echo "→ Installing tailscale…"
  curl -fsSL https://tailscale.com/install.sh | sh
fi
echo "✓ tailscale $(tailscale version 2>&1 | head -1)"

# 2. Log in. If already logged in, this is a no-op.
TS_STATUS=$(sudo tailscale status --json 2>/dev/null | python3 -c 'import sys,json; d=json.load(sys.stdin); print(d.get("BackendState",""))' 2>/dev/null || echo "")
if [[ "$TS_STATUS" != "Running" ]]; then
  echo
  echo "→ Tailscale login required (one-time)."
  echo "  Tailscale will print an https://login.tailscale.com/... URL."
  echo "  Open it in any browser, sign in (free personal account is fine),"
  echo "  and approve this machine. Back here the command returns."
  echo
  sudo tailscale up
fi

# Re-check after possible login.
TS_STATUS=$(sudo tailscale status --json 2>/dev/null | python3 -c 'import sys,json; d=json.load(sys.stdin); print(d.get("BackendState",""))')
if [[ "$TS_STATUS" != "Running" ]]; then
  echo "ERROR: tailscale didn't reach 'Running' state. Try 'sudo tailscale up' manually and re-run."
  exit 1
fi
echo "✓ Tailscale running"

# 3. Sanity: API is up and listening on the local port we want to expose.
if ! curl -fsS --max-time 5 "http://localhost:${API_PORT}/healthz" >/dev/null; then
  echo "ERROR: localhost:${API_PORT}/healthz didn't respond. Is carve-api running?"
  echo "  sudo systemctl status carve-api"
  exit 1
fi
echo "✓ carve-api responds on localhost:${API_PORT}"

# 4. Disable the old Cloudflare quick-tunnel — we want exactly one path in,
# and the quick-tunnel keeps reconnecting + writing tunnel_url.txt which would
# confuse anyone reading that file.
if systemctl is-active carve-tunnel >/dev/null 2>&1; then
  echo "→ Stopping the Cloudflare quick-tunnel…"
  sudo systemctl stop carve-tunnel || true
  sudo systemctl disable carve-tunnel || true
fi

# 5. Enable Funnel on this device. Funnel needs to be in the tailnet ACL.
# For free personal tailnets, the default policy permits all devices.
# Background mode so it survives reboots via tailscaled.
echo
echo "→ Enabling Funnel for port ${API_PORT}…"
# Clear any prior serve config so re-runs are clean.
sudo tailscale funnel reset 2>/dev/null || true
sudo tailscale serve reset 2>/dev/null || true
sudo tailscale funnel --bg "http://localhost:${API_PORT}" || {
  echo
  echo "ERROR: funnel failed to enable. Two common causes:"
  echo "  1. Funnel feature not enabled for your tailnet. Open"
  echo "     https://login.tailscale.com/admin/settings/general"
  echo "     and toggle 'Funnel' on (free tailnet)."
  echo "  2. HTTPS certificates not enabled. Same page, 'HTTPS Certificates'."
  echo "  Then re-run this script."
  exit 1
}

# 6. Get the public hostname.
sleep 2
FUNNEL_HOST=$(sudo tailscale serve status --json 2>/dev/null \
  | python3 -c 'import sys,json; d=json.load(sys.stdin); fc=d.get("Funnel",{}); hosts=[h for h,v in fc.items() if v]; print(hosts[0] if hosts else "")' 2>/dev/null || echo "")

if [[ -z "$FUNNEL_HOST" ]]; then
  # Fallback: derive from MagicDNSSuffix + Hostname.
  FUNNEL_HOST=$(sudo tailscale status --json 2>/dev/null | python3 -c '
import sys,json
d=json.load(sys.stdin)
self=d.get("Self",{})
host=self.get("HostName","")
suffix=d.get("MagicDNSSuffix","")
if host and suffix:
    print(f"{host}.{suffix}")
' 2>/dev/null || echo "")
fi

if [[ -z "$FUNNEL_HOST" ]]; then
  echo "WARN: couldn't auto-detect the funnel hostname. Run:"
  echo "  sudo tailscale funnel status"
  exit 1
fi

NEW_URL="https://${FUNNEL_HOST}"
echo "$NEW_URL" >/data/carve/tunnel_url.txt
echo "✓ Funnel hostname: $NEW_URL"

# 7. Verify it's reachable.
echo
echo "→ Verifying Funnel is live (give the cert a few seconds to provision)…"
for i in 1 2 3 4 5; do
  sleep 3
  if curl -fsS --max-time 8 "${NEW_URL}/healthz" >/dev/null 2>&1; then
    echo "✓ Tunnel reachable."
    echo
    echo "Latency check (3 cold pings):"
    for j in 1 2 3; do
      curl -s -o /dev/null -w "  ping $j: %{time_total}s\n" "${NEW_URL}/healthz"
    done
    break
  fi
  echo "  attempt $i: not yet reachable, retrying…"
  if [[ $i -eq 5 ]]; then
    echo "WARN: cert may still be provisioning. Try ${NEW_URL}/healthz in a browser in 1-2 min."
  fi
done

echo
echo "──────────────────────────────────────────────────────────────"
echo "  Done."
echo "  Stable HTTPS API URL:"
echo "    ${NEW_URL}"
echo
echo "  Paste this back to Claude so the Vercel frontend env is updated."
echo "──────────────────────────────────────────────────────────────"
