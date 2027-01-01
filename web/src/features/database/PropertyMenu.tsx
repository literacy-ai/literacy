// Property header menu (Edit property, Change type, Filter, Sort, Group, Calculate, Freeze,
// Hide, Wrap text, Insert left / right, Duplicate, Delete), the Edit property panel (name, type,
// number and date formats, options), the Calculate menu and the "add property" menu.
import { useLayoutEffect, useRef, useState } from "react";
import { useSubmenu } from "../../components/menuKeys";
import { isPhone } from "../../lib/phone";
import { MenuDivider, MenuItem, Popover } from "../../components/Popover";
import { I } from "../../components/Icons";
import {
  TITLE_PROP_ID,
  type CalcFn,
  type DatabaseSchema,
  type DatabaseView,
  type PropType,
  type PropVisibility,
  type PropertyDef,
  type SelectOption,
  type StatusGroup,
} from "../../../../shared/types";
import {
  CALC_LABEL,
  calcGroups,
  calcOf,
  canGroupBy,
  DATE_FORMATS,
  defaultStatusOptions,
  isSelectType,
  newId,
  NUMBER_FORMATS,
  orderedProps,
  randomColor,
  STATUS_GROUPS,
  statusGroupOf,
  TYPE_LABEL,
  TYPE_ORDER,
  uniqueName,
  withStatusGroups,
} from "./model";
import { updateSchema, updateView } from "./data";
import { DI, PropIcon } from "./icons";
import { OptionMenu, RelationTargetList, Tag } from "./cells";

/** Like MenuItem, but hands the clicked element to the handler (used to anchor submenus). */
export function SubMenuItem({ icon, label, hint, onClick }: { icon?: React.ReactNode; label: React.ReactNode; hint?: React.ReactNode; onClick: (e: React.MouseEvent<HTMLElement>) => void }) {
  return (
    <button className="lit-menu-item" aria-haspopup="menu" onClick={onClick}>
      {icon && <span className="lit-menu-icon">{icon}</span>}
      <span className="lit-menu-label">{label}</span>
      {hint && <span className="lit-menu-hint">{hint}</span>}
    </button>
  );
}

/** A menu row with a label and a switch on the right. */
export function ToggleItem({ icon, label, value, onChange }: { icon?: React.ReactNode; label: string; value: boolean; onChange: (v: boolean) => void }) {
  return (
    <button className="lit-menu-item" role="switch" aria-checked={value} onClick={() => onChange(!value)}>
      {icon && <span className="lit-menu-icon">{icon}</span>}
      <span className="lit-menu-label">{label}</span>
      <span className={`lit-switch ${value ? "lit-on" : ""}`}>
        <span />
      </span>
    </button>
  );
}

function setProp(dbId: string, propId: string, patch: Partial<PropertyDef>) {
  return updateSchema(dbId, (s) => ({ ...s, properties: s.properties.map((p) => (p.id === propId ? { ...p, ...patch } : p)) }));
}

export function changeType(dbId: string, prop: PropertyDef, type: PropType) {
  if (prop.type === type) return;
  const patch: Partial<PropertyDef> = { type };
  if (isSelectType(type)) {
    const opts = prop.options ?? [];
    patch.options = type === "status" && !opts.length && !isSelectType(prop.type) ? defaultStatusOptions() : opts;
    if (type === "status") patch.options = withStatusGroups(patch.options);
  }
  if (type === "number") patch.numberFormat = prop.numberFormat ?? "number";
  return setProp(dbId, prop.id, patch);
}

const DECIMALS = [0, 1, 2, 3, 4, 5, 6, 7, 8];
const VISIBILITY: { id: PropVisibility; label: string }[] = [
  { id: "show", label: "Always show" },
  { id: "hide_empty", label: "Hide when empty" },
  { id: "hide", label: "Always hide" },
];

/** Delete a property and every reference to it in the views. */
function deleteProperty(dbId: string, propId: string) {
  return updateSchema(dbId, (s) => ({
    ...s,
    properties: s.properties.filter((p) => p.id !== propId),
    views: s.views.map((v) => {
      const calcs = { ...v.calcs };
      delete calcs[propId];
      return {
        ...v,
        filters: v.filters.filter((f) => f.propId !== propId),
        sorts: v.sorts.filter((x) => x.propId !== propId),
        hidden: v.hidden.filter((h) => h !== propId),
        order: v.order.filter((o) => o !== propId),
        calcs,
        wrap: v.wrap?.filter((w) => w !== propId),
        freezeTo: v.freezeTo === propId ? undefined : v.freezeTo,
        groupBy: v.groupBy === propId ? undefined : v.groupBy,
        dateProp: v.dateProp === propId ? undefined : v.dateProp,
      };
    }),
  }));
}

