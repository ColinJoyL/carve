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

const url = process.argv[2];
console.log("exe:", exe, typeof exe);
const browser = await chromium.launch({ executablePath: exe ?? undefined, args: ["--no-sandbox"] });
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
page.on("console", (m) => console.log("[" + m.type() + "]", m.text()));
page.on("pageerror", (e) => console.log("[pageerror]", e.message));
page.on("requestfailed", (r) => console.log("[reqfail]", r.url(), r.failure()?.errorText));
page.on("response", (r) => { if (r.status() >= 400) console.log("[" + r.status() + "]", r.url()); });
await page.goto(url);
await page.waitForTimeout(8000);
await browser.close();
