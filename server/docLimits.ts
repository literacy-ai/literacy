import * as Y from "yjs";
import { applyCommentFixes, BrokenUpdateError, commentFixes, threadsJSON, touchesThreads } from "./commentGuard.ts";

// A block adds four JSON levels in workspace exports. Leave headroom below
// the archive's 160-level read limit for inline formatting and tables.
export const MAX_BLOCK_DEPTH = 32;
export const MAX_DOC_BYTES = 16 * 1024 * 1024;
// BlockNote uses a group and a container per level, plus inline content and tables.
const MAX_TYPE_DEPTH = 2 * MAX_BLOCK_DEPTH + 8;

// One upgrade Request is shared by all documents on the socket. Count successful
// handshakes synchronously, before Hocuspocus awaits the document load. Browser
// tabs normally keep only 12 recent pages connected besides the open ones.
export const MAX_DOCS_PER_SOCKET = 64;
const docsPerSocket = new WeakMap<Request, number>();

export function reserveDocument(request: Request) {
  const count = docsPerSocket.get(request) ?? 0;
  if (count >= MAX_DOCS_PER_SOCKET) throw new Error("Too many open documents");
  docsPerSocket.set(request, count + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    docsPerSocket.set(request, docsPerSocket.get(request)! - 1);
  };
}

export class DocumentLimitError extends Error {
  readonly status = 413;
  // Sent by Hocuspocus in the document's close message, so the editor can keep the draft.
  readonly reason = "document-limit:" + this.message;
}

export function assertDocSize(bytes: Uint8Array) {
  if (bytes.byteLength > MAX_DOC_BYTES) throw new DocumentLimitError("Page exceeds the 16 MiB document limit.");
}

/** Check integrated types, including maps and unrecognized XML, before any recursive conversion. */
export function assertDocLimits(doc: Y.Doc, encoded = Y.encodeStateAsUpdate(doc)) {
  assertDocSize(encoded);
  for (const structs of doc.store.clients.values()) {
    for (const item of structs) {
      if (!(item instanceof Y.Item) || item.deleted || !(item.content instanceof Y.ContentType)) continue;
      let depth = 0, blocks = 0;
      for (let type: Y.AbstractType<any> | null = item.content.type; type?.parent; type = type.parent) {
        if (type instanceof Y.XmlElement && type.nodeName === "blockContainer") blocks++;
        if (++depth > MAX_TYPE_DEPTH || blocks > MAX_BLOCK_DEPTH) {
          throw new DocumentLimitError(`Page content is nested too deeply (maximum ${MAX_BLOCK_DEPTH} block levels).`);
        }
      }
    }
  }
}

// A single text insertion or deletion cannot introduce a new node. Keep a generous
// allowance for split strings, Yjs IDs and deletion metadata. Recheck the exact
// merged size near the cap, on structural edits and on out-of-order updates.
function simpleTextEdit(update: Uint8Array) {
  if (update.byteLength > 4096) return false;
  const { structs, ds } = Y.decodeUpdate(update);
  if (!structs.length) return !ds.clients.size || (ds.clients.size === 1 && [...ds.clients.values()][0].length === 1);
  return structs.length === 1 && !ds.clients.size && structs[0] instanceof Y.Item && structs[0].content instanceof Y.ContentString;
}

function growthAllowance(update: Uint8Array) {
  return 4 * update.byteLength + 256;
}

/** One per live document. Hocuspocus serializes messages per connection, but
 * two writers must not both check their edits against the same old state. */
export class LiveDocGuard {
  private bytes: number;
  private ready = Promise.resolve();

  constructor(private readonly doc: Y.Doc) {
    this.bytes = Y.encodeStateAsUpdate(doc).byteLength;
    // Also accounts for writes through direct connections (e.g. agents).
    doc.on("update", update => { this.bytes += growthAllowance(update); });
  }

  async reserve() {
    const previous = this.ready;
    let release!: () => void;
    this.ready = new Promise(resolve => { release = resolve; });
    await previous;
    return release;
  }

  /**
   * A failed validation must never mutate the live document or reach subscribers. With an
   * author, also the comment rules for what that person may change (commentGuard.ts): returns
   * what to call once the update is in, to put back comment changes that break them.
   */
  check(update: Uint8Array, author?: string): (() => void) | undefined {
    assertDocSize(update);
    const { store } = this.doc;
    // Waiting (pending) parts may land in a thread once this update fills their gap.
    const threads = !!author && (!!store.pendingStructs || !!store.pendingDs || touchesThreads(this.doc, update));
    if (!store.pendingStructs && !store.pendingDs && this.bytes + growthAllowance(update) <= MAX_DOC_BYTES && simpleTextEdit(update) && !threads) return;
    const copy = new Y.Doc();
    let settled: Y.Doc | undefined;
    try {
      const state = Y.encodeStateAsUpdate(this.doc);
      this.bytes = state.byteLength;
      Y.applyUpdate(copy, state);
      Y.applyUpdate(copy, update);
      assertDocLimits(copy);
      if (!threads) return;
      // Judge the threads as they will be saved and loaded again, and refuse an update that reads
      // differently there than in memory (crafted).
      settled = new Y.Doc();
      Y.applyUpdate(settled, Y.encodeStateAsUpdate(copy));
      if (threadsJSON(settled) !== threadsJSON(copy)) throw new BrokenUpdateError();
      const fixes = commentFixes(this.doc, settled, author!);
      if (fixes.length) return () => applyCommentFixes(this.doc, fixes);
    } finally {
      copy.destroy();
      settled?.destroy();
    }
  }
}
