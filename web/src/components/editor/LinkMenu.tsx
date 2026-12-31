import { DeleteLinkButton, EditLinkButton, LinkToolbar, type LinkToolbarProps, useComponentsContext } from "@blocknote/react";
import type { BlockNoteEditor } from "@blocknote/core";
import { TextSelection } from "prosemirror-state";
import { pageHref } from "../../../../shared/pageUrl";
import { editorKeys } from "../../lib/editorKeys";
import { isPageLink } from "../../lib/linkFormatting";
import { editorPageTarget, openHref } from "../../lib/openEditorLink";
import { editorActivateKey, hintOf, matches } from "../../lib/shortcuts";
import { I } from "../Icons";
import { useMenuKeys, useSubmenu } from "../menuKeys";
import { copyLink, NewTabIcon, PeekIcon } from "../PageMenu";
import { MenuDivider, MenuItem, Popover, type Anchor } from "../Popover";
import { BI } from "./blockTypes";
import { useState } from "react";
import { RenameFile } from "./RenameFile";
import { downloadFile, uploadAttachment } from "./attachments";
import { saveLink, type LinkToEdit } from "./EditLink";
import { canEmbedLink, changeReference, displayLink, LinkDisplay, inlineLink, ownPageId } from "./LinkDisplay";
import { inlinePos } from "./popups";

// BlockNote’s default open button always calls window.open, even for a local block.
export function EditorLinkToolbar(props: LinkToolbarProps) {
  const Components = useComponentsContext()!;
  if (!editorPageTarget(props.url)) return <LinkToolbar {...props} />;
  return <LinkToolbar {...props}>
    <EditLinkButton {...props} />
    <Components.LinkToolbar.Button className="bn-toolbar-button" mainTooltip="Open in new tab"
      label="Open in new tab" isSelected={false} icon={<NewTabIcon />} onClick={() => openHref(props.url)} />
    <DeleteLinkButton range={props.range} setToolbarOpen={props.setToolbarOpen} />
  </LinkToolbar>;
}

// A link belongs to this document. Actions on the destination page belong
// in the sidebar or on that page, never in the link's context menu.
export function LinkMenu({ editor, pageId, link, anchor, close, edit }: {
  editor: BlockNoteEditor<any, any, any>; pageId: string; link: LinkToEdit;
  anchor: Anchor; close: () => void; edit: () => void;
}) {
  const menu = useMenuKeys();
  const display = useSubmenu();
  const url = "pageId" in link ? location.origin + pageHref(link.pageId) : link.url;
  const [rename, setRename] = useState(false);
  const [label] = useState<string>(() => "pageId" in link ? "" : editor.prosemirrorState.doc.textBetween(link.from, link.to));
  const file = uploadAttachment(url, label);
  const target = ownPageId(url);
  const external = new URL(url).origin !== location.origin;
  const editable = editor.isEditable;
  const canDisplay = editable && (external || (target && target !== pageId));
  const live = "pageId" in link || link.element?.matches(".lit-mention,.lit-link-mention");

  function open() {
    close();
    if (file) downloadFile(file);
    else openHref(url);
  }

  function format() {
    close();
    if (!editor.isEditable) return;
    editor.focus();
    if ("pageId" in link) {
      const block = editor.getBlock(link.blockId);
      if (block && isPageLink(block) && block.props.pageId === link.pageId) editorKeys(editor)?.selectLink(link.blockId);
      return;
    }
    const el = link.element;
    if (!el?.isConnected || el.href !== url) return;
    const range = inlineLink(editor, el, live ? inlinePos(editor, el) : null);
    if (!range || range.blockId !== link.blockId) return;
    const view = editor.prosemirrorView;
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, range.from, range.to)));
  }

  if (rename && file) return <RenameFile anchor={anchor} initial={file.name} close={close} save={name => {
    const folder = label.slice(0, Math.max(label.lastIndexOf("/"), label.lastIndexOf("\\")) + 1);
    saveLink(editor, link, label, folder + name, new URL(url));
  }} />;

  return <Popover anchor={anchor} onClose={close} width={245} className="lit-context-menu lit-link-menu">
    <div ref={menu} tabIndex={-1} role="group" aria-label="Link actions" onKeyDown={e => {
      if (!e.nativeEvent.isComposing && matches(e.nativeEvent, editorActivateKey)) {
        e.preventDefault();
        open();
      }
    }} onMouseMove={e => {
      if (display.anchor && !display.anchor.contains(e.target as Node)) display.close();
    }}>
      {file ? <>
        <MenuItem icon={<I.Download />} label="Download" onClick={() => { close(); downloadFile(file); }} />
        {editable && <MenuItem icon={<I.Edit />} label="Rename" onClick={() => setRename(true)} />}
      </> : <MenuItem icon={<NewTabIcon />} label="Open in new tab" hint={hintOf(editorActivateKey)} onClick={open} />}
      {target && target !== pageId && <MenuItem icon={<PeekIcon />} label="Open in side peek" onClick={() => {
        close();
        window.dispatchEvent(new CustomEvent("literacy:peek", { detail: { pageId: target } }));
      }} />}
      <MenuItem icon={<I.Copy />} label="Copy link" onClick={() => { close(); copyLink(url); }} />
      {editable && <>
        <MenuDivider />
        <MenuItem icon={<I.Edit />} label="Edit link" onClick={edit} />
        <MenuItem icon={<BI.Text />} label="Format link" onClick={format} />
        {canDisplay && <button className={`lit-menu-item ${display.anchor ? "lit-active" : ""}`} {...display.trigger}>
          <span className="lit-menu-icon"><BI.Preview /></span>
          <span className="lit-menu-label">Display as</span>
          <I.Chevron size={12} />
        </button>}
      </>}
    </div>
    {canDisplay && display.anchor && <Popover anchor={display.anchor} placement="right-start" width={180} onClose={display.close}>
      <div {...display.panel}>
        <LinkDisplay current={live || ("element" in link && link.element?.closest('[data-style-type="linkIcon"]')) ? "link" : "url"}
          external={external} canEmbed={canEmbedLink({ url, target }, pageId)}
          onChange={mode => {
            close();
            if ("pageId" in link) {
              if (mode !== "link") changeReference(editor, link.blockId, link.pageId, { display: mode });
            } else void displayLink(editor, pageId, link, mode);
          }} />
      </div>
    </Popover>}
  </Popover>;
}
