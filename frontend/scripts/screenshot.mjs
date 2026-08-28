// Capture frontend screenshots with Playwright.
//
// Usage: node scripts/screenshot.mjs <url> <outfile> [width] [height] [waitMs]
import { chromium } from "playwright-core";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

const PW_CACHE = process.env.PLAYWRIGHT_BROWSERS_PATH || `${process.env.HOME}/Library/Caches/ms-playwright`;

function findChromiumExecutable() {
  const dirs = readdirSync(PW_CACHE).filter((d) => d.startsWith("chromium"));
  for (const d of dirs) {
    const candidates = [
      join(PW_CACHE, d, "chrome-mac", "headless_shell"),
      join(PW_CACHE, d, "chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium"),
    ];
    for (const c of candidates) {
      if (existsSync(c)) return c;
    }
  }
  return null;
}

const url = process.argv[2];
const out = process.argv[3];
const width = parseInt(process.argv[4] || "1400", 10);
const height = parseInt(process.argv[5] || "900", 10);
const waitMs = parseInt(process.argv[6] || "2500", 10);

if (!url || !out) {
  console.error("usage: node screenshot.mjs <url> <out.png> [w] [h] [waitMs]");
  process.exit(2);
}

const exe = findChromiumExecutable();
const browser = await chromium.launch({
  executablePath: exe ?? undefined,
  args: ["--no-sandbox"],
});
const context = await browser.newContext({ viewport: { width, height } });
const page = await context.newPage();
page.on("console", (msg) => console.log(`[console.${msg.type()}]`, msg.text()));
page.on("pageerror", (err) => console.log("[pageerror]", err.message));
await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
await page.waitForTimeout(waitMs);
await page.screenshot({ path: out, fullPage: false });
await browser.close();
console.log("wrote", out);