function duplicateProperty(dbId: string, schema: DatabaseSchema, prop: PropertyDef) {
  const copy: PropertyDef = {
    ...prop,
    id: newId(),
    name: uniqueName(prop.name, schema.properties.map((p) => p.name)),
    options: prop.options?.map((o) => ({ ...o })),
  };
  return updateSchema(dbId, (s) => {
    const i = s.properties.findIndex((p) => p.id === prop.id);
    const props = [...s.properties];
    props.splice(i + 1, 0, copy);
    // Right after the original in every view that orders its columns.
    const views = s.views.map((v) => {
      const order = orderedProps(s, v).map((p) => p.id).filter((id) => id !== copy.id);
      order.splice(order.indexOf(prop.id) + 1, 0, copy.id);
      return { ...v, order };
    });
    return { ...s, properties: props, views };
  });
}

/** "Are you sure?" before deleting a property. */
function ConfirmDelete({ name, onConfirm, onClose }: { name: string; onConfirm: () => void; onClose: () => void }) {
  return (
    <Popover anchor={new DOMRect(0, 0, 0, 0)} placement="center" onClose={onClose} width={300} className="lit-db-confirm">
      <div className="lit-db-confirm-text" role="alertdialog" aria-label="Delete property">
        Delete “{name}”? You can restore this property and its values from View settings for 30 days.
      </div>
      <div className="lit-db-confirm-buttons">
        <button className="lit-db-confirm-danger" autoFocus onClick={onConfirm}>
          Delete property
        </button>
        <button className="lit-db-confirm-cancel" onClick={onClose}>
          Cancel
        </button>
      </div>
    </Popover>
  );
}

/** Calculate menu: None, then "Count", "Percent" and "More options" submenus. */
export function CalcMenu({
  dbId,
  view,
  prop,
  anchor,
  onClose,
  placement = "bottom-start",
  focusMenu = true,
  onPick = onClose,
}: {
  dbId: string;
  view: DatabaseView;
  prop: PropertyDef;
  anchor: HTMLElement | DOMRect;
  onClose: () => void;
  placement?: "bottom-start" | "right-start";
  focusMenu?: boolean;
  onPick?: () => void;
}) {
  const group = useSubmenu();
  const current = Number(group.anchor?.dataset.group);
  const cur = calcOf(view, prop.id);
  const set = (fn: CalcFn) => {
    updateView(dbId, view.id, (v) => ({ calcs: { ...v.calcs, [prop.id]: fn } }));
    onPick();
  };
  const groups = calcGroups(prop.type);
  return (
    <Popover focusMenu={focusMenu} anchor={anchor} placement={placement} onClose={onClose} width={200} className="lit-db-calcmenu">
      <MenuItem label="None" hint={cur === "none" ? <DI.Check size={14} /> : undefined} onClick={() => set("none")} />
      {groups.map((g, i) => (
        <button
          key={g.label}
          className={`lit-menu-item ${current === i ? "lit-active" : ""}`}
          {...group.trigger}
          data-group={i}
          aria-expanded={current === i}
        >
          <span className="lit-menu-label">{g.label}</span>
          <span className="lit-menu-hint">{g.fns.includes(cur) ? <DI.Check size={14} /> : <span className="lit-db-sub-arrow">›</span>}</span>
        </button>
      ))}
      {group.anchor && groups[current] && (
        <Popover anchor={group.anchor} placement="right-start" onClose={group.close} width={220}>
          <div {...group.panel}>
            {groups[current].fns.map((fn) => (
              <MenuItem key={fn} label={CALC_LABEL[fn]} hint={cur === fn ? <DI.Check size={14} /> : undefined} onClick={() => set(fn)} />
            ))}
          </div>
        </Popover>
      )}
    </Popover>
  );
}

/** The type list (Change type, Insert left / right). */
function TypeList({ current, onPick, focus = true }: { current?: PropType; focus?: boolean; onPick: (t: PropType) => void }) {
  const [q, setQ] = useState("");
  const types = TYPE_ORDER.filter((t) => TYPE_LABEL[t].toLowerCase().includes(q.trim().toLowerCase()));
  return (
    <>
      <div className="lit-db-menu-input">
        <input
          className="lit-input"
          // Phones: the keyboard would cover the types.
          autoFocus={focus && !isPhone()}
          placeholder="Search for a property type..."
          value={q}
          onChange={(e) => setQ(e.target.value)}
          data-menu-search
        />
      </div>
      <div className="lit-menu-label-row">Type</div>
      {types.map((t) => (
        <MenuItem key={t} icon={<PropIcon type={t} />} label={TYPE_LABEL[t]} hint={current === t ? <DI.Check size={14} /> : undefined} onClick={() => onPick(t)} />
      ))}
    </>
  );
}

