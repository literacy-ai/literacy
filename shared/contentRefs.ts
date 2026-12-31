/** The page and user ids that blocks (any nesting, any number of block lists) refer to. */
export function contentRefs(blocks: unknown): { pages: Set<string>; users: Set<string> } {
  const pages = new Set<string>();
  const users = new Set<string>();
  const walk = (v: any) => {
    if (!v || typeof v !== "object") return;
    if (Array.isArray(v)) {
      for (const x of v) walk(x);
      return;
    }
    if ((v.type === "pageMention" || v.type === "page") && typeof v.props?.pageId === "string") pages.add(v.props.pageId);
    if (v.type === "mention" && typeof v.props?.user === "string") users.add(v.props.user);
    if (v.content) walk(v.content);
    if (v.children) walk(v.children);
    if (v.rows) walk(v.rows);
    if (v.cells) walk(v.cells);
  };
  walk(blocks);
  return { pages, users };
}
