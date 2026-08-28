import { test, expect } from "./fixtures";

/** Switch mode via the TopBar nav button. Clicks are more robust than
 *  `page.keyboard.press(...)` for this race: the keyboard hook binds inside
 *  a `useEffect` (post-hydration), so a keystroke fired ms after
 *  `page.goto()` resolves can either be lost (listener not bound yet) OR
 *  stomped by the async restore-most-recent-mode useEffect that resolves a
 *  few hundred ms later. A button click goes through Playwright's
 *  actionability checks AND directly invokes `setModeWithIntent`, which
 *  flips `userTouchedModeRef` so the restore can't override. */
async function switchMode(page: import("@playwright/test").Page, mode: "Auto" | "Prompt" | "Search" | "Matte") {
  await page
    .getByRole("navigation", { name: "Mode" })
    .getByRole("button", { name: mode, exact: true })
    .click();
}

async function runAutoAndWait(page: import("@playwright/test").Page) {
  // Force Auto mode — the editor now restores to the mode of the most-recent
  // succeeded job, which means a plate with prior matte/search/prompt work
  // doesn't land on Auto by default. Clicking the TopBar Auto button is the
  // production-correct path too.
  await switchMode(page, "Auto");
  await expect(page.getByRole("heading", { name: "Auto multi-ID" })).toBeVisible();
  await page.getByRole("button", { name: /Run auto-segment/ }).click();
  await expect(page.locator('button[aria-label^="layer "]').first()).toBeVisible({
    timeout: 90_000,
  });
}

test.describe("end-to-end flows", () => {
  test("Auto → pick layer → Matte → run produces alpha downloads", async ({ page, plateId }) => {
    test.setTimeout(240_000);
    await page.goto(`/p/${plateId}`);
    await expect(page.getByRole("heading", { name: "Auto multi-ID" })).toBeVisible();

    await runAutoAndWait(page);

    const thumbs = page.locator('button[aria-label^="layer "]');
    expect(await thumbs.count()).toBeGreaterThan(5);

    await thumbs.first().click({ force: true });
    await expect(page.getByRole("heading", { name: /^Layer \d+$/ })).toBeVisible({ timeout: 5_000 });
    await page.getByRole("button", { name: /^Send to Matte/ }).click();

    await expect(page.getByRole("heading", { name: "Matte" })).toBeVisible();
    await expect(page.getByText(/No source masks yet/)).toBeHidden();

    // Click the Run button (works regardless of engine — label includes engine name)
    await page.getByRole("button", { name: /^Run / }).click();
    await expect(page.locator('a[href*="alpha.exr"]')).toBeVisible({ timeout: 60_000 });
    await expect(page.locator('a[href*="alpha.png"]')).toBeVisible();
  });

  test("Prompt panel renders idle state after switching to mode", async ({ page, plateId }) => {
    test.setTimeout(60_000);
    await page.goto(`/p/${plateId}`);
    await switchMode(page, "Prompt");
    await expect(page.getByRole("heading", { name: "Prompt" })).toBeVisible();
    // New polished prompt panel uses "click — include this area" instead.
    await expect(page.getByText(/include this area/)).toBeVisible();
  });

  test("Matte without a source: Run is always enabled, falls through to BiRefNet", async ({ page, plateId }) => {
    // New behaviour: the Run button is no longer gated by "needs a source
    // mask". Pressing Run with no source kicks off BiRefNet's trimap-free
    // pipeline — the one-button matte the lead asked for.
    await page.goto(`/p/${plateId}`);
    await switchMode(page, "Matte");
    // Default engine is pymatting → empty queue still shows the empty-state
    // guidance, but the Run button is enabled regardless.
    await expect(page.getByText(/No source masks yet/)).toBeVisible();
    await expect(page.getByRole("button", { name: /^Run / })).toBeEnabled();

    // Switching to BiRefNet (Auto) hides the guidance — Run stays enabled.
    await page.getByRole("button", { name: "Auto", exact: true }).last().click();
    await expect(page.getByText(/No source masks yet/)).toBeHidden();
    await expect(page.getByRole("button", { name: /^Run / })).toBeEnabled();
  });

  test("Matte source queue accumulates + can be deleted", async ({ page, plateId }) => {
    test.setTimeout(240_000);
    await page.goto(`/p/${plateId}`);
    await runAutoAndWait(page);

    // Send first layer to Matte
    const layerThumbs = page.locator('button[aria-label^="layer "]');
    await layerThumbs.first().click({ force: true });
    await expect(page.getByRole("heading", { name: /^Layer \d+$/ })).toBeVisible({ timeout: 5_000 });
    await page.getByRole("button", { name: /^Send to Matte/ }).click();
    await expect(page.getByRole("heading", { name: "Matte" })).toBeVisible();

    // Queue has 1 entry (count visible in section header)
    await expect(page.getByText(/Sources · 1/)).toBeVisible();

    // Go back to Auto, send a second layer
    await switchMode(page, "Auto");
    await layerThumbs.nth(1).click({ force: true });
    await page.getByRole("button", { name: /^Send to Matte/ }).click();
    await expect(page.getByRole("heading", { name: "Matte" })).toBeVisible();
    await expect(page.getByText(/Sources · 2/)).toBeVisible();

    // Delete the first source (the older one — its remove button)
    const removeButtons = page.locator('button[aria-label^="remove "]');
    expect(await removeButtons.count()).toBe(2);
    await removeButtons.first().click();
    await expect(page.getByText(/Sources · 1/)).toBeVisible();
  });

  test("Search mode: text 'person' returns instances + Send to Matte queues source", async ({ page, plateId }) => {
    test.setTimeout(120_000);
    await page.goto(`/p/${plateId}`);
    await switchMode(page, "Search");
    await expect(page.getByRole("heading", { name: "Search" })).toBeVisible();

    // Type "person" and Run
    const input = page.getByPlaceholder(/the man in the red shirt/i);
    await input.fill("person");
    await page.getByRole("button", { name: /^Run$/ }).click();

    // Instance thumbnails appear once the search succeeds. SAM 3's first call
    // can take 30–60 s on a cold predictor — give it room.
    const instThumbs = page.locator('button:has(img[alt^="instance "])');
    await expect(instThumbs.first()).toBeVisible({ timeout: 90_000 });
    expect(await instThumbs.count()).toBeGreaterThan(0);

    // Send first instance to Matte
    await page.getByRole("button", { name: /Send to Matte/ }).click();
    await expect(page.getByRole("heading", { name: "Matte" })).toBeVisible();
    await expect(page.getByText(/Sources · 1/)).toBeVisible();
  });

  test("BiRefNet runs matte without any source", async ({ page, plateId }) => {
    test.setTimeout(120_000);
    await page.goto(`/p/${plateId}`);
    await switchMode(page, "Matte");
    // Switch to BiRefNet
    await page.getByRole("button", { name: "Auto", exact: true }).last().click();
    await page.getByRole("button", { name: /^Run / }).click();
    await expect(page.locator('a[href*="alpha.exr"]')).toBeVisible({ timeout: 60_000 });
  });
});
