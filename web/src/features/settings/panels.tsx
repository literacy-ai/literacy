import "./settings.css";
// Settings > Account, Preferences and Notifications.
import { useEffect, useMemo, useRef, useState } from "react";
import { api, keys, onDevice, queryClient, type Bootstrap, type Session } from "../../lib/api";
import { ACCENTS, getAccent, getThemePref, setAccent, setThemePref, type Accent, type ThemePref } from "../../lib/theme";
import { setPageTabsEnabled, usePageTabMode } from "../../lib/pageTabs";
import { saveUserSettings, useUserSettings } from "../../lib/settings";
import { Avatar } from "../../components/Avatar";
import { toast } from "../../components/Toast";
import type { NotificationKind, User, UserSettings } from "../../../../shared/types";
import { Dropdown, SettingRow, Switch, TypeToConfirm, type Option } from "./controls";
import { disablePush, isBrave, sendTestNotification, usePushState, type PushState } from "../../lib/push";
import { isDesktopWindow } from "../../lib/shortcuts";
import { isMobileApp } from "../../lib/mobileApp";
import { INSTALL_HINT, turnOnPush } from "../push/PushPrompt";

const save = (patch: Parameters<typeof saveUserSettings>[0]) => saveUserSettings(patch).catch((e) => toast((e as Error).message));
/** null resets a setting to its default (the server drops the key). */
const reset = (key: keyof UserSettings) => save({ [key]: null } as unknown as Partial<UserSettings>);

/** The signed-in user changed (name, photo): show it everywhere at once; the refetch brings the rest. */
function setMe(user: User) {
  queryClient.setQueryData<Session>(keys.me, (session) => session && { ...session, user });
  queryClient.setQueryData<Bootstrap>(keys.bootstrap, (b) => (b ? { ...b, user, users: b.users.map((u) => (u.id === user.id ? { ...u, ...user } : u)) } : b));
  queryClient.invalidateQueries({ queryKey: keys.bootstrap });
}

// ---------- Account ----------

const PHOTO_SIZE = 256;

/** Is any pixel see-through? */
function hasTransparency(ctx: CanvasRenderingContext2D) {
  const { data } = ctx.getImageData(0, 0, PHOTO_SIZE, PHOTO_SIZE);
  for (let i = 3; i < data.length; i += 4) if (data[i] < 255) return true;
  return false;
}

/**
 * The picked image as a small square (center crop), ready to send: a JPEG, or for an image with
 * transparency (a cutout character, a logo) a WebP that keeps it, or PNG where the browser can't
 * make WebP.
 */
