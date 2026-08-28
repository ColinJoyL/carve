// End-to-end VFX flow walk-through with screenshots.
//   1. Upload 2 sequence-named frames
//   2. Land on /plates, see the sequence row
//   3. Open the sequence
//   4. Run Search "person" chained with pymatting matte across both frames
//   5. Click "Open this frame" on the active frame
//   6. Verify breadcrumb shows the sequence link
//   7. Click sequence link to navigate back
//   8. Delete the sequence
//   9. Verify it's gone

import { chromium } from "playwright-core";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const PW_CACHE = process.env.HOME + "/Library/Caches/ms-playwright";
const dirs = readdirSync(PW_CACHE).filter((d) => d.startsWith("chromium"));
let exe = null;
for (const d of dirs) {
  const cand = join(PW_CACHE, d, "chrome-mac", "headless_shell");
  if (existsSync(cand)) { exe = cand; break; }
}

const ORIGIN = process.argv[2] || "http://localhost:3000";
const TUN = process.argv[3];
const OUT = process.argv[4] || "/tmp/carve_full_flow";

if (!TUN) {
  console.error("usage: node full_flow.mjs <origin> <tunnel_url> [out_dir]");
  process.exit(2);
}

// Upload 2 sequence-named plates via the API
const buf = readFileSync(process.env.CARVE_TEST_FRAME ?? new URL("../../sample_inputs/test_frame.jpg", import.meta.url));
const seqName = `flow_test_${Date.now()}`;
async function upload(name) {
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(buf)], { type: "image/jpeg" }), name);
  const r = await fetch(`${TUN}/upload`, { method: "POST", body: form });
  if (!r.ok) throw new Error(`upload failed: ${r.status}`);
  return await r.json();
}
const p1 = await upload(`${seqName}.0001.jpg`);
const p2 = await upload(`${seqName}.0002.jpg`);
console.log("uploaded", p1.sequence_id, "frames", p1.frame_number, p2.frame_number);

const browser = await chromium.launch({ executablePath: exe ?? undefined, args: ["--no-sandbox"] });
const page = await browser.newPage({ viewport: { width: 1500, height: 950 } });

page.on("pageerror", (e) => console.log("[pageerror]", e.message));

async function shot(name) {
  await page.screenshot({ path: `${OUT}/${name}.png` });
  console.log("→", `${name}.png`);
}

// 1. Land on /plates
await page.goto(`${ORIGIN}/plates`);
await page.waitForSelector(`text=${seqName}`, { timeout: 8_000 });
await shot("01_plates_with_sequence");

// 2. Click the sequence
await page.locator(`a[href*="${encodeURIComponent(seqName)}"]`).first().click();
await page.waitForSelector("text=Run on all frames");
await shot("02_sequence_page");

// 3. Enable Search engine, enter prompt, enable chain matte
await page.getByRole("button", { name: /SAM 3 text Search/ }).click();
await page.locator('input[placeholder*="text prompt"]').fill("person");
await page.getByText(/Also matte each result/).click();
await shot("03_sequence_chain_configured");

// 4. Run on N frames
await page.getByRole("button", { name: /Run on \d+ frames/ }).click();
// Wait for completion (poll status, look for "done" or counts)
await page.waitForFunction(
  () => {
    const txt = document.body.textContent || "";
    return /\d+\s*\/\s*\d+\s*done/.test(txt) && /✓\s*\d+/.test(txt);
  },
  null,
  { timeout: 120_000 },
);
await page.waitForTimeout(1500);
await shot("04_sequence_after_run");

// 5. Open the active frame in editor
await page.getByRole("link", { name: /Open this frame/ }).click();
await page.waitForSelector("text=Auto multi-ID");
await page.waitForTimeout(1000);
await shot("05_editor_with_breadcrumb");

// 6. Verify breadcrumb has sequence link, click to go back
await page.locator(`nav[aria-label="breadcrumb"]`).getByRole("link", { name: seqName }).click();
await page.waitForSelector("text=Run on all frames", { timeout: 8_000 });
await shot("06_back_to_sequence");

// 7. Navigate to library and delete the sequence
await page.locator(`nav[aria-label="breadcrumb"]`).getByRole("link", { name: "library" }).click();
await page.waitForSelector(`text=${seqName}`);

// Confirm dialogs: accept everything
page.on("dialog", (d) => d.accept());

const delBtn = page.locator(`button[aria-label="delete sequence ${seqName}"]`);
await delBtn.click();
await page.waitForTimeout(2000);
await shot("07_after_delete");

const stillThere = await page.locator(`text=${seqName}`).count();
console.log("sequence still visible after delete:", stillThere);

await browser.close();
