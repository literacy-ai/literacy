import type { Mark } from "prosemirror-model";
import { Plugin } from "prosemirror-state";
import { AddMarkStep, RemoveMarkStep } from "prosemirror-transform";
import { isLinkMention, linkStyles } from "../../../shared/linkStyles";

const styles = Object.keys(linkStyles) as (keyof typeof linkStyles)[];

export { pageLinkParagraph } from "../../../shared/linkStyles";

export function pageMentionAttrs(pageId: string, marks: readonly Mark[]) {
  const attrs: Record<string, unknown> = { pageId };
  for (const m of marks) if (Object.hasOwn(linkStyles, m.type.name)) attrs[m.type.name] = m.attrs.stringValue ?? true;
  return attrs;
}

// Mirror explicit formatting commands into durable properties. For a paste,
// block conversion, undo or remote change, read those properties back into
// editor marks so the regular toolbar and keymaps work without special cases.
export function linkFormatting() {
  return new Plugin({
    appendTransaction(transactions, before, state) {
      if (before.doc === state.doc) return;
      const start = before.doc.content.findDiffStart(state.doc.content);
      if (start == null) return;
      const end = before.doc.content.findDiffEnd(state.doc.content)!.b;
      if (end <= start) return;
      const commands = transactions.flatMap(t => t.getMeta("y-sync$") ? [] :
        t.steps.filter(step => step instanceof AddMarkStep || step instanceof RemoveMarkStep));
      const tr = state.tr;
      state.doc.nodesBetween(start, end, (node, pos) => {
        const { link, linkIcon } = state.schema.marks;
        if (node.isText && linkIcon?.isInSet(node.marks) && !link.isInSet(node.marks)) {
          tr.removeMark(pos, pos + node.nodeSize, linkIcon);
        }
        if (!isLinkMention(node.type.name)) return;
        for (const name of styles) {
          const type = state.schema.marks[name];
          if (!type) continue;
          const mark = type.isInSet(node.marks);
          const fallback = linkStyles[name].default;
          const value = mark ? mark.attrs.stringValue ?? true : fallback;
          const saved = node.attrs[name];
          if (value === saved) continue;
          if (commands.some(step => step.mark.type === type && step.from <= pos && pos < step.to)) {
            tr.setNodeAttribute(pos, name, value);
          } else if (saved === fallback) {
            tr.removeMark(pos, pos + 1, type);
          } else {
            tr.addMark(pos, pos + 1, type.create(typeof saved === "string" ? { stringValue: saved } : undefined));
          }
        }
      });
      return tr.docChanged ? tr : null;
    },
  });
}

export function isPageLink(block: any) {
  return block?.type === "page" && block.props.display === "link" && !!block.props.pageId;
}

export function hasLink(block: any) {
  return isPageLink(block) || Array.isArray(block?.content) &&
    block.content.some((part: any) => isLinkMention(part.type) || part.type === "link");
}

export function supportsLink(type: string) {
  return !["page", "equation", "codeBlock"].includes(type);
}