async function squarePhoto(file: File): Promise<string> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("That file is not an image the browser can read."));
      el.src = url;
    });
    const side = Math.min(img.naturalWidth, img.naturalHeight);
    if (!side) throw new Error("That file is not an image the browser can read.");
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = PHOTO_SIZE;
    const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
    ctx.drawImage(img, (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side, 0, 0, PHOTO_SIZE, PHOTO_SIZE);
    if (hasTransparency(ctx)) {
      // Browsers that can't make WebP return a PNG instead, which the server takes too.
      const webp = canvas.toDataURL("image/webp", 0.9);
      return webp.startsWith("data:image/webp") ? webp : canvas.toDataURL("image/png");
    }
    // JPEG has no transparency, and there is none to keep.
    return canvas.toDataURL("image/jpeg", 0.88);
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function AccountPanel({ user, uploads, autoLogin, securityOnly }: { user: User; uploads: boolean; autoLogin?: boolean; securityOnly?: boolean }) {
  const [name, setName] = useState(user.name);
  const [busy, setBusy] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  // Another device renamed me while this is open and untouched: follow it.
  const shownFor = useRef(user.name);
  useEffect(() => {
    if (name === shownFor.current) setName(user.name);
    shownFor.current = user.name;
  }, [user.name]);

  const saveName = async () => {
    const next = name.replace(/\s+/g, " ").trim();
    if (!next) return setName(user.name);
    if (next === user.name) return;
    try {
      setMe((await api<{ user: User }>("account", { method: "PATCH", body: { name: next } })).user);
    } catch (e) {
      toast((e as Error).message);
      setName(user.name);
    }
  };

  const upload = async (f: File | undefined) => {
    if (!f || busy) return;
    setBusy(true);
    try {
      setMe((await api<{ user: User }>("account/photo", { body: { image: await squarePhoto(f) } })).user);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
      if (file.current) file.current.value = "";
    }
  };

  const removePhoto = async () => {
    try {
      setMe((await api<{ user: User }>("account/photo", { method: "DELETE" })).user);
    } catch (e) {
      toast((e as Error).message);
    }
  };

  const logoutAll = async () => {
    try {
      const r = await api<{ ended: number }>("account/logout-all", { method: "POST" });
      toast(r.ended ? `Logged out of ${r.ended} other session${r.ended === 1 ? "" : "s"}` : "No other devices were logged in");
    } catch (e) {
      toast((e as Error).message);
    }
  };

  const deleteAccount = async (typed: string) => {
    await api("account", { method: "DELETE", body: { confirm: typed } });
    queryClient.clear();
    location.href = "/";
  };

  return (
    <>
      <h2 className="lit-ws-title">Account</h2>
      {!securityOnly && <div className="lit-set-profile">
        <div className="lit-set-photo">
          <button
            type="button"
            className="lit-set-photo-btn"
            title={user.avatar ? "Replace photo" : "Add photo"}
            aria-label={user.avatar ? "Replace photo" : "Add photo"}
            disabled={!uploads || busy}
            onClick={() => file.current?.click()}
          >
            <Avatar user={user} size="xl" />
          </button>
          <input ref={file} type="file" name="photo" accept="image/png,image/jpeg,image/webp,image/gif" hidden onChange={(e) => void upload(e.target.files?.[0])} />
          {uploads && (
            <div className="lit-set-photo-actions">
              <button type="button" className="lit-text-btn lit-set-photo-add" disabled={busy} onClick={() => file.current?.click()}>
                {user.avatar ? "Replace photo" : "Add photo"}
              </button>
              {user.avatar && (
                <button type="button" className="lit-text-btn lit-set-photo-remove" onClick={() => void removePhoto()}>
                  Remove
                </button>
              )}
            </div>
          )}
        </div>
        <div className="lit-ws-field lit-set-name">
          <label className="lit-ws-label" htmlFor="lit-set-name">
            Preferred name
          </label>
          <input
            id="lit-set-name"
            name="preferred-name"
            className="lit-input lit-ws-input"
            value={name}
            maxLength={100}
            autoComplete="off"
            onChange={(e) => setName(e.target.value)}
            onBlur={() => void saveName()}
            onKeyDown={(e) => {
              if (e.key === "Enter") e.currentTarget.blur();
            }}
          />
        </div>
      </div>}

      <div className="lit-ws-section">
        <h3 className="lit-ws-subtitle lit-set-section-title">Account security</h3>
        {autoLogin ? (
          <SettingRow id="auto-login" label="Automatic sign-in" description={onDevice
            ? "Anyone using your computer account can open your local workspaces. Lock your screen when you step away."
            : "Anyone who can reach this server can open your account. Keep it on this device."} />
        ) : (
          <SettingRow id="email" label="Email" description={<span className="lit-set-email">{user.email}</span>} />
        )}
      </div>

      {!autoLogin && <div className="lit-ws-section">
        <h3 className="lit-ws-subtitle lit-set-section-title">Account actions</h3>
        <SettingRow id="logout-all" label="Log out of all devices" description="Log out of all other active sessions on other devices besides this one.">
          <button type="button" className="lit-btn lit-ws-btn" onClick={() => void logoutAll()}>
            Log out of all devices
          </button>
        </SettingRow>
        <SettingRow
          id="delete-account"
          label={<span className="lit-set-danger">Delete my account</span>}
          description="Permanently delete the account and remove access from all workspaces."
        >
          <button type="button" className="lit-btn lit-btn-danger lit-ws-btn" onClick={() => setDeleting(true)}>
            Delete my account
          </button>
        </SettingRow>
      </div>}
      {!autoLogin && deleting && (
        <TypeToConfirm
          title="Delete your entire account permanently?"
          body="This action cannot be undone. Your private pages and any workspace only you are in are deleted. Pages you made in workspaces other people use stay there."
          expect={user.email}
          prompt="Please type in your email to confirm."
          action="Permanently delete account"
          onConfirm={deleteAccount}
          onClose={() => setDeleting(false)}
        />
      )}
    </>
  );
}

// ---------- Preferences ----------

const THEMES: Option<ThemePref>[] = [
  { value: "system", label: "Use system setting" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
];

const START_PAGES: Option<"last" | "empty">[] = [
  { value: "last", label: "Last visited page" },
  { value: "empty", label: "Empty workspace" },
];

const deviceTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

/** "(GMT+2:00) Europe/Paris" */
function zoneLabel(zone: string): string {
  let offset = "";
  try {
    offset = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "shortOffset" }).formatToParts(new Date()).find((p) => p.type === "timeZoneName")?.value ?? "";
  } catch {}
  const m = /^GMT(?:([+-]\d{1,2})(?::(\d{2}))?)?$/.exec(offset);
  const gmt = m ? `GMT${m[1] ?? "+0"}:${m[2] ?? "00"}` : offset || "GMT";
  return `(${gmt}) ${zone.replace(/_/g, " ")}`;
}

