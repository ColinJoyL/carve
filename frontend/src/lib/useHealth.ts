"use client";

import { useQuery } from "@tanstack/react-query";

import { apiBase } from "./api";

interface HealthBody {
  status: string;
  gpu?: { vram_free_gb?: number; device?: string; available?: boolean };
}

export function useHealth() {
  return useQuery<HealthBody, Error>({
    queryKey: ["healthz"],
    queryFn: async () => {
      const r = await fetch(`${apiBase}/healthz`);
      if (!r.ok) throw new Error(`${r.status} ${r.statusText}`);
      return r.json();
    },
    refetchInterval: 15_000,
    refetchOnWindowFocus: false,
  });
}