type Sub = "type" | "format" | "decimals" | "dateformat" | "timeformat" | "relation" | "sort" | "calc" | "insert-left" | "insert-right" | "visibility" | null;

/**
 * A property's menu. With a view, use the column menu, whose "Edit property" opens
 * the property panel in place. Without one (the row page): the property panel directly.
 */
export function PropertyMenu({
  dbId,
  schema,
  view,
  prop,
  anchor,
  onClose,
  onAddFilter,
  focusName,
  onCreated,
}: {
  dbId: string;
  schema: DatabaseSchema;
  view?: DatabaseView;
  prop: PropertyDef;
  anchor: HTMLElement | DOMRect;
  onClose: () => void;
  onAddFilter?: (propId: string) => void;
  focusName?: boolean;
  /** A property was inserted left or right of this one. */
  onCreated?: (prop: PropertyDef) => void;
}) {
  const isTitle = prop.id === TITLE_PROP_ID;
  const [name, setName] = useState(prop.name);
  const nameRef = useRef(name);
  nameRef.current = name;
  // A just-created property opens in the Edit property panel, ready to be named.
  const [mode, setMode] = useState<"menu" | "edit">(view && !focusName ? "menu" : "edit");
  const [sub, setSub] = useState<{ kind: Sub; el: HTMLElement; focus?: boolean } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  // A new property's name is its type ("Number"): selected, so typing replaces it.
  const nameInput = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    if (!focusName) return;
    nameInput.current?.focus();
    nameInput.current?.select();
  }, [focusName]);

  const saveName = () => {
    const n = nameRef.current.trim();
    if (n && n !== prop.name) setProp(dbId, prop.id, { name: n });
  };
  const close = () => {
    saveName();
    onClose();
  };
  const openSub = (kind: Sub) => (e: React.MouseEvent) => setSub({ kind, el: e.currentTarget as HTMLElement, focus: true });
  const hoverSub = (kind: Sub) => (e: React.MouseEvent) => setSub({ kind, el: e.currentTarget as HTMLElement });
  const noSub = () => sub && setSub(null);

  const insert = (side: "left" | "right", type: PropType) => {
    if (!view) return;
    const np = newProperty(schema, type);
    updateSchema(dbId, (s) => {
      const order = orderedProps(s, view).map((p) => p.id);
      const i = order.indexOf(prop.id);
      order.splice(side === "left" ? i : i + 1, 0, np.id);
      return { ...s, properties: [...s.properties, np], views: s.views.map((v) => (v.id === view.id ? { ...v, order } : v)) };
    });
    close();
    onCreated?.(np);
  };

  const nameRow = (
    <div className="lit-db-menu-input lit-db-name-row">
      <span className="lit-db-name-icon">
        <PropIcon type={prop.type} title={isTitle} />
      </span>
      <input
        ref={nameInput}
        className="lit-input"
        value={name}
        dir="auto"
        aria-label="Property name"
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") close();
        }}
        onBlur={saveName}
      />
    </div>
  );
  const wrapped = !!view && (!!view.wrapAll || !!view.wrap?.includes(prop.id));
  const frozenHere = !!view && view.freezeTo === prop.id;
  const fn = view ? calcOf(view, prop.id) : "none";

  const deleteItem = !isTitle && (
    <MenuItem icon={<I.Trash />} danger label="Delete property" onClick={() => setConfirmDelete(true)} />
  );
  const duplicateItem = !isTitle && (
    <MenuItem
      icon={<DI.Duplicate />}
      label="Duplicate property"
      onClick={() => {
        duplicateProperty(dbId, schema, prop);
        close();
      }}
    />
  );

  return (
    <Popover focusMenu={!focusName} anchor={anchor} onClose={close} width={245} className="lit-db-propmenu">
      {mode === "menu" && view ? (
        <>
          {nameRow}
          {isTitle ? (
            <ToggleItem icon={<I.Page />} label="Show page icon" value={view.showIcon !== false}
              onChange={showIcon => updateView(dbId, view.id, { showIcon })} />
          ) : (
            <>
              <MenuItem icon={<DI.Sliders />} label="Edit property" onClick={() => (saveName(), setMode("edit"))} />
              <SubMenuItem
                icon={<PropIcon type={prop.type} />}
                label="Change type"
                hint={<span className="lit-db-hint">{TYPE_LABEL[prop.type]} ›</span>}
                onClick={openSub("type")}
              />
            </>
          )}
          <MenuDivider />
          {onAddFilter && (
            <MenuItem
              icon={<DI.Filter />}
              label="Filter"
              onClick={() => {
                close();
                onAddFilter(prop.id);
              }}
            />
          )}
          <div onMouseEnter={hoverSub("sort")}>
            <SubMenuItem icon={<DI.ArrowUpDown />} label="Sort" hint={<span className="lit-db-sub-arrow">›</span>} onClick={openSub("sort")} />
          </div>
          {canGroupBy(prop.type) && (
            <div onMouseEnter={noSub}>
              <MenuItem icon={<DI.Group />} label={view.groupBy === prop.id ? "Remove grouping" : "Group"}
                onClick={() => {
                  updateView(dbId, view.id, { groupBy: view.groupBy === prop.id ? undefined : prop.id, hiddenGroups: undefined, groupOrder: undefined });
                  close();
                }} />
            </div>
          )}
          <div onMouseEnter={hoverSub("calc")}>
            <SubMenuItem
              icon={<DI.Sigma />}
              label="Calculate"
              hint={<span className="lit-db-hint">{fn === "none" ? "" : CALC_LABEL[fn]} ›</span>}
              onClick={openSub("calc")}
            />
          </div>
          <div onMouseEnter={noSub}>
            <MenuItem
              icon={<DI.Pin />}
              label={frozenHere ? "Unfreeze columns" : "Freeze up to column"}
              onClick={() => {
                updateView(dbId, view.id, { freezeTo: frozenHere ? undefined : prop.id });
                close();
              }}
            />
            {!isTitle && (
              <MenuItem
                icon={<DI.EyeOff />}
                label="Hide in view"
                onClick={() => {
                  updateView(dbId, view.id, (v) => ({ hidden: [...v.hidden.filter((h) => h !== prop.id), prop.id] }));
                  close();
                }}
              />
            )}
            <ToggleItem icon={<DI.Wrap />} label="Wrap text" value={wrapped}
              onChange={wrap => updateView(dbId, view.id, (v) =>
                v.wrapAll
                  ? // Unwrapping one column leaves the others wrapped.
                    { wrapAll: false, wrap: orderedProps(schema, v).map(p => p.id).filter(id => id !== prop.id) }
                  : { wrap: wrap ? [...(v.wrap ?? []), prop.id] : (v.wrap ?? []).filter(id => id !== prop.id) }
              )}
            />
          </div>
          <MenuDivider />
          <div onMouseEnter={hoverSub("insert-left")}>
            <SubMenuItem icon={<DI.InsertLeft />} label="Insert left" hint={<span className="lit-db-sub-arrow">›</span>} onClick={openSub("insert-left")} />
          </div>
          <div onMouseEnter={hoverSub("insert-right")}>
            <SubMenuItem icon={<DI.InsertRight />} label="Insert right" hint={<span className="lit-db-sub-arrow">›</span>} onClick={openSub("insert-right")} />
          </div>
          <div onMouseEnter={noSub}>
            {duplicateItem}
            {deleteItem}
          </div>
        </>
      ) : (
        <PropertyPanel
          dbId={dbId}
          schema={schema}
          prop={prop}
          nameRow={nameRow}
          onBack={view ? () => setMode("menu") : undefined}
          openSub={openSub}
          extra={
            <>
              {!view && !isTitle && <>
                <MenuItem
                  icon={<DI.Pin />}
                  label={prop.pinned ? "Unpin" : "Pin to top"}
                  onClick={() => {
                    setProp(dbId, prop.id, { pinned: prop.pinned ? undefined : true });
                    close();
                  }}
                />
                <SubMenuItem
                  icon={<DI.Eye />}
                  label="Property visibility"
                  hint={<span className="lit-db-hint">{VISIBILITY.find((x) => x.id === (prop.visibility ?? "show"))!.label} ›</span>}
                  onClick={openSub("visibility")}
                />
              </>}
              {!isTitle && <MenuDivider />}
              {duplicateItem}
              {deleteItem}
            </>
          }
        />
      )}

      {sub?.kind === "type" && (
        <Popover anchor={sub.el} placement="right-start" onClose={() => setSub(null)} width={240}>
          <div className="lit-db-recovery-note">Changing type can replace values. Restore the originals from View settings for 30 days.</div>
          <TypeList
            current={prop.type}
            onPick={(t) => {
              changeType(dbId, prop, t);
              setSub(null);
            }}
          />
        </Popover>
      )}
      {(sub?.kind === "insert-left" || sub?.kind === "insert-right") && (
        <Popover anchor={sub.el} placement="right-start" onClose={() => setSub(null)} width={240}>
          <TypeList focus={!!sub.focus} onPick={(t) => insert(sub.kind === "insert-left" ? "left" : "right", t)} />
        </Popover>
      )}
      {sub?.kind === "sort" && view && (
        <Popover focusMenu={sub.focus} anchor={sub.el} placement="right-start" onClose={() => setSub(null)} width={200}>
          {(["asc", "desc"] as const).map((dir) => (
            <MenuItem
              key={dir}
              icon={dir === "asc" ? <DI.ArrowUp /> : <DI.ArrowDown />}
              label={dir === "asc" ? "Ascending" : "Descending"}
              hint={view.sorts[0]?.propId === prop.id && view.sorts[0].dir === dir ? <DI.Check size={14} /> : undefined}
              onClick={() => {
                updateView(dbId, view.id, (v) => ({ sorts: [{ propId: prop.id, dir }, ...v.sorts.filter((s) => s.propId !== prop.id)] }));
                close();
              }}
            />
          ))}
        </Popover>
      )}
      {sub?.kind === "calc" && view && <CalcMenu dbId={dbId} view={view} prop={prop} anchor={sub.el} placement="right-start" focusMenu={!!sub.focus} onClose={() => setSub(null)} onPick={close} />}
      {sub?.kind === "format" && <NumberFormatMenu prop={prop} anchor={sub.el} onPick={(id) => setProp(dbId, prop.id, { numberFormat: id })} onClose={() => setSub(null)} />}
      {sub?.kind === "decimals" && (
        <Popover focusMenu anchor={sub.el} placement="right-start" onClose={() => setSub(null)} width={180}>
          <MenuItem
            label="Default"
            hint={prop.decimals === undefined ? <DI.Check size={14} /> : undefined}
            onClick={() => {
              setProp(dbId, prop.id, { decimals: undefined });
              setSub(null);
            }}
          />
          {DECIMALS.map((n) => (
            <MenuItem
              key={n}
              label={String(n)}
              hint={prop.decimals === n ? <DI.Check size={14} /> : undefined}
              onClick={() => {
                setProp(dbId, prop.id, { decimals: n });
                setSub(null);
              }}
            />
          ))}
        </Popover>
      )}
      {sub?.kind === "dateformat" && (
        <Popover focusMenu anchor={sub.el} placement="right-start" onClose={() => setSub(null)} width={200}>
          <MenuItem label="Personal default" hint={!prop.dateFormat ? <DI.Check size={14} /> : undefined}
            onClick={() => { setProp(dbId, prop.id, { dateFormat: undefined }); setSub(null); }} />
          {DATE_FORMATS.map((f) => (
            <MenuItem
              key={f.id}
              label={f.label}
              hint={prop.dateFormat === f.id ? <DI.Check size={14} /> : undefined}
              onClick={() => {
                setProp(dbId, prop.id, { dateFormat: f.id });
                setSub(null);
              }}
            />
          ))}
        </Popover>
      )}
      {sub?.kind === "timeformat" && (
        <Popover focusMenu anchor={sub.el} placement="right-start" onClose={() => setSub(null)} width={180}>
          {(["12", "24"] as const).map((t) => (
            <MenuItem
              key={t}
              label={`${t} hour`}
              hint={(prop.timeFormat ?? "12") === t ? <DI.Check size={14} /> : undefined}
              onClick={() => {
                setProp(dbId, prop.id, { timeFormat: t });
                setSub(null);
              }}
            />
          ))}
        </Popover>
      )}
      {sub?.kind === "visibility" && (
        <Popover focusMenu anchor={sub.el} placement="right-start" onClose={() => setSub(null)} width={200}>
          {VISIBILITY.map((v) => (
            <MenuItem
              key={v.id}
              label={v.label}
              hint={(prop.visibility ?? "show") === v.id ? <DI.Check size={14} /> : undefined}
              onClick={() => {
                setProp(dbId, prop.id, { visibility: v.id === "show" ? undefined : v.id });
                setSub(null);
              }}
            />
          ))}
        </Popover>
      )}
      {sub?.kind === "relation" && (
        <Popover anchor={sub.el} placement="right-start" onClose={() => setSub(null)} width={260}>
          <div className="lit-menu-label-row">Related database</div>
          <RelationTargetList
            currentDbId={dbId}
            selected={prop.relationDatabaseId}
            onPick={(id) => {
              setProp(dbId, prop.id, { relationDatabaseId: id });
              setSub(null);
            }}
          />
        </Popover>
      )}
      {confirmDelete && (
        <ConfirmDelete
          name={prop.name}
          onClose={() => setConfirmDelete(false)}
          onConfirm={() => {
            deleteProperty(dbId, prop.id);
            setConfirmDelete(false);
            onClose();
          }}
        />
      )}
    </Popover>
  );
}