/** One swatch per accent color. Arrow keys move between them, as in any radio group. */
function AccentPicker() {
  const [accent, choose] = useState<Accent>(getAccent());
  const pick = (a: Accent) => {
    setAccent(a);
    choose(a);
  };
  return (
    <div
      className="lit-accent-picker"
      role="radiogroup"
      aria-label="Accent color"
      onKeyDown={(e) => {
        const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
        if (!step) return;
        e.preventDefault();
        // Right to left, the swatch to the left comes next.
        const rtl = getComputedStyle(e.currentTarget).direction === "rtl" && (e.key === "ArrowLeft" || e.key === "ArrowRight");
        const i = ACCENTS.findIndex((a) => a.value === accent);
        const next = ACCENTS[(i + (rtl ? -step : step) + ACCENTS.length) % ACCENTS.length].value;
        pick(next);
        e.currentTarget.querySelector<HTMLElement>(`[data-accent="${next}"]`)?.focus();
      }}
    >
      {ACCENTS.map((a) => (
        <button
          key={a.value}
          type="button"
          role="radio"
          aria-checked={accent === a.value}
          aria-label={a.label}
          title={a.label}
          tabIndex={accent === a.value ? 0 : -1}
          data-accent={a.value}
          className="lit-accent-swatch"
          style={{ "--swatch": a.color } as React.CSSProperties}
          onClick={() => pick(a.value)}
        />
      ))}
    </div>
  );
}

