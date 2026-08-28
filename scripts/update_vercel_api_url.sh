#!/usr/bin/env bash
# Update NEXT_PUBLIC_CARVE_API in Vercel + redeploy after a tunnel migration.
# Run on the dev machine (with vercel CLI authed), not on the GPU host.
#
# Usage: bash update_vercel_api_url.sh https://NEW.cfargotunnel.com
set -euo pipefail

if [[ -z "${1:-}" ]]; then
  echo "Usage: $0 <new https URL>"
  exit 1
fi

NEW_URL="$1"
cd "$(dirname "$0")/../frontend"

# Replace the existing production env var. vercel env doesn't have an update
# command, so we remove then add.
echo "→ Removing old NEXT_PUBLIC_CARVE_API (production)…"
echo "y" | npx vercel@53 env rm NEXT_PUBLIC_CARVE_API production >/dev/null 2>&1 || true

echo "→ Setting new NEXT_PUBLIC_CARVE_API to $NEW_URL…"
printf "%s" "$NEW_URL" | npx vercel@53 env add NEXT_PUBLIC_CARVE_API production

echo "→ Redeploying production…"
npx vercel@53 deploy --prod --yes | tail -5

echo "✓ Done. Frontend now points at $NEW_URL"
