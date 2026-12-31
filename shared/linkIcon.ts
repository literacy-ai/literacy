import { createStyleSpec } from "@blocknote/core";

// The favicon travels with ordinary, editable linked text. Keep it outside
// other styles so formatting part of the label doesn't repeat the icon.
export const linkIcon = createStyleSpec(
  { type: "linkIcon", propSchema: "string" },
  {
    render(value) {
      const dom = document.createElement("span");
      const contentDOM = document.createElement("span");
      const url = URL.parse(value);
      if (value === "/youtube.svg" || (url && /^https?:$/.test(url.protocol) && !url.username && !url.password)) {
        const img = document.createElement("img");
        img.className = "lit-link-mention-icon";
        img.alt = "";
        img.contentEditable = "false";
        img.draggable = false;
        img.referrerPolicy = "no-referrer";
        img.addEventListener("error", () => img.style.display = "none");
        img.addEventListener("click", () => contentDOM.querySelector("a")?.click());
        img.src = value;
        dom.append(img);
      }
      dom.append(contentDOM);
      return { dom, contentDOM };
    },
    toExternalHTML() {
      const dom = document.createElement("span");
      return { dom, contentDOM: dom };
    },
  },
);

// A following space or new line should not inherit the favicon.
linkIcon.implementation.mark = linkIcon.implementation.mark.extend({ inclusive: false, keepOnSplit: false });
