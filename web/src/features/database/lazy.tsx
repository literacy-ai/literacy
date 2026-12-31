// The database views and row properties are a large part of the app's code and only databases
// and their rows need them, so they load on demand, apart from the main file. The code is
// fetched ahead of time (when the browser is idle, or when a database link shows intent), so
// opening a database does not wait for it.
import { lazy, Suspense, type ComponentProps } from "react";
import { LoadingBody } from "../../components/LoadingBody";
import { withRetry } from "../../lib/withRetry";

const loadView = () => withRetry(() => import("./DatabaseView"));
const loadRow = () => withRetry(() => import("./RowProperties"));

const LazyDatabaseView = lazy(() => loadView().then((m) => ({ default: m.DatabaseView })));
const LazyRowProperties = lazy(() => loadRow().then((m) => ({ default: m.RowProperties })));

const LazyRowTemplateChoice = lazy(() => loadRow().then((m) => ({ default: m.RowTemplateChoice })));

export function RowTemplateChoice({ dbId }: { dbId: string }) {
  return <Suspense fallback={null}><LazyRowTemplateChoice dbId={dbId} /></Suspense>;
}

export function DatabaseView(props: ComponentProps<typeof LazyDatabaseView>) {
  return (
    <Suspense fallback={<LoadingBody kind="rows" />}>
      <LazyDatabaseView {...props} />
    </Suspense>
  );
}

export function RowProperties(props: ComponentProps<typeof LazyRowProperties>) {
  return (
    <Suspense fallback={null}>
      <LazyRowProperties {...props} />
    </Suspense>
  );
}

let asked = false;
/** Fetch the database code now (once); a failed fetch is tried again on the next call or use. */
export function prefetchDatabaseCode() {
  if (asked) return;
  asked = true;
  void Promise.all([loadView(), loadRow()]).catch(() => (asked = false));
}

/** Fetch the database code once the browser is idle after startup. */
export function prefetchDatabaseCodeWhenIdle() {
  if ("requestIdleCallback" in window) requestIdleCallback(prefetchDatabaseCode, { timeout: 3000 });
  else setTimeout(prefetchDatabaseCode, 1500);
}
