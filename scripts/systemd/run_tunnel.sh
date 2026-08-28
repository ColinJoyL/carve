#!/usr/bin/env bash
set -euo pipefail

URL_FILE=/data/carve/tunnel_url.txt
HOSTNAME=${CARVE_TUNNEL_HOSTNAME:?set to your tunnel hostname}

echo "https://${HOSTNAME}" > "$URL_FILE"
exec /usr/local/bin/cloudflared --config /etc/cloudflared-carve.yml --no-autoupdate tunnel run "${CARVE_TUNNEL_NAME:-carve}"
