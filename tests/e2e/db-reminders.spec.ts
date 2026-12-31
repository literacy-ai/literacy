// Reminders on a database Date property: set from the date picker's Remind row, kept when the date changes.
import { test, expect } from "./fixtures";
import { cell, makeDb, openDb, popover, rowByTitle } from "./dbHelpers";

test("a date cell sets a reminder, shows it, and keeps it when the time is turned on", async ({ user: page }) => {
  const me = (await (await page.request.get("/auth/me")).json()).user as { id: string };
  const db = await makeDb(page, { rows: 1 });
  await openDb(page, db);
  const T = "Alpha task";
  const due = async () => (await rowByTitle(page, db.id, T))?.props.due;

  // Remind: 1 day before (9:00 AM)
  await cell(page, T, "due").click();
  const picker = popover(page);
  await expect(picker.locator(".lit-db-remind-row")).toContainText("None");
  await picker.getByRole("button", { name: "Remind" }).click();
  await popover(page).locator(".lit-menu-item", { hasText: "1 day before (9:00 AM)" }).click();
  await expect(picker.locator(".lit-db-remind-row")).toContainText("1 day before (9:00 AM)");

  await expect.poll(async () => (await due())?.reminder).toBe("1d");
  const v = await due();
  expect(v.tz).toBeTruthy();
  expect(v.by).toBe(me.id);

  // The cell shows an alarm clock after the date.
  await page.keyboard.press("Escape");
  await expect(page.locator(".lit-popover")).toHaveCount(0);
  await expect(cell(page, T, "due").getByRole("img", { name: "Reminder: 1 day before (9:00 AM)" })).toBeVisible();

  // Turning the time on keeps the reminder, its zone and its owner ("1 day before" fits both).
  await cell(page, T, "due").click();
  await popover(page).getByText("Include time").click();
  await expect.poll(async () => (await due())?.start).toContain("T09:00");
  const timed = await due();
  expect(timed).toMatchObject({ reminder: "1d", tz: v.tz, by: me.id });
  await expect(popover(page).locator(".lit-db-remind-row")).toContainText("1 day before");

  // None removes it.
  await popover(page).getByRole("button", { name: "Remind" }).click();
  await popover(page).locator(".lit-menu-item", { hasText: /^None$/ }).click();
  await expect.poll(async () => (await due())?.reminder).toBeUndefined();
  expect((await due()).start).toContain("T09:00");
});
