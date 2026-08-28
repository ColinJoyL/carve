import { expect, test } from "./fixtures";

/**
 * Smoke tests for Batch mode shell (v1).
 *
 * Verifies that:
 *  • The Batch mode toggle is present in the project view header.
 *  • Clicking it swaps the main content to the BulkBuilder.
 *  • Clicking it again restores the interactive 3-rail (Library + tabs).
 *  • The recipe form expands per row and reflects edits in the summary
 *    chips.
 *  • The Queue button is intentionally disabled in v1.
 *
 * Execution paths (auto-segment preview, point capture, queue runner) are
 * not yet wired and are not covered here.
 */
test.describe("bulk mode (shell)", () => {
  test("toggle reveals BulkBuilder without breaking interactive flow", async ({ page }) => {
    await page.goto("/projects/default");

    // Interactive default: Library + mode tabs visible.
    await expect(page.getByRole("heading", { name: "Library" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Auto" }).first()).toBeVisible();

    // Toggle Batch mode on.
    const toggle = page.getByRole("button", { name: "Batch mode" });
    await expect(toggle).toBeVisible();
    await toggle.click();

    // BulkBuilder header is visible; Library + Auto tab go away.
    await expect(page.getByRole("heading", { name: "Batch mode" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Library" })).not.toBeVisible();
    await expect(page.getByRole("button", { name: "Auto" })).not.toBeVisible();

    // Queue button exists but is disabled (intentional in v1 — no runner yet).
    const queue = page.getByRole("button", { name: /Queue .* selected/ });
    await expect(queue).toBeVisible();
    await expect(queue).toBeDisabled();

    // Toggle back to Interactive.
    await page.getByRole("button", { name: /Interactive/ }).click();
    await expect(page.getByRole("heading", { name: "Library" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Auto" }).first()).toBeVisible();
  });

  test("recipe row expands and form edits update the summary", async ({ backend, page }) => {
    // Ensure Default has at least one sequence so the builder has a row.
    // If the e2e env is freshly wiped, this test is allowed to skip rather
    // than fail — bulk mode's empty state is its own thing.
    const detail = await fetch(`${backend}/projects/default`).then((r) => r.json());
    test.skip(
      detail.sequences.length === 0,
      "Default project has no sequences; skip recipe-edit smoke",
    );

    await page.goto("/projects/default");
    await page.getByRole("button", { name: "Batch mode" }).click();
    await expect(page.getByRole("heading", { name: "Batch mode" })).toBeVisible();

    // Click the first sequence row (the chevron button) to expand.
    const firstRow = page.locator("li").filter({ has: page.locator("input[type=checkbox]") }).first();
    await firstRow.getByRole("button", { expanded: false }).click();

    // Recipe editor surfaces the Subject method radios.
    await expect(
      page.getByRole("heading", { name: "Subject method" }),
    ).toBeVisible();
    // Radio accessible-names come from the surrounding label text, which
    // includes the method's sub-copy ("text prompt (SAM 3)" / "click points
    // (SAM 2)" / "auto multi-ID"). Match against the sub-copy so each radio
    // resolves uniquely.
    await expect(firstRow.getByRole("radio", { name: /text prompt/i })).toBeVisible();
    await expect(firstRow.getByRole("radio", { name: /click points/i })).toBeVisible();
    await expect(firstRow.getByRole("radio", { name: /auto multi-id/i })).toBeVisible();

    // Switch to Prompt method — summary chip should reflect it.
    await firstRow.getByRole("radio", { name: /click points/i }).click();
    // The chips in the row header reflect the picked method. Limit the
    // assertion to the row header (not the open form) by scoping to the
    // chip-styled span via its bg-zinc-800 background class.
    await expect(
      firstRow.locator("span.bg-zinc-800\\/80").filter({ hasText: /^prompt$/ }),
    ).toBeVisible();
  });

  test("BiRefNet engine surfaces hard/soft redundancy hint", async ({ backend, page }) => {
    // Regression: when the soft-matte engine is BiRefNet, hard-mask and
    // soft-matte slots both receive the same alpha. The UI must explain this
    // so the artist doesn't tick hard-mask alone (which silently falls back
    // to pymatting and skips BiRefNet entirely).
    const detail = await fetch(`${backend}/projects/default`).then((r) => r.json());
    test.skip(
      detail.sequences.length === 0,
      "Default project has no sequences; skip BiRefNet hint smoke",
    );

    await page.goto("/projects/default");
    await page.getByRole("button", { name: "Batch mode" }).click();

    const row = page.locator("li").filter({ has: page.locator("input[type=checkbox]") }).first();
    await row.getByRole("button", { expanded: false }).click();

    // Soft-matte is ticked by default in makeDefaultRecipe; engine select is
    // visible. Switch engine to BiRefNet.
    await row.locator("select").selectOption("birefnet");

    // Hint must explain the hard/soft equivalence + pymatting fallback.
    await expect(row.getByText(/BiRefNet outputs one alpha per frame/i)).toBeVisible();
    await expect(row.getByText(/silently falls back to pymatting/i)).toBeVisible();

    // Flip back to vitmatte — hint should vanish.
    await row.locator("select").selectOption("vitmatte");
    await expect(row.getByText(/BiRefNet outputs one alpha per frame/i)).not.toBeVisible();
  });
});
