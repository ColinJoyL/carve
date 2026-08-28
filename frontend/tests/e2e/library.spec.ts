import { test, expect } from "./fixtures";

test.describe("plate library + sequences", () => {
  test("/plates renders and shows uploaded plates", async ({ page, plateId }) => {
    // plateId fixture has already uploaded test_frame.jpg
    await page.goto("/plates");
    await expect(page.getByText(/plates ·/)).toBeVisible({ timeout: 10_000 });
    // Should have at least one still (the fixture-uploaded plate)
    await expect(page.getByText(/Stills · /)).toBeVisible();
  });

  test("/sequences endpoint groups frames by filename", async ({ backend }) => {
    // Hit the backend directly with two sequence-named filenames so the test
    // doesn't depend on browser state. The two frames need DISTINCT bytes
    // because /upload now dedups same-content drops within a sequence;
    // append a per-frame trailing byte so each has a unique sha256.
    const fs = await import("node:fs/promises");
    const path = await import("node:path");
    const baseBuf = await fs.readFile(
      path.resolve(__dirname, "../../../sample_inputs/test_frame.jpg"),
    );
    const upload = async (name: string, salt: number) => {
      const u8 = new Uint8Array(baseBuf.length + 1);
      u8.set(baseBuf);
      u8[baseBuf.length] = salt;
      const form = new FormData();
      form.append("file", new Blob([u8], { type: "image/jpeg" }), name);
      const r = await fetch(`${backend}/upload`, { method: "POST", body: form });
      expect(r.ok).toBe(true);
      return await r.json();
    };
    const seqName = `e2e_seq_${Date.now()}`;
    await upload(`${seqName}.0001.jpg`, 1);
    await upload(`${seqName}.0002.jpg`, 2);

    try {
      const list = await (await fetch(`${backend}/sequences`)).json();
      const found = list.sequences.find((s: { id: string }) => s.id === seqName);
      expect(found).toBeDefined();
      expect(found.n_frames).toBe(2);
      expect(found.first_frame).toBe(1);
      expect(found.last_frame).toBe(2);
    } finally {
      // Self-clean — without this, every CI run leaks an e2e_seq_* into
      // the Default project's library, which clutters the UI for whoever
      // uses the dev server next. Delete-sequence is idempotent for
      // already-cleaned ids.
      await fetch(`${backend}/sequences/${encodeURIComponent(seqName)}`, {
        method: "DELETE",
      }).catch(() => undefined);
    }
  });

  test("batch search via API returns succeeded children + zip", async ({ backend, plateId }) => {
    test.setTimeout(120_000);
    const r = await fetch(`${backend}/batch`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        plate_ids: [plateId],
        kind: "search",
        params: { text: "person" },
      }),
    });
    expect(r.ok).toBe(true);
    const batch = await r.json();

    let status: { pending: number; running: number; succeeded: number; failed: number; total: number };
    for (let i = 0; i < 30; i++) {
      const s = await fetch(`${backend}/batch/${batch.id}/status`).then((r) => r.json());
      status = s;
      if (s.pending + s.running === 0) break;
      await new Promise((res) => setTimeout(res, 1000));
    }
    expect(status!.total).toBe(1);
    expect(status!.succeeded).toBe(1);

    const zip = await fetch(`${backend}/batch/${batch.id}/zip`);
    expect(zip.ok).toBe(true);
    const ct = zip.headers.get("content-type") || "";
    expect(ct).toContain("zip");
    const body = await zip.arrayBuffer();
    expect(body.byteLength).toBeGreaterThan(1000); // non-trivial zip
  });
});
