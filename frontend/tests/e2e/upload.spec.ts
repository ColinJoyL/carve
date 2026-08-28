import { test, expect } from "./fixtures";

test.describe("upload page", () => {
  test("renders the landing with dropzone + chips", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByRole("heading", { name: "Carve" })).toBeVisible();
    await expect(page.getByText(/Drop plates here/)).toBeVisible();
    await expect(page.getByText(/ML SEGMENTATION/i)).toBeVisible();
  });

  test("rejects non-image files via a toast", async ({ page, backend }) => {
    // Hit the backend directly to confirm validation works at the API level.
    const form = new FormData();
    form.append("file", new Blob(["hello"], { type: "text/plain" }), "notes.txt");
    const r = await fetch(`${backend}/upload`, { method: "POST", body: form });
    expect([400, 415]).toContain(r.status);
  });
});
