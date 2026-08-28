import { expect, test } from "./fixtures";

/**
 * End-to-end Queue smoke for Batch mode.
 *
 * Drives the runner through a tiny real sequence (smoke_chunked_seq_95adafc3
 * — 4 frames) and waits for the "done" stage to verify search → propagate
 * → vitmatte refine → download links all wire up.
 *
 * Burns ~10 s of GPU per run; skipped if the seed sequence isn't on the
 * backend.
 */
test.describe("bulk mode (queue runner)", () => {
  test.setTimeout(180_000);

  test("search recipe runs end-to-end and surfaces downloads", async ({ backend, page }) => {
    const SEQ = "smoke_chunked_seq_95adafc3";
    const detail = await fetch(`${backend}/projects/default`).then((r) => r.json());
    const seq = detail.sequences.find((s: { id: string }) => s.id === SEQ);
    test.skip(!seq, `seed sequence ${SEQ} missing on backend; skipping queue smoke`);

    await page.goto(`/projects/default`);
    await page.getByRole("button", { name: "Batch mode" }).click();
    await expect(page.getByRole("heading", { name: "Batch mode" })).toBeVisible();

    // Find the row for the smoke sequence and configure it.
    const row = page.locator("li").filter({ hasText: SEQ }).first();
    await expect(row).toBeVisible();
    // Tick include.
    await row.locator("input[type=checkbox]").first().check();
    // Expand the recipe and type a search prompt.
    await row.getByRole("button", { expanded: false }).click();
    await row.getByPlaceholder(/the actor|the green truck/i).fill("person");

    // Queue and wait for done.
    await page.getByRole("button", { name: /Queue 1 selected/ }).click();
    // Stop button confirms the runner kicked off.
    await expect(page.getByRole("button", { name: "Stop queue" })).toBeVisible({ timeout: 8_000 });
    // Wait up to 2 min for the row to finish.
    await expect(row.getByText("done", { exact: true })).toBeVisible({ timeout: 150_000 });

    // Downloads surface as <a> tags.
    await expect(row.getByText(/PNG ↓/)).toBeVisible();
    await expect(row.getByText(/EXR ↓/)).toBeVisible();

    // Gemini QC fires after refine and surfaces a verdict chip. Allow a bit
    // of slack — the round-trip to Gemini Flash typically lands in 2-5s but
    // can spike on a cold Google endpoint.
    await expect(row.getByText(/^QC: (ok|warn|fail)$/)).toBeVisible({ timeout: 30_000 });

    // Queue button returns once the runner exits.
    await expect(page.getByRole("button", { name: /Queue \d+ selected/ })).toBeVisible();

    // ----- Download all (folder picker) -----
    //
    // The button only appears once any row finishes. We shim
    // `showDirectoryPicker` so the test can verify the full write path
    // without an OS dialog: a fake DirectoryHandle exposes each pipeTo'd
    // chunk on `window.__capturedDownloads` keyed by filename.
    await page.evaluate(() => {
      const captured = new Map<string, Uint8Array>();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (window as any).__capturedDownloads = captured;

      const makeWritable = (filename: string) => {
        // Production code drives the writable via `response.body.pipeTo()`,
        // which requires a real WritableStream — a plain {write,close}
        // object silently throws "no writer" at pipeTo and leaves the
        // capture map empty.
        const chunks: Uint8Array[] = [];
        return new WritableStream<Uint8Array>({
          write(chunk) {
            chunks.push(chunk);
          },
          close() {
            const total = chunks.reduce((n, c) => n + c.byteLength, 0);
            const merged = new Uint8Array(total);
            let off = 0;
            for (const c of chunks) {
              merged.set(c, off);
              off += c.byteLength;
            }
            captured.set(filename, merged);
          },
        });
      };

      const makeDir = (): unknown => ({
        kind: "directory",
        getDirectoryHandle: async (_name: string) => makeDir(),
        getFileHandle: async (name: string) => ({
          kind: "file",
          createWritable: async () => makeWritable(name),
        }),
      });

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (window as any).showDirectoryPicker = async () => makeDir();
    });

    const dlButton = page.getByRole("button", { name: /Download all \(\d+\)/ });
    await expect(dlButton).toBeVisible();
    await dlButton.click();

    // Toast confirms the write completed.
    await expect(page.getByText(/Saved \d+ zip/)).toBeVisible({ timeout: 30_000 });

    // Verify captured zips are non-empty and named per <seq>-<kind>-<fmt>.zip.
    const captured = await page.evaluate(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const m = (window as any).__capturedDownloads as Map<string, Uint8Array>;
      return Array.from(m.entries()).map(([k, v]) => ({
        name: k,
        size: v.byteLength,
      }));
    });
    expect(captured.length).toBeGreaterThan(0);
    for (const f of captured) {
      expect(f.name).toMatch(/smoke_chunked_seq_95adafc3-.+\.zip$/);
      expect(f.size).toBeGreaterThan(0);
    }
  });
});
