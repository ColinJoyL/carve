import { test, expect } from "@playwright/test";

// E2E-FULL — a real 6-frame sequence (fast inpaint). Verifies the Remove
// (clean plate) result now renders in the CENTRE viewer like the matte, not
// only as a chip in the right rail.
const PROJECT = "abde01603c0f4b299e42977a26f51626";

test("Remove result renders in the centre viewer like matte", async ({ page }) => {
  test.setTimeout(240_000);
  await page.goto(`/projects/${PROJECT}`);

  // Sequence loaded → transport visible.
  await expect(page.getByRole("button", { name: /^(play|pause)$/ })).toBeVisible({ timeout: 40_000 });

  // Remove capability tab.
  await page
    .getByRole("navigation", { name: "Capability" })
    .getByRole("button", { name: "Remove", exact: true })
    .click();
  await expect(page.getByRole("heading", { name: "Object removal" })).toBeVisible();

  // Content-independent: brush a region + remove the brushed area.
  await page.getByTestId("remove-brush-toggle").click();
  // Painter mounts a 2nd canvas on top once the plate image loads.
  await expect(page.locator("canvas")).toHaveCount(2, { timeout: 15_000 });
  const canvas = page.locator("canvas").last();
  const box = await canvas.boundingBox();
  if (!box) throw new Error("no painter canvas bounding box");
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  await page.mouse.move(cx - box.width * 0.18, cy - box.height * 0.18);
  await page.mouse.down();
  await page.mouse.move(cx, cy, { steps: 10 });
  await page.mouse.move(cx + box.width * 0.18, cy + box.height * 0.18, { steps: 10 });
  await page.mouse.move(cx - box.width * 0.18, cy + box.height * 0.18, { steps: 10 });
  await page.mouse.up();

  await page.getByTestId("remove-run-painted").click();

  // Confirm the destructive remove.
  await page.getByRole("dialog").getByRole("button", { name: "Remove", exact: true }).click();

  // CENTRE row assertion — these aria-label / alt strings are emitted ONLY by
  // the SequencePlayer output row, never by the right-rail "Clean plate"
  // Section. Their presence proves the result row is in the main viewer.
  await expect(page.getByRole("button", { name: /hide Clean plate/i })).toBeVisible({ timeout: 220_000 });
  const resultImg = page.getByAltText(/Clean plate · frame/);
  await expect(resultImg).toBeVisible({ timeout: 15_000 });

  // The centre result row must point at the clean_plate job's per-frame
  // inpaint file (frame_NNNN.png under /jobs/<id>/), proving it's the erased
  // result and not a source fallback.
  const src = await resultImg.first().getAttribute("src");
  console.log("CENTRE_RESULT_SRC:", src);
  expect(src).toMatch(/\/jobs\/.+\/frame_\d+\.png/);

  await page.screenshot({ path: "/tmp/remove_center.png" });
});
