import { test, expect } from "@playwright/test";

const FIT = "e1467ac8ba4841d48f4450c895f793b6"; // 3-frame seq (fast video maps)
const E2E = "abde01603c0f4b299e42977a26f51626"; // 6-frame seq (fast remove)

async function openExport(page: import("@playwright/test").Page) {
  await page.locator('button[title="Export"]').click();
  return page.getByRole("menu");
}

test("Export menu lists Maps results (Depth/Normals · MP4 + EXR)", async ({ page }) => {
  test.setTimeout(180_000);
  await page.goto(`/projects/${FIT}`);
  await expect(page.getByRole("button", { name: /^(play|pause)$/ })).toBeVisible({ timeout: 40_000 });
  await page.getByRole("navigation", { name: "Capability" }).getByRole("button", { name: "Maps", exact: true }).click();
  await page.getByTestId("maps-video-run").click();
  await expect(page.getByRole("button", { name: /hide Depth/i })).toBeVisible({ timeout: 160_000 });

  const menu = await openExport(page);
  await expect(menu.locator('a:has-text("Depth · MP4")')).toBeVisible();
  await expect(menu.locator('a:has-text("Depth · EXR seq")')).toBeVisible();
  await expect(menu.locator('a:has-text("Normals · EXR seq")')).toBeVisible();
  const exrHref = await menu.locator('a:has-text("Depth · EXR seq")').getAttribute("href");
  console.log("MAPS_EXR_HREF:", exrHref);
  expect(exrHref).toMatch(/\/jobs\/.+\/files\/.+\.zip/);
  await page.screenshot({ path: "/tmp/export_menu_maps.png" });
});

test("Export menu lists clean-plate (PNG seq + MP4)", async ({ page }) => {
  test.setTimeout(180_000);
  await page.goto(`/projects/${E2E}`);
  await expect(page.getByRole("button", { name: /^(play|pause)$/ })).toBeVisible({ timeout: 40_000 });
  await page.getByRole("navigation", { name: "Capability" }).getByRole("button", { name: "Remove", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Object removal" })).toBeVisible();

  // Brush a region + remove (content-independent).
  await page.getByTestId("remove-brush-toggle").click();
  await expect(page.locator("canvas")).toHaveCount(2, { timeout: 15_000 });
  const canvas = page.locator("canvas").last();
  const box = await canvas.boundingBox();
  if (!box) throw new Error("no painter canvas");
  const cx = box.x + box.width / 2, cy = box.y + box.height / 2;
  await page.mouse.move(cx - box.width * 0.18, cy - box.height * 0.18);
  await page.mouse.down();
  await page.mouse.move(cx, cy, { steps: 10 });
  await page.mouse.move(cx + box.width * 0.18, cy + box.height * 0.18, { steps: 10 });
  await page.mouse.up();
  await page.getByTestId("remove-run-painted").click();
  await page.getByRole("dialog").getByRole("button", { name: "Remove", exact: true }).click();
  await expect(page.getByRole("button", { name: /hide Clean plate/i })).toBeVisible({ timeout: 200_000 });

  const menu = await openExport(page);
  await expect(menu.locator('a:has-text("Clean plate · PNG seq")')).toBeVisible();
  await expect(menu.locator('a:has-text("Clean plate · MP4")')).toBeVisible();
  const pngHref = await menu.locator('a:has-text("Clean plate · PNG seq")').getAttribute("href");
  console.log("CLEAN_PNG_HREF:", pngHref);
  expect(pngHref).toMatch(/\/jobs\/.+\/export_frames/);
});
