import { test, modKey, expect, signIn, newPage, editor } from "./fixtures";
import { api, dayInMonth, iso, makeDb, now, openDb, rowByTitle, rowsOf, type Db } from "./dbHelpers";
import type { Page } from "@playwright/test";

/** Set fields of the calendar view through the API. */
async function setCal(page: Page, db: Db, patch: Record<string, unknown>) {
  const { schema } = await rowsOf(page, db.id);
  await api(page, "PATCH", `databases/${db.id}`, { views: schema.views.map((v: any) => (v.id === db.views.calendar ? { ...v, ...patch } : v)) });
}

const day = (page: Page, d: string) => page.locator(`.lit-db-cal-day[data-day="${d}"]`);
const bars = (page: Page, title: string) => page.locator(".lit-db-cal-item", { has: page.locator(".lit-db-cal-item-title", { hasText: title }) });
const shownDays = (page: Page) => page.locator(".lit-db-cal-day").evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.day!));
const weekday = (d: string) => new Date(`${d}T12:00:00`).getDay();

test.describe("database calendar", () => {
  test("saved timezone drives today in calendars, filters and editor mentions", async ({ browser }) => {
    const page = await signIn(browser, "Time zone calendar");
    try {
      // At the same instant, Honolulu is still in December and Kiritimati is in January.
      await page.clock.setFixedTime(new Date("2026-12-31T11:00:00Z"));
      await api(page, "PUT", "settings", { timezone: "Pacific/Kiritimati" });
      const db = await makeDb(page, { rows: 0 });
      for (const start of ["2026-12-31", "2027-01-01"]) {
        await api(page, "POST", "pages", { parentId: db.id, title: start, props: { due: { start } } });
      }
      await setCal(page, db, { filters: [{ propId: "due", op: "is", value: "today" }] });
      await openDb(page, db, "calendar");
      await expect(day(page, "2027-01-01").locator(".lit-today")).toBeVisible();
      await expect(page.locator(".lit-db-cal-item-title")).toHaveText(["2027-01-01"]);
      await newPage(page, { title: "Mention near midnight" });
      const ed = await editor(page);
      await ed.click();
      await page.keyboard.type("due @today");
      await expect(page.locator(".bn-suggestion-menu-item[aria-selected=true]")).toContainText("Today");
      await page.keyboard.press("Enter");
      const mention = ed.locator(".lit-date-mention");
      await expect(mention).toHaveAttribute("data-date", "2027-01-01");
      await expect(mention).toHaveText("@Today");
      await mention.click();
      await expect(page.locator(".lit-date-day.lit-today")).toHaveText("1");
      await api(page, "PUT", "settings", { timezone: "Pacific/Honolulu" });
      await expect(mention).toHaveText("@Tomorrow");
      await expect(mention).toHaveAttribute("data-date", "2027-01-01");
      await openDb(page, db, "calendar");
      await expect(day(page, "2026-12-31").locator(".lit-today")).toBeVisible();
      await expect(page.locator(".lit-db-cal-item-title")).toHaveText(["2026-12-31"]);
    } finally {
      await page.context().close();
    }
  });

  test("week view, hidden weekends and weeks starting on Monday", async ({ user: page }) => {
    const db = await makeDb(page);
    await setCal(page, db, { calendarMode: "week" });
    await openDb(page, db, "calendar");
    await expect(page.locator(".lit-db-cal-day")).toHaveCount(7);
    const today = iso(now);
    let days = await shownDays(page);
    expect(days).toHaveLength(7);
    expect(days).toContain(today);
    expect(weekday(days[0])).toBe(0);
    await expect(page.locator(".lit-db-cal-weekdays > div")).toHaveText(["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]);
    const mid = new Date(`${days[3]}T12:00:00`);
    await expect(page.locator(".lit-db-cal-title")).toHaveText(mid.toLocaleDateString("en-US", { month: "long", year: "numeric" }));

    // Next week, then back with Today.
    await page.getByTitle("Next week").click();
    const next = await shownDays(page);
    expect(next[0]).toBe(iso(new Date(new Date(`${days[0]}T12:00:00`).getTime() + 7 * 86400000)));
    await page.getByTitle("Previous week").click();
    await page.getByTitle("Previous week").click();
    expect((await shownDays(page))[6]).toBe(iso(new Date(new Date(`${days[0]}T12:00:00`).getTime() - 86400000)));
    await page.locator(".lit-db-cal-today").click();
    expect(await shownDays(page)).toEqual(days);

    // Monday first, weekends hidden.
    await setCal(page, db, { calendarMode: "week", weekStartsMonday: true, showWeekends: false });
    await page.reload();
    await expect(page.locator(".lit-db-cal-weekdays > div")).toHaveText(["Mon", "Tue", "Wed", "Thu", "Fri"]);
    days = await shownDays(page);
    expect(days).toHaveLength(5);
    expect(days.map(weekday)).toEqual([1, 2, 3, 4, 5]);

    // Month view without weekends: no Saturday or Sunday anywhere.
    await setCal(page, db, { calendarMode: "month", weekStartsMonday: true, showWeekends: false });
    await page.reload();
    await expect(page.locator(".lit-db-cal-weekdays > div")).toHaveCount(5);
    days = await shownDays(page);
    expect(days.length % 5).toBe(0);
    expect(days.some((d) => weekday(d) === 0 || weekday(d) === 6)).toBe(false);
    expect(days).toContain(dayInMonth(weekday(dayInMonth(1)) === 6 ? 3 : weekday(dayInMonth(1)) === 0 ? 2 : 1));
    await expect(page.locator(".lit-db-cal-title")).toHaveText(now.toLocaleDateString("en-US", { month: "long", year: "numeric" }));

    // Monday first with weekends: the month grid starts on a Monday.
    await setCal(page, db, { weekStartsMonday: true, showWeekends: true });
    await page.reload();
    await expect(page.locator(".lit-db-cal-weekdays > div").first()).toHaveText("Mon");
    days = await shownDays(page);
    expect(weekday(days[0])).toBe(1);
    expect(days.length % 7).toBe(0);
  });

  test("a multi-day item is one bar per week; edges change start and end; the body moves it", { tag: "@browsers" }, async ({ user: page }) => {
    const db = await makeDb(page, { rows: 0 });
    await api(page, "POST", "pages", { parentId: db.id, title: "Trip", props: { due: { start: dayInMonth(3), end: dayInMonth(17) } } });
    await api(page, "POST", "pages", { parentId: db.id, title: "Short", props: { due: { start: dayInMonth(10), end: dayInMonth(11) } } });
    await api(page, "POST", "pages", { parentId: db.id, title: "Meeting", props: { due: { start: `${dayInMonth(20)}T09:00`, end: `${dayInMonth(21)}T17:00` } } });
    await openDb(page, db, "calendar");

    // One bar per week row the range touches, covering each day once.
    const trip = bars(page, "Trip");
    await expect(trip.first()).toBeVisible();
    const covered = (await trip.evaluateAll((els) => els.flatMap((e) => (e as HTMLElement).dataset.days!.split(" ")))).sort();
    expect(covered).toEqual(Array.from({ length: 15 }, (_, i) => dayInMonth(3 + i)));
    const weeksTouched = await page.locator(".lit-db-cal-week").evaluateAll(
      (els, [a, b]) => els.filter((w) => (w as HTMLElement).dataset.days!.split(" ").some((d) => d >= a && d <= b)).length,
      [dayInMonth(3), dayInMonth(17)],
    );
    await expect(trip).toHaveCount(weeksTouched);
    // A bar spans its days: wider than one day cell.
    const seg = page.locator(`.lit-db-cal-item[data-days~="${dayInMonth(10)}"]`, { hasText: "Trip" });
    const days = (await seg.getAttribute("data-days"))!.split(" ").length;
    const cellW = (await day(page, dayInMonth(10)).boundingBox())!.width;
    if (days > 1) expect((await seg.boundingBox())!.width).toBeGreaterThan(cellW * (days - 1));

    // Drag the end edge of "Short" two days later, then its start edge two days earlier.
    const dragEdge = async (title: string, edge: "start" | "end", to: string) => {
      const bar = bars(page, title).first();
      await bar.hover();
      const handle = (await (edge === "start" ? bars(page, title).first() : bars(page, title).last()).locator(`.lit-edge-${edge}`).boundingBox())!;
      await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
      await page.mouse.down();
      const target = (await day(page, to).boundingBox())!;
      await page.mouse.move(target.x + target.width / 2, target.y + 14, { steps: 6 });
      await page.mouse.up();
    };
    await dragEdge("Short", "end", dayInMonth(13));
    await expect.poll(async () => (await rowByTitle(page, db.id, "Short"))?.props.due).toEqual({ start: dayInMonth(10), end: dayInMonth(13) });
    await dragEdge("Short", "start", dayInMonth(8));
    await expect.poll(async () => (await rowByTitle(page, db.id, "Short"))?.props.due).toEqual({ start: dayInMonth(8), end: dayInMonth(13) });
    await page.keyboard.press(`${await modKey(page)}+z`);
    await expect.poll(async () => (await rowByTitle(page, db.id, "Short"))?.props.due).toEqual({ start: dayInMonth(10), end: dayInMonth(13) });
    await page.keyboard.press(`${await modKey(page)}+Shift+z`);
    await expect.poll(async () => (await rowByTitle(page, db.id, "Short"))?.props.due).toEqual({ start: dayInMonth(8), end: dayInMonth(13) });
    // Times stay when an edge moves.
    await dragEdge("Meeting", "end", dayInMonth(23));
    await expect
      .poll(async () => (await rowByTitle(page, db.id, "Meeting"))?.props.due)
      .toEqual({ start: `${dayInMonth(20)}T09:00`, end: `${dayInMonth(23)}T17:00` });

    // Dragging the body by its first day moves the whole range.
    await page.mouse.move(0, 0);
    await bars(page, "Short").first().dragTo(day(page, dayInMonth(15)), { sourcePosition: { x: 8, y: 8 }, targetPosition: { x: 20, y: 14 } });
    await expect.poll(async () => (await rowByTitle(page, db.id, "Short"))?.props.due).toEqual({ start: dayInMonth(15), end: dayInMonth(20) });
    await page.keyboard.press(`${await modKey(page)}+z`);
    await expect.poll(async () => (await rowByTitle(page, db.id, "Short"))?.props.due).toEqual({ start: dayInMonth(8), end: dayInMonth(13) });
    await page.keyboard.press(`${await modKey(page)}+Shift+z`);
    await expect.poll(async () => (await rowByTitle(page, db.id, "Short"))?.props.due).toEqual({ start: dayInMonth(15), end: dayInMonth(20) });
  });

});
