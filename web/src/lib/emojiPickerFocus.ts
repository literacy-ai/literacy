import { isPhone } from "./phone";

// BlockNote's emoji picker (reactions on comments) focuses its search box as it opens, before its
// popover is moved next to the button. Inside the page's scroller the box is then still at the
// top of the editor, so the browser scrolled the page up to it. Focus it without scrolling: the
// popover appears next to the button a moment later anyway. On a phone, don't focus it at all:
// the keyboard would open over the picker (a tap on the search box still opens it).
export function installEmojiPickerFocus() {
  const focus = HTMLElement.prototype.focus;
  HTMLElement.prototype.focus = function (this: HTMLElement, options?: FocusOptions) {
    if (this.hasAttribute("frimousse-search")) {
      if (isPhone()) return;
      return focus.call(this, { ...options, preventScroll: true });
    }
    return focus.call(this, options);
  };
}
