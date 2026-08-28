import { test, expect } from "./fixtures";

test.describe("viewer / plate page", () => {
  test("renders top bar, tool rail, status bar, canvas", async ({ page, plateId }) => {
    await page.goto(`/p/${plateId}`);
    // Top bar
    await expect(page.getByRole("link", { name: /Carve/ })).toBeVisible();
    await expect(page.getByRole("navigation", { name: "Mode" })).toBeVisible();
    // Tool rail tooltips (icon labels via aria-label)
    await expect(page.getByLabel("Auto multi-ID")).toBeVisible();
    await expect(page.getByLabel("Prompt segment")).toBeVisible();
    await expect(page.getByLabel("Matte (ViTMatte)")).toBeVisible();
    // Canvas
    await expect(page.locator("canvas").first()).toBeVisible();
    // Status bar elements
    // Plate dims populate after PixiJS finishes loading the image off-screen.
    await expect(page.getByText(/plate \d+×\d+/)).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText(/GPU/)).toBeVisible({ timeout: 20_000 });
  });

  test("keyboard shortcuts switch modes", async ({ page, plateId }) => {
    await page.goto(`/p/${plateId}`);
    await expect(page.getByRole("heading", { name: "Auto multi-ID" })).toBeVisible();
    await page.keyboard.press("p");
    await expect(page.getByRole("heading", { name: "Prompt" })).toBeVisible();
    await page.keyboard.press("m");
    await expect(page.getByRole("heading", { name: "Matte" })).toBeVisible();
    await page.keyboard.press("v");
    await expect(page.getByRole("heading", { name: "Auto multi-ID" })).toBeVisible();
  });

  test("typing in a number input does not trigger mode shortcut", async ({ page, plateId }) => {
    await page.goto(`/p/${plateId}`);
    // Click the TopBar Matte button rather than pressing "m" — the keyboard
    // shortcut is bound inside a useEffect that races with `goto`'s resolve,
    // so a key sent immediately after navigation can be dropped before the
    // window-level listener exists. The button is auto-waited by Playwright.
    await page
      .getByRole("navigation", { name: "Mode" })
      .getByRole("button", { name: "Matte", exact: true })
      .click();
    await expect(page.getByRole("heading", { name: "Matte" })).toBeVisible();
    // Edge thickness numeric input is visible in Matte mode.
    const num = page.locator('input[type="number"]').first();
    await num.click();
    await num.fill("");
    await page.keyboard.type("p20"); // 'p' must NOT switch to Prompt mode
    await expect(page.getByRole("heading", { name: "Matte" })).toBeVisible();
  });
});
