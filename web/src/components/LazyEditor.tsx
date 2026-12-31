import { lazy, Suspense, type ComponentProps } from "react";
import { withRetry } from "../lib/withRetry";
import { LoadError, LoadingBody } from "./LoadingBody";
import { usePage } from "../lib/api";
import { isVisitor, visitorBlocks } from "../lib/visitor";

export type { Presence } from "./Editor";

const load = () => withRetry(() => import("./Editor"));
const LazyEditor = lazy(() => load().then(m => ({ default: m.Editor })));

export function Editor(props: ComponentProps<typeof LazyEditor>) {
  if (isVisitor()) return <VisitorDoc pageId={props.pageId} />;
  return <Suspense fallback={<LoadingBody />}><LazyEditor {...props} /></Suspense>;
}

/** Visitors read the page's public copy (lib/visitor.ts): its content arrives with the page's details. */
function VisitorDoc({ pageId }: { pageId: string }) {
  const page = usePage(pageId);
  if (!page.isSuccess) return page.isError ? <LoadError message="Couldn’t load page content." retry={() => void page.refetch()} /> : <LoadingBody />;
  return <Suspense fallback={<LoadingBody />}><LazyPublicDoc key={pageId} pageId={pageId} blocks={visitorBlocks(pageId)} /></Suspense>;
}

// Start the fetch alongside the page request. React can retry a failed prefetch on mount.
let asked = false;
export function prefetchEditor() {
  if (asked) return;
  asked = true;
  void load().catch(() => (asked = false));
}

const LazyPublicDoc = lazy(() => load().then(m => ({ default: m.PublicDoc })));
