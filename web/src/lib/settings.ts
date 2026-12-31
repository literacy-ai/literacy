import { setBrowserFormats } from "../../../shared/calendar";
import { useQuery } from "@tanstack/react-query";
import { api, keys, queryClient, type Bootstrap } from "./api";
import type { UserSettings } from "../../../shared/types";

/**
 * The signed-in user's settings, kept on the server so they follow the person to every device.
 * The first value comes with bootstrap (no flash of defaults); a "settings" event from another
 * tab or device refetches it.
 */
export const settingsKey = ["settings"] as const;

// Keep non-React renderers (including live @date mentions) in sync with
// bootstrap and optimistic settings changes without another request.
queryClient.getQueryCache().subscribe(({ query, type }) => {
  if (type !== "updated" && type !== "added" && type !== "removed") return;
  const key = query.queryKey[0];
  if (key !== settingsKey[0] && key !== keys.bootstrap[0]) return;
  const settings = queryClient.getQueryData<UserSettings>(settingsKey) ?? queryClient.getQueryData<Bootstrap>(keys.bootstrap)?.settings;
  setBrowserFormats(settings);
});

export function useUserSettings() {
  return useQuery({
    queryKey: settingsKey,
    queryFn: () => api<UserSettings>("settings"),
    initialData: () => queryClient.getQueryData<Bootstrap>(keys.bootstrap)?.settings,
    staleTime: Infinity,
  });
}

let saving = 0;
let lastSave = 0;
let writes = Promise.resolve();

/** Change some settings: shown at once, then saved. On failure the server's copy comes back. */
export async function saveUserSettings(patch: Partial<UserSettings>) {
  const n = ++lastSave;
  saving++;
  try {
    // A refetch still on its way would put the old value back.
    await queryClient.cancelQueries({ queryKey: settingsKey });
    queryClient.setQueryData<UserSettings>(settingsKey, (s) => ({ ...s, ...patch }));
    // Keep the optimistic UI instant, but send consecutive changes in order.
    // Two quick section toggles both write the full list of hidden sections.
    const write = writes.then(() => api<UserSettings>("settings", { method: "PUT", body: patch }));
    writes = write.then(() => {}, () => {});
    const saved = await write;
    if (n === lastSave) queryClient.setQueryData(settingsKey, saved);
  } catch (e) {
    if (n === lastSave) queryClient.invalidateQueries({ queryKey: settingsKey });
    throw e;
  } finally {
    saving--;
  }
}

/**
 * The server says the settings changed (this tab's own save, or another tab or device). While a
 * save of ours is on its way its answer is newer than anything a refetch could bring.
 */
export function settingsChanged() {
  if (!saving) queryClient.invalidateQueries({ queryKey: settingsKey });
}

export function useMondayStart(override?: boolean) {
  const preferred = useUserSettings().data?.startWeekOnMonday;
  return override ?? preferred ?? false;
}

const weekdays = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"];
const mondayFirst = [...weekdays.slice(1), weekdays[0]];

/** Both the editor and database pickers show six weeks around the selected month. */
export function useMonthGrid(month: Date) {
  const monday = useMondayStart();
  const year = month.getFullYear();
  const index = month.getMonth();
  const offset = (new Date(year, index, 1).getDay() + (monday ? 6 : 0)) % 7;
  return {
    weekdays: monday ? mondayFirst : weekdays,
    days: Array.from({ length: 42 }, (_, i) => new Date(year, index, 1 - offset + i)),
  };
}
