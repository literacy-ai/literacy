import { test, expect } from "./fixtures";
import type { Locator, Page } from "@playwright/test";
import { api, makeDb, O, openDb, popover, rowByTitle, rowsOf, saveRules, tableTitles, viewOf, type Db } from "./dbHelpers";

const advPop = (page: Page) => page.locator(".lit-db-advpop");
const rules = (page: Page) => advPop(page).locator(".lit-db-adv-rule");
const advChip = (page: Page) => page.locator(".lit-db-filterbar .lit-db-chip-adv");

async function setView(page: Page, db: Db, patch: Record<string, unknown>, viewId = "v_table") {
  const { schema } = await rowsOf(page, db.id);
  await api(page, "PATCH", `databases/${db.id}`, { views: schema.views.map((v: any) => (v.id === viewId ? { ...v, ...patch } : v)) });
}

async function pick(page: Page, button: Locator, label: string) {
  await button.click();
  await popover(page).getByRole("button", { name: label, exact: true }).click();
}

/** Property, then one option as the value (select and status). */
async function selectRule(page: Page, rule: Locator, prop: string, option: string) {
  await pick(page, rule.getByRole("button", { name: "Property" }), prop);
  await rule.getByRole("button", { name: "Value" }).click();
  await page.locator(".lit-db-filterpop .lit-db-pickrow", { hasText: option }).click();
  await page.keyboard.press("Escape");
  await expect(rule.getByRole("button", { name: "Value" })).toContainText(option);
}

async function ruleMenu(page: Page, rule: Locator, item: string) {
  await rule.getByRole("button", { name: "More actions" }).click();
  await popover(page).getByRole("button", { name: item, exact: true }).click();
}

/** A simple filter that every row passes, so the filter bar shows. */
const allRows = { propId: "title", op: "contains", value: "task" };

