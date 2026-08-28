import { test, expect } from "@playwright/test";

// "fit" — a real 3-frame sequence (fast video maps). Verifies the video-maps
// result now plays in the CENTRE viewer as Depth + Normals rows, instead of
// only a thumbnail MP4 in the right rail.
const PROJECT = "e1467ac8ba4841d48f4450c895f793b6";

test("video maps play in the centre viewer (Depth + Normals rows)", async ({ page }) => {
  test.setTimeout(180_000);
  await page.goto(`/projects/${PROJECT}`);

  await expect(page.getByRole("button", { name: /^(play|pause)$/ })).toBeVisible({ timeout: 40_000 });

  // Maps capability tab.
  await page
    .getByRole("navigation", { name: "Capability" })
    .getByRole("button", { name: "Maps", exact: true })
    .click();

  // Run video maps over the whole clip (depth + normals selected by default).
  await page.getByTestId("maps-video-run").click();

  // CENTRE rows appear once the job finishes. These aria-label / alt strings
  // are emitted ONLY by the SequencePlayer output rows.
  await expect(page.getByRole("button", { name: /hide Depth/i })).toBeVisible({ timeout: 160_000 });
  await expect(page.getByRole("button", { name: /hide Normals/i })).toBeVisible({ timeout: 10_000 });

  const depthImg = page.getByAltText(/Depth · frame/).first();
  await expect(depthImg).toBeVisible({ timeout: 10_000 });
  const src = await depthImg.getAttribute("src");
  console.log("CENTRE_DEPTH_SRC:", src);
  expect(src).toMatch(/\/jobs\/.+\/files\/depth_frames\/\d+\.png/);

  await page.screenshot({ path: "/tmp/maps_play.png" });
});
