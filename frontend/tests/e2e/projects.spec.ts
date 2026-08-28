import { expect, test } from "./fixtures";

test.describe("projects (v3 UX)", () => {
  test("/projects renders and lists at least the Default project", async ({ page, backend }) => {
    await expect(async () => {
      const r = await fetch(`${backend}/projects`);
      expect(r.ok).toBe(true);
      const j = await r.json();
      expect(j.projects.some((p: { id: string }) => p.id === "default")).toBe(true);
    }).toPass();

    await page.goto("/projects");
    await expect(page.getByText("projects", { exact: false })).toBeVisible();
    // Default project tile shows up with its name + plate count.
    await expect(page.getByText("Default", { exact: true }).first()).toBeVisible();
  });

  test("creates a project via API, lists it, deletes it", async ({ backend }) => {
    const name = `e2e_project_${Date.now()}`;
    const create = await fetch(`${backend}/projects`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, frame_rate: 25 }),
    });
    expect(create.ok).toBe(true);
    const created = await create.json();
    expect(created.name).toBe(name);
    expect(created.frame_rate).toBe(25);

    const list = await fetch(`${backend}/projects`).then((r) => r.json());
    expect(list.projects.find((p: { id: string }) => p.id === created.id)).toBeDefined();

    const del = await fetch(`${backend}/projects/${created.id}`, { method: "DELETE" });
    expect(del.ok).toBe(true);
    const after = await fetch(`${backend}/projects`).then((r) => r.json());
    expect(after.projects.find((p: { id: string }) => p.id === created.id)).toBeUndefined();
  });

  test("/projects/default loads with library rail + player", async ({ page }) => {
    await page.goto("/projects/default");
    // 3-rail layout: Library header on the left, mode tabs on the right.
    await expect(page.getByRole("heading", { name: "Library" })).toBeVisible();
    // Mode tabs (Auto/Prompt/Search/Matte) live in the right rail.
    await expect(page.getByRole("button", { name: "Auto" }).first()).toBeVisible();
    await expect(page.getByRole("button", { name: "Matte" }).first()).toBeVisible();
  });
});
