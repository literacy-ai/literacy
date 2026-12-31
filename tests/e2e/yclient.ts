// A collaboration client for tests: connects to a page's document as a user (by
// session cookie), so a test can send hand-made Yjs updates, like a modified
// browser could.
import * as Y from "yjs";
import WebSocket from "ws";
import { HocuspocusProvider, HocuspocusProviderWebsocket } from "@hocuspocus/provider";
import { DOC_FRAGMENT, THREADS_MAP } from "../../shared/schema";

export { DOC_FRAGMENT, THREADS_MAP };

export type YClient = {
  doc: Y.Doc;
  provider: HocuspocusProvider;
  /** True once the server sent the document. */
  synced: Promise<void>;
  /** Resolves with the reason when the server refuses the connection. */
  denied: Promise<string>;
  close: () => void;
};

/**
 * Connect to page `pageId` with the given session cookie ("lit_session=…").
 * `before` runs on the empty local document before connecting: what it writes goes to
 * the server in the first sync message instead of as an update.
 */
export function yConnect(baseURL: string, cookie: string, pageId: string, before?: (doc: Y.Doc) => void): YClient {
  const url = baseURL.replace(/^http/, "ws") + "/collab";
  class CookieSocket extends WebSocket {
    constructor(u: string, protocols?: string | string[]) {
      super(u, protocols, { headers: { cookie } });
    }
  }
  const doc = new Y.Doc();
  before?.(doc);
  const socket = new HocuspocusProviderWebsocket({ url, WebSocketPolyfill: CookieSocket, maxAttempts: 1 });
  let onDenied!: (r: string) => void;
  const denied = new Promise<string>((r) => (onDenied = r));
  let onSynced!: () => void;
  const synced = new Promise<void>((r) => (onSynced = r));
  const provider = new HocuspocusProvider({
    websocketProvider: socket,
    name: pageId,
    document: doc,
    token: "session",
    onSynced: () => onSynced(),
    onAuthenticationFailed: ({ reason }) => onDenied(reason),
  });
  provider.attach();
  return {
    doc,
    provider,
    synced,
    denied,
    close: () => {
      provider.destroy();
      socket.destroy();
      doc.destroy();
    },
  };
}

/** All text in a page's document, in order. */
export function yText(doc: Y.Doc): string {
  const out: string[] = [];
  const walk = (n: Y.XmlElement | Y.XmlFragment | Y.XmlText) => {
    if (n instanceof Y.XmlText) out.push(n.toString().replace(/<[^>]+>/g, ""));
    else n.toArray().forEach((c) => walk(c as any));
  };
  walk(doc.getXmlFragment(DOC_FRAGMENT));
  return out.join(" ");
}

/** Add a paragraph to the document, the way the editor stores one. */
export function yAppendParagraph(doc: Y.Doc, text: string) {
  doc.transact(() => {
    const frag = doc.getXmlFragment(DOC_FRAGMENT);
    let group = frag.get(0) as Y.XmlElement | undefined;
    if (!(group instanceof Y.XmlElement)) {
      group = new Y.XmlElement("blockGroup");
      frag.insert(0, [group]);
    }
    const container = new Y.XmlElement("blockContainer");
    container.setAttribute("id", `evil${Math.random().toString(36).slice(2, 8)}`);
    const para = new Y.XmlElement("paragraph");
    const t = new Y.XmlText();
    t.insert(0, text);
    para.insert(0, [t]);
    container.insert(0, [para]);
    group.insert(group.length, [container]);
  });
}

/** Write a fake comment thread straight into the threads map. */
export function yForgeThread(doc: Y.Doc, userId: string, text: string) {
  const id = `forged${Date.now()}`;
  doc.transact(() => {
    const t = new Y.Map<any>();
    t.set("type", "thread");
    t.set("id", id);
    t.set("resolved", false);
    const comments = new Y.Array<any>();
    const c = new Y.Map<any>();
    c.set("type", "comment");
    c.set("id", "c1");
    c.set("userId", userId);
    c.set("body", [{ type: "paragraph", content: [{ type: "text", text, styles: {} }] }]);
    comments.push([c]);
    t.set("comments", comments);
    doc.getMap(THREADS_MAP).set(id, t);
  });
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * One socket carrying several documents, the way the app connects (each document still checked
 * on its own by the server). `open` adds a document to it.
 */
export function ySharedSocket(baseURL: string, cookie: string) {
  const url = baseURL.replace(/^http/, "ws") + "/collab";
  class CookieSocket extends WebSocket {
    constructor(u: string, protocols?: string | string[]) {
      super(u, protocols, { headers: { cookie } });
    }
  }
  const socket = new HocuspocusProviderWebsocket({ url, WebSocketPolyfill: CookieSocket, maxAttempts: 1 });
  const open = (pageId: string) => {
    const doc = new Y.Doc();
    let onDenied!: (r: string) => void;
    const denied = new Promise<string>((r) => (onDenied = r));
    let onSynced!: () => void;
    const synced = new Promise<void>((r) => (onSynced = r));
    let onClosed!: () => void;
    const closed = new Promise<void>((r) => (onClosed = r));
    const provider = new HocuspocusProvider({
      websocketProvider: socket,
      name: pageId,
      document: doc,
      token: "session",
      sessionAwareness: true,
      onSynced: () => onSynced(),
      onAuthenticationFailed: ({ reason }) => onDenied(reason),
      onClose: () => onClosed(),
    });
    provider.attach();
    return { doc, provider, synced, denied, closed } satisfies Omit<YClient, "close"> & { closed: Promise<void> };
  };
  return { socket, open, close: () => socket.destroy() };
}

/** Which of `promises` settles first: its index, or -1 after `ms`. */
export async function first(promises: Promise<unknown>[], ms = 10_000): Promise<number> {
  return Promise.race([...promises.map((p, i) => p.then(() => i)), sleep(ms).then(() => -1)]);
}
