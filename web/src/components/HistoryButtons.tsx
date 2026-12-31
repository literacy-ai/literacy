import { useSyncExternalStore } from "react";
import { canStepInApp } from "../lib/router";
import { workspaceKeys } from "../lib/shortcuts";
import { I } from "./Icons";
import { hintOf } from "./PageMenu";
import "./historyButtons.css";

function subscribe(update: () => void) {
  if (!window.navigation) {
    window.addEventListener("popstate", update);
    window.addEventListener("literacy:history", update);
    return () => {
      window.removeEventListener("popstate", update);
      window.removeEventListener("literacy:history", update);
    };
  }
  window.navigation.addEventListener("currententrychange", update);
  return () => window.navigation?.removeEventListener("currententrychange", update);
}

export function HistoryButtons() {
  const back = useSyncExternalStore(subscribe, () => canStepInApp(-1));
  const forward = useSyncExternalStore(subscribe, () => canStepInApp(1));
  return (
    <div className="lit-tab-history" onMouseDown={e => e.stopPropagation()}>
      <button className="lit-icon-btn" aria-label="Back" title={`Go back ${hintOf(workspaceKeys.back)}`}
        disabled={!back} onClick={() => { if (canStepInApp(-1)) history.back(); }}>
        <I.Chevron size={20} style={{ transform: "rotate(180deg)" }} />
      </button>
      <button className="lit-icon-btn" aria-label="Forward" title={`Go forward ${hintOf(workspaceKeys.forward)}`}
        disabled={!forward} onClick={() => { if (canStepInApp(1)) history.forward(); }}>
        <I.Chevron size={20} />
      </button>
    </div>
  );
}
