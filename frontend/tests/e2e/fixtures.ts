import { test as base, expect } from "@playwright/test";

const TUNNEL = process.env.E2E_TUNNEL_URL || "";

/**
 * Test fixture that ensures the backend tunnel is reachable + uploads a real
 * plate up front, returning its plate_id. Falls back to localhost:8787 if no
 * E2E_TUNNEL_URL is set.
 */
export const test = base.extend<{ plateId: string; backend: string }>({
  backend: async ({}, use) => {
    const url = TUNNEL || "http://localhost:8787";
    const r = await fetch(`${url}/healthz`);
    if (!r.ok) throw new Error(`backend ${url}/healthz unreachable: ${r.status}`);
    await use(url);
  },
  plateId: async ({ backend }, use) => {
    const fs = await import("node:fs/promises");
    const path = await import("node:path");
    const filePath = path.resolve(__dirname, "../../../sample_inputs/test_frame.jpg");
    const buf = await fs.readFile(filePath);
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(buf)], { type: "image/jpeg" }), "test_frame.jpg");
    const r = await fetch(`${backend}/upload`, { method: "POST", body: form });
    if (!r.ok) throw new Error(`upload failed ${r.status}: ${await r.text()}`);
    const body = await r.json();
    await use(body.plate_id);
  },
});

export { expect };