function NumberFormatMenu({
  prop,
  anchor,
  onPick,
  onClose,
}: {
  prop: PropertyDef;
  anchor: HTMLElement;
  onPick: (id: NonNullable<PropertyDef["numberFormat"]>) => void;
  onClose: () => void;
}) {
  const [q, setQ] = useState("");
  const list = NUMBER_FORMATS.filter((f) => f.label.toLowerCase().includes(q.trim().toLowerCase()));
  return (
    <Popover anchor={anchor} placement="right-start" onClose={onClose} width={240} className="lit-db-formatmenu">
      <div className="lit-db-menu-input">
        <input className="lit-input" autoFocus={!isPhone()} placeholder="Search for a format..." value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      <div className="lit-db-formatlist">
        {list.map((f) => (
          <MenuItem
            key={f.id}
            label={f.label}
            hint={(prop.numberFormat ?? "number") === f.id ? <DI.Check size={14} /> : undefined}
            onClick={() => {
              onPick(f.id);
              onClose();
            }}
          />
        ))}
      </div>
    </Popover>
  );
}

/** The Edit property panel: name, type, the type's settings and its options. */
function PropertyPanel({
  dbId,
  schema,
  prop,
  nameRow,
  onBack,
  openSub,
  extra,
}: {
  dbId: string;
  schema: DatabaseSchema;
  prop: PropertyDef;
  nameRow: React.ReactNode;
  onBack?: () => void;
  openSub: (kind: Sub) => (e: React.MouseEvent) => void;
  extra: React.ReactNode;
}) {
  const isTitle = prop.id === TITLE_PROP_ID;
  const isDate = prop.type === "date" || prop.type === "created_time" || prop.type === "last_edited_time";
  void schema;
  return (
    <>
      {onBack && (
        <div className="lit-db-panel-head">
          <button className="lit-db-mini-btn" title="Back" aria-label="Back" onClick={onBack}>
            <DI.ChevronLeft size={16} />
          </button>
          <span>Edit property</span>
        </div>
      )}
      {nameRow}
      {!isTitle && (
        <SubMenuItem icon={<PropIcon type={prop.type} />} label="Type" hint={<span className="lit-db-hint">{TYPE_LABEL[prop.type]} ›</span>} onClick={openSub("type")} />
      )}
      {prop.type === "number" && (
        <>
          <SubMenuItem
            icon={<DI.Number />}
            label="Number format"
            hint={<span className="lit-db-hint">{NUMBER_FORMATS.find((f) => f.id === (prop.numberFormat ?? "number"))?.label} ›</span>}
            onClick={openSub("format")}
          />
          <SubMenuItem
            icon={<DI.Number />}
            label="Decimal places"
            hint={<span className="lit-db-hint">{prop.decimals ?? "Default"} ›</span>}
            onClick={openSub("decimals")}
          />
        </>
      )}
      {isDate && (
        <>
          <SubMenuItem
            icon={<DI.Date />}
            label="Date format"
            hint={<span className="lit-db-hint">{DATE_FORMATS.find((f) => f.id === prop.dateFormat)?.label ?? "Personal default"} ›</span>}
            onClick={openSub("dateformat")}
          />
          <SubMenuItem
            icon={<DI.CreatedTime />}
            label="Time format"
            hint={<span className="lit-db-hint">{prop.timeFormat ?? "12"} hour ›</span>}
            onClick={openSub("timeformat")}
          />
        </>
      )}
      {prop.type === "relation" && (
        <SubMenuItem
          icon={<DI.Relation />}
          label="Related to"
          hint={<span className="lit-db-hint">{prop.relationDatabaseId ? "Change" : "Choose"} ›</span>}
          onClick={openSub("relation")}
        />
      )}
      {(prop.type === "relation" || prop.type === "person") && (
        <button className="lit-menu-item" role="switch" aria-checked={!!prop.limitOne}
          onClick={() => setProp(dbId, prop.id, { limitOne: !prop.limitOne })}>
          <span className="lit-menu-icon"><PropIcon type={prop.type} /></span>
          <span className="lit-menu-label">Limit to one {prop.type === "person" ? "person" : "page"}</span>
          <span className={`lit-switch ${prop.limitOne ? "lit-on" : ""}`}><span /></span>
        </button>
      )}
      {isSelectType(prop.type) && <OptionsEditor dbId={dbId} prop={prop} />}
      {extra}
    </>
  );
}