test.describe("advanced filters", () => {
  test("rules joined by And / Or, groups, rule menu, saved, deleted", async ({ user: page }) => {
    const db = await makeDb(page);
    await setView(page, db, { filters: [allRows] });
    await openDb(page, db);
    await expect.poll(() => tableTitles(page)).toEqual(["Alpha task", "Beta task", "Gamma task"]);

    // "+ Add filter" ends with "Add advanced filter": a panel with one rule, starting with "Where".
    await page.locator(".lit-db-filterbar .lit-db-chip-add").click();
    await popover(page).getByRole("button", { name: "Add advanced filter" }).click();
    await expect(advPop(page)).toBeVisible();
    await expect(rules(page)).toHaveCount(1);
    await expect(advPop(page).locator(".lit-db-adv-conj").first()).toHaveText("Where");
    await expect(advChip(page)).toHaveText(/1 rule/);

    await selectRule(page, rules(page).first(), "Priority", "Low");
    await expect.poll(() => tableTitles(page)).toEqual(["Beta task"]);

    // Second rule: And by default (nothing matches), then Or.
    await advPop(page).locator(".lit-db-adv-add").last().click();
    await popover(page).getByRole("button", { name: "Add filter rule", exact: true }).click();
    await expect(rules(page)).toHaveCount(2);
    await selectRule(page, rules(page).nth(1), "Status", "Done");
    await expect.poll(() => tableTitles(page)).toEqual([]);
    await pick(page, advPop(page).getByRole("button", { name: "And or Or" }), "Or");
    await expect.poll(() => tableTitles(page)).toEqual(["Beta task", "Gamma task"]);
    await expect(advChip(page)).toHaveText(/2 rules/);

    // Turn the second rule into a group, then add "Estimate < 5" inside it: Done and < 5 drops Gamma (8).
    await ruleMenu(page, rules(page).nth(1), "Turn into filter group");
    const group = advPop(page).locator(".lit-db-adv-group-body").first();
    await expect(group.locator(".lit-db-adv-rule")).toHaveCount(1);
    await expect.poll(() => tableTitles(page)).toEqual(["Beta task", "Gamma task"]);
    await group.locator(".lit-db-adv-add").click();
    await popover(page).getByRole("button", { name: "Add filter rule", exact: true }).click();
    const est = group.locator(".lit-db-adv-rule").nth(1);
    await pick(page, est.getByRole("button", { name: "Property" }), "Estimate");
    await pick(page, est.getByRole("button", { name: "Operator" }), "<");
    await est.locator("input").fill("5");
    await expect.poll(() => tableTitles(page)).toEqual(["Beta task"]);
    await expect(group.locator(".lit-db-adv-conj").nth(1).getByRole("button", { name: "And or Or" })).toHaveText("And");

    // Groups nest 3 levels: a level-3 group has no "Add filter group" and no "Turn into filter group".
    await group.locator(".lit-db-adv-add").last().click();
    await popover(page).getByRole("button", { name: "Add filter group", exact: true }).click();
    const inner = group.locator(".lit-db-adv-group-body");
    await expect(inner).toHaveCount(1);
    await inner.locator(".lit-db-adv-add").click();
    await expect(popover(page).getByRole("button", { name: "Add filter rule", exact: true })).toBeVisible();
    await expect(popover(page).getByRole("button", { name: "Add filter group" })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await inner.locator(".lit-db-adv-rule").getByRole("button", { name: "More actions" }).click();
    await expect(popover(page).getByRole("button", { name: "Duplicate filter" })).toBeVisible();
    await expect(popover(page).getByRole("button", { name: "Turn into filter group" })).toHaveCount(0);
    await page.keyboard.press("Escape");
    // The inner group's rule (Name contains, empty) is incomplete, so it filters nothing.
    await expect.poll(() => tableTitles(page)).toEqual(["Beta task"]);
    await expect(advChip(page)).toHaveText(/4 rules/);

    // Duplicate and delete a rule.
    await ruleMenu(page, rules(page).first(), "Duplicate filter");
    await expect(advChip(page)).toHaveText(/5 rules/);
    await ruleMenu(page, rules(page).nth(1), "Delete filter");
    await expect(advChip(page)).toHaveText(/4 rules/);
    await expect.poll(() => tableTitles(page)).toEqual(["Beta task"]);

    await page.keyboard.press("Escape");
    expect((await viewOf(page, db.id, "v_table")).advanced).toBeUndefined();
    await saveRules(page);
    // Saved by the server, nested as built.
    await expect
      .poll(async () => (await viewOf(page, db.id, "v_table")).advanced)
      .toEqual({
        op: "or",
        items: [
          { propId: "priority", op: "is", value: [O.low.id] },
          {
            op: "and",
            items: [
              { propId: "status", op: "is", value: [O.done.id] },
              { propId: "estimate", op: "lt", value: 5 },
              { op: "and", items: [{ propId: "title", op: "contains" }] },
            ],
          },
        ],
      });
    await page.reload();
    await expect.poll(() => tableTitles(page)).toEqual(["Beta task"]);

    // Delete filter on the advanced filter removes it; the simple filter stays.
    await advChip(page).click();
    await advPop(page).getByRole("button", { name: "Delete filter", exact: true }).last().click();
    await expect(advChip(page)).toHaveCount(0);
    await expect.poll(() => tableTitles(page)).toEqual(["Alpha task", "Beta task", "Gamma task"]);
    expect((await viewOf(page, db.id, "v_table")).advanced).toBeDefined();
    await saveRules(page);
    await expect.poll(async () => (await viewOf(page, db.id, "v_table")).advanced).toBeUndefined();
  });

  test("server keeps 3 levels and valid rules; new rows follow a top-level And", async ({ user: page }) => {
    const db = await makeDb(page);
    const deep = { op: "and", items: [{ op: "or", items: [{ op: "and", items: [{ op: "and", items: [{ propId: "status", op: "is_empty" }] }] }] }] };
    await setView(page, db, {
      filters: [allRows],
      advanced: { op: "and", items: [{ propId: "priority", op: "is", value: [O.low.id] }, { propId: "nope", op: "is" }, { propId: "status", op: "bad" }, deep] },
    });
    const v = await viewOf(page, db.id, "v_table");
    expect(v.advanced).toEqual({
      op: "and",
      items: [{ propId: "priority", op: "is", value: [O.low.id] }, { op: "and", items: [{ op: "or", items: [] }] }],
    });

    await openDb(page, db);
    await expect.poll(() => tableTitles(page)).toEqual(["Beta task"]);
    await page.locator(".lit-db-newrow").click();
    await page.keyboard.type("Advanced default");
    await page.keyboard.press("Enter");
    await expect.poll(async () => (await rowByTitle(page, db.id, "Advanced default"))?.props.priority).toBe(O.low.id);

    // Or groups can't say what a new row needs: no default.
    await setView(page, db, { advanced: { op: "or", items: [{ propId: "priority", op: "is", value: [O.high.id] }] } });
    await page.reload();
    await page.locator(".lit-db-newrow").click();
    await page.keyboard.type("Or default");
    await page.keyboard.press("Enter");
    await expect.poll(async () => !!(await rowByTitle(page, db.id, "Or default"))).toBe(true);
    expect((await rowByTitle(page, db.id, "Or default"))?.props.priority).toBeUndefined();
  });
});
