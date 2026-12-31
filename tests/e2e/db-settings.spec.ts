import { test, expect } from "./fixtures";
import { api, makeDb, rowsOf } from "./dbHelpers";

test.describe("database settings storage", () => {
  test("view settings and property formats are saved; bad values are dropped", async ({ user: page }) => {
    const db = await makeDb(page);
    const { schema } = await rowsOf(page, db.id);
    const views = schema.views.map((v: any) =>
      v.id === "v_table"
        ? {
            ...v,
            calcs: { estimate: "sum", due: "earliest", done: "percent_checked", notes: "sum", nope: "count_all" },
            freezeTo: "priority",
            wrap: ["notes", "missing"],
            verticalLines: false,
            showIcon: false,
            loadLimit: 25,
            junk: "x",
            colors: [{ id: "c1", filter: { propId: "priority", op: "is", value: "pr_high" }, color: "red", apply: "row" }, { filter: { propId: "nope", op: "is" }, color: "red" }],
          }
        : v.id === "v_board"
          ? { ...v, groupBy: "owner", hideEmptyGroups: true, groupSort: "reverse", hiddenGroups: ["st_done"], cardSize: "large", cardPreview: "cover", groupCalc: { propId: "estimate", fn: "sum" } }
          : v.id === "v_cal"
            ? { ...v, calendarMode: "week", showWeekends: false, weekStartsMonday: true }
            : v,
    );
    const properties = schema.properties.map((p: any) =>
      p.id === "estimate" ? { ...p, numberFormat: "pound", decimals: 2 } : p.id === "due" ? { ...p, dateFormat: "ymd", timeFormat: "24", visibility: "hide_empty" } : p,
    );
    await api(page, "PATCH", `databases/${db.id}`, { views, properties });
    const saved = (await rowsOf(page, db.id)).schema;
    const t = saved.views.find((v: any) => v.id === "v_table");
    expect(t.calcs).toEqual({ estimate: "sum", due: "earliest", done: "percent_checked" });
    // (notes: "sum" is not allowed on text and is dropped; "nope" is not a property.)
    expect(t.freezeTo).toBe("priority");
    expect(t.wrap).toEqual(["notes"]);
    expect(t.verticalLines).toBe(false);
    expect(t.showIcon).toBe(false);
    expect(t.loadLimit).toBe(25);
    expect(t.junk).toBeUndefined();
    expect(t.colors).toEqual([{ id: "c1", filter: { propId: "priority", op: "is", value: "pr_high" }, color: "red", apply: "row" }]);
    const b = saved.views.find((v: any) => v.id === "v_board");
    expect(b).toMatchObject({ groupBy: "owner", hideEmptyGroups: true, groupSort: "reverse", hiddenGroups: ["st_done"], cardSize: "large", cardPreview: "cover", groupCalc: { propId: "estimate", fn: "sum" } });
    const c = saved.views.find((v: any) => v.id === "v_cal");
    expect(c).toMatchObject({ calendarMode: "week", showWeekends: false, weekStartsMonday: true });
    const est = saved.properties.find((p: any) => p.id === "estimate");
    expect(est).toMatchObject({ numberFormat: "pound", decimals: 2 });
    const due = saved.properties.find((p: any) => p.id === "due");
    expect(due).toMatchObject({ dateFormat: "ymd", timeFormat: "24", visibility: "hide_empty" });
    // Relation properties can group boards, including self-relations.
    await api(page, "PATCH", `databases/${db.id}`, { views: saved.views.map((v: any) => (v.id === "v_board" ? { ...v, groupBy: "related" } : v)) });
    expect((await rowsOf(page, db.id)).schema.views.find((v: any) => v.id === "v_board").groupBy).toBe("related");
  });
});
