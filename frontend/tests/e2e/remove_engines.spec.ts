import { test, expect } from "@playwright/test";

// cascascsd — 224-frame sequence (so DiffuEraser's ≥22-frame gate is satisfied).
const PROJECT = "97ce2234df27462f82ea143439444e4f";

test("Remove engine picker exposes all four engines (VOID/DiffuEraser enabled)", async ({ page }) => {
  test.setTimeout(90_000);
  await page.goto(`/projects/${PROJECT}`);
  await expect(page.getByRole("button", { name: /^(play|pause)$/ })).toBeVisible({ timeout: 40_000 });
  await page
    .getByRole("navigation", { name: "Capability" })
    .getByRole("button", { name: "Remove", exact: true })
    .click();
  await expect(page.getByRole("heading", { name: "Object removal" })).toBeVisible();

  // All four engine buttons present; Physics (VOID) + Quality (DiffuEraser)
  // must be enabled now that the bridges are fixed and the clip is long enough.
  for (const id of ["auto", "fast", "quality", "physics"]) {
    await expect(page.getByTestId(`remove-engine-${id}`)).toBeVisible();
  }
  await expect(page.getByTestId("remove-engine-physics")).toBeEnabled();
  await expect(page.getByTestId("remove-engine-quality")).toBeEnabled();

  // Selecting Physics sticks (pressed state).
  await page.getByTestId("remove-engine-physics").click();
  await expect(page.getByTestId("remove-engine-physics")).toHaveAttribute("aria-pressed", "true");
});
