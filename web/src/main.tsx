import { createRoot } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { MantineProvider } from "@mantine/core";
import "@mantine/core/styles.css";
import "@blocknote/core/fonts/inter.css";
import "@blocknote/mantine/style.css";
import "./styles.css";
import { queryClient } from "./lib/api";
import { installPageResolver } from "./lib/pageInfo";
import { isDesktopWindow } from "./lib/pageTabs";
import { isMac } from "./lib/shortcuts";
import { App } from "./App";
import { isMobileApp } from "./lib/mobileApp";
import { trackKeyboardInset } from "./lib/phone";
import { installEmojiPickerFocus } from "./lib/emojiPickerFocus";
// Last, so the phone layout overrides the component styles imported above.
import "./mobile.css";

if (isDesktopWindow()) {
  document.documentElement.setAttribute("data-desktop", "");
  if (isMac) document.documentElement.setAttribute("data-desktop-mac", "");
}
installPageResolver();
trackKeyboardInset();
installEmojiPickerFocus();

createRoot(document.getElementById("root")!).render(
  // No StrictMode: its dev-only double mount binds two editors to the same Yjs
  // document, and y-prosemirror throws "Applying a mismatched transaction".
  <QueryClientProvider client={queryClient}>
    <MantineProvider>
      <App />
    </MantineProvider>
  </QueryClientProvider>,
);

// Let the native launcher distinguish a running client from a captive portal,
// unsupported server, or an HTML response whose JavaScript failed to load.
if (isMobileApp()) document.documentElement.dataset.literacyMobile = "1";
