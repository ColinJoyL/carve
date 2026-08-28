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

const PLATE_ID = process.argv[2];
const browser = await chromium.launch({ executablePath: exe ?? undefined, args: ["--no-sandbox"] });
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });

page.on("console", (m) => console.log("[" + m.type() + "]", m.text()));
page.on("pageerror", (e) => console.log("[pageerror]", e.message));
page.on("dialog", async (d) => {
  console.log("[dialog]", d.type(), d.message());
  await d.dismiss();
});
page.on("request", (r) => {
  if (r.url().includes("/jobs/") || r.url().includes("/upload") || r.url().includes("/plates/")) {
    console.log("[req]", r.method(), r.url());
  }
});
page.on("response", (r) => {
  if (r.url().includes("/jobs/") || r.url().includes("/upload")) {
    console.log("[res]", r.status(), r.url());
  }
});

await page.goto(`http://localhost:3000/p/${PLATE_ID}`);
await page.waitForTimeout(3000);

console.log("=== clicking Run ===");
const runBtn = page.getByRole("button", { name: "Run", exact: true });
console.log("  button count:", await runBtn.count());
await runBtn.click();

await page.waitForTimeout(20000);

console.log("=== final body innerText (truncated) ===");
const text = await page.evaluate(() => document.body.innerText.slice(0, 500));
console.log(text);

await browser.close();