/**
 * Select, multi-select and status options: drag ⋮⋮ to reorder (status: also into another group),
 * ••• for rename / color / delete, and "+ Add an option".
 */
function OptionsEditor({ dbId, prop }: { dbId: string; prop: PropertyDef }) {
  const options = prop.options ?? [];
  const status = prop.type === "status";
  const [optMenu, setOptMenu] = useState<{ el: HTMLElement; option: SelectOption } | null>(null);
  const [adding, setAdding] = useState("");
  /** Status: the group "+ Add an option" adds to (each group header's + picks it). */
  const [addTo, setAddTo] = useState<StatusGroup>("todo");
  const addRef = useRef<HTMLInputElement>(null);
  const [drag, setDrag] = useState<{ id: string; before: string | null; group?: StatusGroup } | null>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const startDrag = (o: SelectOption) => (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    let cur: { id: string; before: string | null; group?: StatusGroup } = { id: o.id, before: null };
    let moved = false;
    const startY = e.clientY;
    const at = (y: number) => {
      const rows = [...(listRef.current?.querySelectorAll<HTMLElement>("[data-opt]") ?? [])];
      let group: StatusGroup | undefined;
      // The group under the pointer: the last group header above it.
      if (status)
        for (const g of listRef.current?.querySelectorAll<HTMLElement>("[data-group]") ?? []) {
          if (y >= g.getBoundingClientRect().top) group = g.dataset.group as StatusGroup;
        }
      for (const r of rows) {
        const b = r.getBoundingClientRect();
        if (status && group && r.dataset.group !== group) continue;
        if (y < b.top + b.height / 2) return { before: r.dataset.opt!, group };
      }
      return { before: null, group };
    };
    const move = (ev: PointerEvent) => {
      if (!moved && Math.abs(ev.clientY - startY) < 3) return;
      moved = true;
      cur = { id: o.id, ...at(ev.clientY) };
      setDrag(cur);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      setDrag(null);
      if (!moved || cur.before === o.id) return;
      const list = (status ? withStatusGroups(options) : options).filter((x) => x.id !== o.id);
      const moving = { ...o, ...(status && cur.group ? { group: cur.group } : {}) };
      let i = cur.before ? list.findIndex((x) => x.id === cur.before) : -1;
      if (i < 0) {
        // At the end (of its group for status).
        i = status && moving.group ? list.map((x) => statusGroupOf(x)).lastIndexOf(moving.group) + 1 : list.length;
        if (i <= 0) i = list.length;
      }
      list.splice(i, 0, moving);
      setProp(dbId, prop.id, { options: list });
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  const row = (o: SelectOption) => (
    <div
      key={o.id}
      className={`lit-db-optrow ${drag?.id === o.id ? "lit-dragging" : ""} ${drag && drag.id !== o.id && drag.before === o.id ? "lit-drop-before" : ""}`}
      data-opt={o.id}
      data-group={status ? statusGroupOf(o) : undefined}
    >
      <span className="lit-db-opt-handle" title="Drag to reorder" onPointerDown={startDrag(o)}>
        <DI.Handle size={12} />
      </span>
      <Tag option={o} dot={status} />
      <button className="lit-db-mini-btn" aria-label={`Edit ${o.name}`} onClick={(e) => setOptMenu({ el: e.currentTarget, option: o })}>
        <I.Dots size={14} />
      </button>
    </div>
  );

  return (
    <>
      <MenuDivider />
      <div ref={listRef} className="lit-db-optlist">
        {status ? (
          STATUS_GROUPS.map((group) => (
            <div key={group.id} className="lit-db-statusgroup" data-group={group.id}>
              <div className="lit-menu-label-row lit-db-statusgroup-head">
                <span>{group.name}</span>
                <button
                  className="lit-db-mini-btn"
                  title={`Add an option to ${group.name}`}
                  onClick={() => {
                    setAddTo(group.id);
                    addRef.current?.focus();
                  }}
                >
                  <I.Plus size={14} />
                </button>
              </div>
              {options.filter((o) => statusGroupOf(o) === group.id).map(row)}
              {drag && drag.group === group.id && drag.before === null && <div className="lit-db-opt-drop-end" />}
            </div>
          ))
        ) : (
          <>
            <div className="lit-menu-label-row">Options</div>
            {options.map(row)}
            {drag && drag.before === null && <div className="lit-db-opt-drop-end" />}
          </>
        )}
      </div>
      <div className="lit-db-menu-input">
        <input
          ref={addRef}
          className="lit-input"
          placeholder={status ? `+ Add an option to ${STATUS_GROUPS.find((g) => g.id === addTo)!.name}` : "+ Add an option"}
          dir="auto"
          value={adding}
          onChange={(e) => setAdding(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && adding.trim()) {
              if (!options.some((o) => o.name.toLowerCase() === adding.trim().toLowerCase())) {
                // A random color, never Default.
                const o: SelectOption = { id: newId(), name: adding.trim(), color: randomColor() };
                if (status) o.group = addTo;
                setProp(dbId, prop.id, { options: [...(status ? withStatusGroups(options) : options), o] });
              }
              setAdding("");
            }
          }}
        />
      </div>
      {optMenu && (
        <OptionMenu
          anchor={optMenu.el}
          status={status}
          option={options.find((o) => o.id === optMenu.option.id) ?? optMenu.option}
          onClose={() => setOptMenu(null)}
          onChange={(o) => setProp(dbId, prop.id, { options: options.map((x) => (x.id === o.id ? o : x)) })}
          onDelete={() => {
            setProp(dbId, prop.id, { options: options.filter((x) => x.id !== optMenu.option.id) });
            setOptMenu(null);
          }}
        />
      )}
    </>
  );
}

/**
 * View settings > "Edit properties": every property of the database with a search box; clicking
 * one opens its Edit property panel; "+ New property" adds one.
 */
export function EditProperties({ dbId, schema, anchor, onClose }: { dbId: string; schema: DatabaseSchema; anchor: HTMLElement; onClose: () => void }) {
  const [q, setQ] = useState("");
  const [edit, setEdit] = useState<{ propId: string; el: HTMLElement; focus?: boolean } | null>(null);
  const [adding, setAdding] = useState<HTMLElement | null>(null);
  const list = schema.properties.filter((p) => p.name.toLowerCase().includes(q.trim().toLowerCase()));
  const editing = edit ? schema.properties.find((p) => p.id === edit.propId) : undefined;
  return (
    <Popover anchor={anchor} placement="right-start" onClose={onClose} width={265} className="lit-db-editprops">
      <div className="lit-db-panel-head">
        <span>Edit properties</span>
      </div>
      <div className="lit-db-menu-input">
        <input className="lit-input" autoFocus={!isPhone()} placeholder="Search for a property..." value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      {list.map((p) => (
        <SubMenuItem
          key={p.id}
          icon={<PropIcon type={p.type} title={p.id === TITLE_PROP_ID} />}
          label={p.name}
          hint={<span className="lit-db-sub-arrow">›</span>}
          onClick={(e) => setEdit({ propId: p.id, el: e.currentTarget })}
        />
      ))}
      {!list.length && <div className="lit-db-pickempty">No properties</div>}
      <MenuDivider />
      <SubMenuItem icon={<I.Plus />} label="New property" onClick={(e) => setAdding(e.currentTarget)} />
      {editing && edit && (
        <PropertyMenu key={editing.id} dbId={dbId} schema={schema} prop={editing} anchor={edit.el} focusName={edit.focus} onClose={() => setEdit(null)} />
      )}
      {adding && (
        <AddPropertyMenu
          dbId={dbId}
          schema={schema}
          anchor={adding}
          onClose={() => setAdding(null)}
          onCreated={(np) => {
            const el = adding;
            setTimeout(() => setEdit({ propId: np.id, el, focus: true }), 0);
          }}
        />
      )}
    </Popover>
  );
}

/** "+" menu: pick a type, creates the property and reports its id. */
export function AddPropertyMenu({
  dbId,
  schema,
  anchor,
  onClose,
  onCreated,
}: {
  dbId: string;
  schema: DatabaseSchema;
  anchor: HTMLElement | DOMRect;
  onClose: () => void;
  onCreated?: (prop: PropertyDef) => void;
}) {
  const [q, setQ] = useState("");
  const types = TYPE_ORDER.filter((t) => TYPE_LABEL[t].toLowerCase().includes(q.trim().toLowerCase()));
  const create = (type: PropType) => {
    const prop = newProperty(schema, type);
    updateSchema(dbId, (s) => ({ ...s, properties: [...s.properties, prop] }));
    onClose();
    onCreated?.(prop);
  };
  return (
    <Popover anchor={anchor} onClose={onClose} width={240}>
      <div className="lit-db-menu-input">
        <input
          className="lit-input"
          // Phones: the keyboard would cover the types.
          autoFocus={!isPhone()}
          placeholder="Search for a property type..."
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && types[0] && create(types[0])}
        />
      </div>
      <div className="lit-menu-label-row">Type</div>
      {types.map((t) => (
        <MenuItem key={t} icon={<PropIcon type={t} />} label={TYPE_LABEL[t]} onClick={() => create(t)} />
      ))}
    </Popover>
  );
}

export function newProperty(schema: DatabaseSchema, type: PropType, name?: string): PropertyDef {
  const prop: PropertyDef = { id: newId(), name: uniqueName(name ?? TYPE_LABEL[type], schema.properties.map((p) => p.name)), type };
  if (type === "status") prop.options = defaultStatusOptions();
  else if (isSelectType(type)) prop.options = [];
  if (type === "number") prop.numberFormat = "number";
  return prop;
}