export function PreferencesPanel() {
  const settings = useUserSettings().data ?? {};
  const [theme, setTheme] = useState(getThemePref());
  const tabMode = usePageTabMode();
  const device = deviceTimeZone();
  const auto = !settings.timezone;
  const zone = settings.timezone ?? device;
  const zones = useMemo(() => {
    let all: string[] = [];
    try {
      all = (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.("timeZone") ?? [];
    } catch {}
    for (const z of [device, zone, "UTC"]) if (!all.includes(z)) all.push(z);
    return all.map((z) => ({ value: z, label: zoneLabel(z) }));
  }, [device, zone]);

  return (
    <>
      <h2 className="lit-ws-title">Preferences</h2>
      <div className="lit-ws-section">
        <SettingRow id="appearance" label="Appearance" description="Customize how Literacy looks on your device.">
          <Dropdown
            label="Appearance"
            value={theme}
            options={THEMES}
            onChange={(v) => {
              setThemePref(v);
              setTheme(v);
            }}
          />
        </SettingRow>
        <SettingRow id="accent" label="Accent color" description="Buttons, checkboxes and selections on this device.">
          <AccentPicker />
        </SettingRow>
        {(tabMode === "on" || tabMode === "off") && (
          <SettingRow id="page-tabs" label="Show page tabs" description="Open pages in tabs inside Literacy. Browser shortcuts still control browser tabs.">
            <Switch
              label="Show page tabs"
              checked={tabMode !== "off"}
              onChange={(enabled) => {
                try {
                  setPageTabsEnabled(enabled);
                } catch {
                  toast("Could not save your page tabs preference on this device.");
                }
              }}
            />
          </SettingRow>
        )}
      </div>

      <div className="lit-ws-section">
        <h3 className="lit-ws-subtitle lit-set-section-title">Dates, time and numbers</h3>
        <SettingRow id="date-format" label="Date format" description="Applies to date mentions and database dates without a custom format.">
          <Dropdown label="Date format" value={settings.dateFormat ?? "full"} options={[
            { value: "full", label: "December 31, 2026" },
            { value: "mdy", label: "12/31/2026" },
            { value: "dmy", label: "31/12/2026" },
            { value: "ymd", label: "2026/12/31" },
          ]} onChange={v => void (v === "full" ? reset("dateFormat") : save({ dateFormat: v }))} />
        </SettingRow>
        <SettingRow id="number-format" label="Number format" description="Applies to plain numbers. Currency, percent and custom formats stay the same.">
          <Dropdown label="Number format" value={settings.numberStyle ?? "plain"} options={[
            { value: "plain", label: "1234.56" },
            { value: "commas", label: "1,234.56" },
            { value: "spaces", label: "1 234,56" },
          ]} onChange={v => void (v === "plain" ? reset("numberStyle") : save({ numberStyle: v }))} />
        </SettingRow>
        <SettingRow id="week-start" label="Start week on Monday" description="This will change how all calendars in your app look.">
          <Switch label="Start week on Monday" checked={!!settings.startWeekOnMonday} onChange={(v) => void (v ? save({ startWeekOnMonday: true }) : reset("startWeekOnMonday"))} />
        </SettingRow>
        <SettingRow
          id="timezone-auto"
          label="Set timezone automatically using your location"
          description="Your time zone determines today’s date in calendars, date mentions and filters."
        >
          <Switch label="Set timezone automatically using your location" checked={auto} onChange={(v) => void (v ? reset("timezone") : save({ timezone: device }))} />
        </SettingRow>
        <SettingRow id="timezone" label="Timezone" description="Current timezone setting.">
          <Dropdown label="Timezone" value={zone} options={zones} disabled={auto} search onChange={(v) => void save({ timezone: v })} />
        </SettingRow>
      </div>

      {/* On this computer nobody else sees your pages. */}
      {!onDevice && <div className="lit-ws-section">
        <h3 className="lit-ws-subtitle lit-set-section-title">Privacy</h3>
        <SettingRow id="show-page-views" label="Show my page views"
          description="People who can open a page see when you last viewed it. Turning this off also deletes your past views.">
          <Switch label="Show my page views" checked={settings.showPageViews !== false}
            onChange={(v) => void (v ? reset("showPageViews") : save({ showPageViews: false }))} />
        </SettingRow>
      </div>}

      <div className="lit-ws-section">
        <h3 className="lit-ws-subtitle lit-set-section-title">Startup</h3>
        <SettingRow id="start-page" label="Open on start" description="Choose what to show when Literacy starts.">
          <Dropdown label="Open on start" value={settings.startPage ?? "last"} options={START_PAGES} onChange={(v) => void (v === "last" ? reset("startPage") : save({ startPage: v }))} />
        </SettingRow>
      </div>
    </>
  );
}

// ---------- Notifications ----------

const KINDS: { kind: NotificationKind; label: string; description: string }[] = [
  { kind: "mentions", label: "Mentions", description: "When someone @mentions you in a page or in a comment." },
  { kind: "comments", label: "Comments and replies", description: "Replies in threads you wrote in, and new comments on pages you follow." },
  { kind: "assignments", label: "Assignments", description: "When someone adds you to a person property of a database page." },
  { kind: "invites", label: "Page invites", description: "When someone shares a page with you." },
];

function pushHelp(state: PushState): string {
  const desktop = isDesktopWindow();
  switch (state) {
    case "on":
      return "Mentions, replies and the rest of what reaches your Inbox also show as notifications from this browser, even with Literacy closed. Not while you are looking at Literacy.";
    case "live":
      if (desktop) return "Mentions, replies and the rest of what reaches your Inbox show as notifications while Literacy is open, also in the background. Not while you are looking at it.";
      if (isBrave())
        return "Notifications show while Literacy is open in a tab. To get them with Literacy closed too, turn on “Use Google services for push messaging” in Brave’s settings (Privacy and security), then reload Literacy.";
      return "Notifications show while Literacy is open in a tab. This browser can’t get them with Literacy closed.";
    case "off":
      return desktop
        ? "Get a notification on this computer when something reaches your Inbox."
        : "Get a notification from this browser when something reaches your Inbox, even with Literacy closed.";
    case "blocked":
      return "This browser blocks notifications from Literacy. Allow them in the site settings (the icon left of the address), then come back here.";
    case "install":
      return INSTALL_HINT;
    case "unsupported":
      if (isMobileApp()) return "Notifications aren’t supported in the phone app yet. They’re coming soon.";
      return "This browser or app can’t show notifications from Literacy. Use a current Chrome, Edge, Firefox or Safari, or the desktop app.";
  }
}

/** Notifications in this browser or desktop app: the switch, and a test. */
function PushSection() {
  const state = usePushState();
  const [busy, setBusy] = useState(false);
  const desktop = isDesktopWindow();
  const on = state === "on" || state === "live";
  return (
    <div className="lit-ws-section">
      <h3 className="lit-ws-subtitle lit-set-section-title">{desktop ? "Notifications on this computer" : "Notifications in this browser"}</h3>
      <SettingRow id="push" label={desktop ? "Desktop notifications" : "Push notifications"} description={pushHelp(state)}>
        <Switch
          label={desktop ? "Desktop notifications" : "Push notifications"}
          checked={on}
          disabled={busy || (!on && state !== "off")}
          onChange={async (v) => {
            setBusy(true);
            try {
              if (v) await turnOnPush();
              else await disablePush();
            } finally {
              setBusy(false);
            }
          }}
        />
      </SettingRow>
      {on && (
        <SettingRow
          id="push-test"
          label="Test notification"
          description={state === "on" ? "Send one to every browser where you turned notifications on." : "Show one here now."}
        >
          <button type="button" className="lit-btn lit-ws-btn" onClick={() => void sendTestNotification().then(toast, (e: Error) => toast(e.message))}>
            Send test
          </button>
        </SettingRow>
      )}
    </div>
  );
}

export function NotificationsPanel() {
  const prefs = useUserSettings().data?.notifications ?? {};
  return (
    <>
      <h2 className="lit-ws-title">Notifications</h2>
      {!onDevice && <PushSection />}
      <div className="lit-ws-section">
        <h3 className="lit-ws-subtitle lit-set-section-title">What you’re notified about</h3>
        <p className="lit-set-row-desc">These choose what reaches your Inbox, and so your notifications.</p>
        {KINDS.map((k) => (
          <SettingRow key={k.kind} id={`notify-${k.kind}`} label={k.label} description={k.description}>
            <Switch label={k.label} checked={prefs[k.kind] !== false} onChange={(v) => void save({ notifications: { ...prefs, [k.kind]: v } })} />
          </SettingRow>
        ))}
      </div>
    </>
  );
}
