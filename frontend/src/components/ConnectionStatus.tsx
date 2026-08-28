"use client";

import { useEffect, useRef, useState } from "react";

import { useHealth } from "@/lib/useHealth";

/**
 * Global, calm connection indicator. Mounted once in the root layout.
 *
 * The backend sits behind a Cloudflare tunnel that occasionally hiccups; left
 * unhandled, that surfaces as a scatter of random toast failures and the app
 * feels broken. Instead we poll `/healthz` (via useHealth) and show ONE honest
 * message: a quiet "Reconnecting…" pill while the server is unreachable, and a
 * brief "Reconnected" confirmation when it comes back. Healthy = nothing shown.
 */
export default function ConnectionStatus() {
  const { isError, isSuccess } = useHealth();
  const [reconnecting, setReconnecting] = useState(false);
  const [recovered, setRecovered] = useState(false);
  const wasDown = useRef(false);

  useEffect(() => {
    if (isError) {
      setReconnecting(true);
      setRecovered(false);
      wasDown.current = true;
    } else if (isSuccess) {
      setReconnecting(false);
      if (wasDown.current) {
        wasDown.current = false;
        setRecovered(true);
        const t = setTimeout(() => setRecovered(false), 2600);
        return () => clearTimeout(t);
      }
    }
  }, [isError, isSuccess]);

  if (!reconnecting && !recovered) return null;

  // Top-center so it never collides with the bottom-right toaster.
  return (
    <div className="pointer-events-none fixed left-1/2 top-3 z-[60] -translate-x-1/2">
      {reconnecting ? (
        <div className="flex items-center gap-2 rounded-full border border-amber-700/50 bg-amber-950/80 px-3 py-1.5 text-[11.5px] font-medium text-amber-200 shadow-lg backdrop-blur-sm">
          <span className="relative flex h-2 w-2">
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-amber-400 opacity-75" />
            <span className="relative inline-flex h-2 w-2 rounded-full bg-amber-400" />
          </span>
          Reconnecting to server…
        </div>
      ) : (
        <div className="flex items-center gap-2 rounded-full border border-emerald-700/50 bg-emerald-950/80 px-3 py-1.5 text-[11.5px] font-medium text-emerald-200 shadow-lg backdrop-blur-sm">
          <span className="inline-flex h-2 w-2 rounded-full bg-emerald-400" />
          Reconnected
        </div>
      )}
    </div>
  );
}
