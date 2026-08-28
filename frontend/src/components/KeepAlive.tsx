"use client";

import { useEffect } from "react";

import { apiBase } from "@/lib/api";

/**
 * Mount-once heartbeat that pings the tunnel every 30 s while the tab is
 * open. Cloudflare quick-tunnels cold-start (21 s+) if traffic stops for a
 * few minutes; a fire-and-forget /healthz every 30 s keeps the circuit
 * warm so real user requests don't pay the cold-start cost.
 *
 * Paired with a server-side keepalive (scripts/systemd/run_keepalive.sh)
 * that pings the same URL from the GPU host, so the tunnel stays hot even when
 * no one's looking.
 *
 * Mounted from the root layout. Visibility-aware: stops when the tab is
 * hidden so backgrounded tabs don't burn the user's mobile data.
 */
export default function KeepAlive() {
  useEffect(() => {
    let cancelled = false;
    const ping = () => {
      if (cancelled) return;
      if (typeof document !== "undefined" && document.hidden) return;
      // Fire-and-forget; we don't care about the response.
      void fetch(`${apiBase}/healthz`, { cache: "no-store" }).catch(() => {});
    };
    ping();
    const t = setInterval(ping, 30_000);
    return () => {
      cancelled = true;
      clearInterval(t);
    };
  }, []);

  return null;
}
