// Prints a compact summary of the stored blocks of pages: npx tsx server/features/__fixtures__/import/inspect-blocks.mts <pageId>...
import { pageBlocks } from "../../../content.ts";
for (const id of process.argv.slice(2)) {
  const summary = (bs: any[]): any[] => bs.map((b) => {
    const inl = Array.isArray(b.content) ? b.content.map((c: any) => c.type === "text" ? JSON.stringify(c.text) : `${c.type}(${c.props?.pageId ?? c.href ?? ""})`).join(" ") : b.content?.type ?? "";
    return `${b.type}${b.props?.pageId ? `(${b.props.pageId})` : ""}${b.props?.url ? `(${b.props.url})` : ""}${b.props?.emoji ? `(${b.props.emoji})` : ""} ${inl}`;
  });
  console.log("===", id); console.log(summary(await pageBlocks(id)).join("\n"));
}
process.exit(0);
