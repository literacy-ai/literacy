import { useEffect, useRef, useState } from "react";
import type { UseQueryResult } from "@tanstack/react-query";
import { connectionFailed } from "../lib/api";

// A network interruption can leave a view open. A 403/404 must hide it,
// even if the next request fails offline and the old data is still cached.
export function useLoadedData<T>(query: UseQueryResult<T>, id: string) {
  const opened = useRef<string | null>(null);
  const unavailable = connectionFailed(query);
  const loaded = query.isSuccess && !query.isPlaceholderData;
  useEffect(() => {
    if (!unavailable) opened.current = loaded ? id : null;
  }, [id, loaded, unavailable]);
  return loaded || (unavailable && opened.current === id && !query.isPlaceholderData) ? query.data : undefined;
}

/** Only delay the placeholder. Content can replace it at any time. */
export function LoadingBody({ kind = "page" }: { kind?: "page" | "rows" }) {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setVisible(true), 150);
    return () => clearTimeout(timer);
  }, []);
  if (!visible) return null;
  return (
    <div role="status" className={`lit-loading-body lit-loading-${kind}`}>
      <span className="lit-sr-only">{kind === "rows" ? "Loading rows…" : "Loading page…"}</span>
      {[0, 1, 2].map(i => (
        <div key={i} aria-hidden="true"><span />{kind === "rows" && <><span /><span /></>}</div>
      ))}
    </div>
  );
}

export function LoadError({ message, retry }: { message: string; retry: () => void }) {
  return (
    <div className="lit-load-error" role="alert">
      {message}
      <button type="button" className="lit-btn" onClick={retry}>Retry</button>
    </div>
  );
}
