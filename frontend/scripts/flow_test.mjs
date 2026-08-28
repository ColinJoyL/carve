// Full-flow UI test: upload, Auto, Prompt, Matte. Takes screenshots at each stage.
import { chromium } from "playwright-core";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

const PW_CACHE = process.env.HOME + "/Library/Caches/ms-playwright";
const dirs = readdirSync(PW_CACHE).filter((d) => d.startsWith("chromium"));
let exe = null;
for (const d of dirs) {
  const cand = join(PW_CACHE, d, "chrome-mac", "headless_shell");
  if (existsSync(cand)) { exe = cand; break; }
}

const ORIGIN = process.argv[2] || "http://localhost:3000";
const PLATE_ID = process.argv[3];
const OUT = process.argv[4] || "/tmp/carve_flow";

if (!PLATE_ID) {
  console.error("usage: node flow_test.mjs <origin> <plate_id> [out_dir]");
  process.exit(2);
}

const browser = await chromium.launch({ executablePath: exe ?? undefined, args: ["--no-sandbox"] });
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });

page.on("pageerror", (e) => console.log("[pageerror]", e.message));
page.on("requestfailed", (r) => {
  if (!r.url().includes("/_next/")) console.log("[reqfail]", r.url(), r.failure()?.errorText);
});

async function shot(name) {
  const path = `${OUT}/${name}.png`;
  await page.screenshot({ path });
  console.log("→", path);
}

console.log("=== open viewer ===");
await page.goto(`${ORIGIN}/p/${PLATE_ID}`);
await page.waitForTimeout(3000);
await shot("01_viewer");

console.log("=== Auto: click Run ===");
await page.getByRole("button", { name: /^Run auto-segment$/ }).click();

// Wait for status pill to show succeeded (max 40s)
await page.waitForFunction(
  () => /succeeded|failed/i.test(document.body.textContent || ""),
  null,
  { timeout: 60000 },
);
await page.waitForTimeout(2500); // overlay layers paint
await shot("02_auto_done");

console.log("=== click first thumbnail ===");
// Layer thumbs are buttons inside the layer grid (4-column inside Section "Layers ·")
const thumbs = page.locator('button:has(img[alt^="layer "])');
const n = await thumbs.count();
console.log("  thumbnails:", n);
if (n > 0) {
  await thumbs.nth(0).click();
  await page.waitForTimeout(1500);
  await shot("03_auto_layer_selected");
}

console.log("=== Send to Matte (from Auto) ===");
const sendBtn = page.getByRole("button", { name: /Send to Matte/ });
if (await sendBtn.count()) {
  await sendBtn.click();
  await page.waitForTimeout(500);
  await shot("04_matte_pending");

  console.log("=== Matte: click Run ===");
  await page.getByRole("button", { name: "Run ViTMatte" }).click();
  await page.waitForFunction(
    () => document.querySelector('a[href*="alpha.exr"]') !== null,
    null,
    { timeout: 60000 },
  );
  await page.waitForTimeout(1500);
  await shot("05_matte_done");
}

console.log("=== switch to Prompt ===");
// TopBar mode pill, not the radix tooltip wrapper
await page.locator('nav[aria-label="Mode"] button', { hasText: /^Prompt/ }).click();
await page.waitForTimeout(800);
await shot("06_prompt_empty");

console.log("=== click on canvas ===");
const canvas = page.locator("canvas").first();
const box = await canvas.boundingBox();
if (box) {
  // Click roughly center-left where one of the subjects is
  await page.mouse.click(box.x + box.width * 0.55, box.y + box.height * 0.55);
  await page.waitForTimeout(8000);
  await shot("07_prompt_clicked");
}

await browser.close();
console.log("=== done ===");
