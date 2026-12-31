import { useCreateBlockNote } from "@blocknote/react";
import { BlockNoteView } from "@blocknote/mantine";
import { schema } from "../../../shared/schema";
import { useResolvedTheme } from "../lib/theme";
import { TableDirection } from "../lib/tableDirection";

/**
 * A version's content drawn with the page's own blocks, read-only: headings, lists, to-dos,
 * callouts, tables, mentions and images look as they do on the page. It is an editor of its
 * own, not connected to the live document. Mount it with key={version id}.
 */
export function HistoryPreview({ blocks }: { blocks: unknown[] }) {
  const theme = useResolvedTheme();
  const editor = useCreateBlockNote({
    schema,
    domAttributes: { blockContent: { dir: "auto" } },
    extensions: [TableDirection()],
    // An editor needs at least one block; a version of an empty page gets an empty paragraph.
    initialContent: blocks.length ? (blocks as any) : undefined,
    animations: false,
    trailingBlock: false,
  } as any);
  return (
    <BlockNoteView
      editor={editor as any}
      editable={false}
      theme={theme}
      slashMenu={false}
      formattingToolbar={false}
      linkToolbar={false}
      sideMenu={false}
      filePanel={false}
      tableHandles={false}
      emojiPicker={false}
      comments={false}
      className="lit-editor-wrap lit-history-doc"
    />
  );
}
