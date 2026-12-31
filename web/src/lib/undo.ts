import { toast } from "../components/Toast";

type Direction = "undo" | "redo";
type Step = {
  pageId: string | null;
  // A single row can also be edited in a peek or as its own page.
  rowId?: string | null;
  global?: boolean;
  editor?: object;
  schema?: boolean;
  undo: () => unknown;
  redo: () => unknown;
};

const undo: Step[] = [];
const redo: Step[] = [];
const boundaries = new Set<{ pageId: string; stop: () => void }>();
let replaying = false;

function applies(step: Step, id: string | null) {
  return step.global || step.pageId === id || (id !== null && step.rowId === id);
}

function discard(stack: Step[], test: (entry: Step) => boolean) {
  for (let i = stack.length - 1; i >= 0; i--) {
    if (test(stack[i])) stack.splice(i, 1);
  }
}

function forget(test: (entry: Step) => boolean) {
  discard(undo, test);
  discard(redo, test);
}

export function forgetEditor(editor: object) {
  forget(step => step.editor === editor);
}

export function forgetPage(id: string) {
  forget(step => step.pageId === id || (!step.schema && step.rowId === id));
}

export function resetUndo() {
  undo.length = redo.length = 0;
}

/** Don't merge typing across an intervening page, row or workspace action. */
export function onHistoryBoundary(pageId: string, stop: () => void) {
  const listener = { pageId, stop };
  boundaries.add(listener);
  return () => { boundaries.delete(listener); };
}

export function recordUndo(step: Step) {
  const remove = () => forget(entry => entry === step);
  if (!replaying) {
    if (!step.editor) {
      for (const { pageId, stop } of boundaries) if (applies(step, pageId)) stop();
    }
    // Branch only the affected histories. Editing one page should not
    // discard another page's pending redo.
    discard(redo, other => applies(other, step.pageId) ||
      (step.rowId != null && applies(other, step.rowId)) || applies(step, other.pageId));
    undo.push(step);
    if (undo.length > 200) undo.shift();
  }
  return { remove, undo: () => replay("undo", entry => entry === step) };
}

export function undoAction(direction: Direction, pageId: string | null) {
  return replay(direction, step => applies(step, pageId));
}

function replay(direction: Direction, matches: (entry: Step) => boolean) {
  if (replaying) return false;
  const [from, to] = direction === "undo" ? [undo, redo] : [redo, undo];
  for (let i = from.length - 1; i >= 0; i--) {
    if (!matches(from[i])) continue;
    const [step] = from.splice(i, 1);
    if (perform(direction, step, to)) return true;
    // A collaborator already removed the target. Only skip a step when
    // the editor can prove it has no effect, never when a write failed.
  }
  return false;
}

function perform(direction: Direction, step: Step, to: Step[]) {
  // Move synchronously so rapid shortcuts see the correct next step. Each
  // writer orders its own network requests. A failed save retires its entry.
  to.push(step);
  const remove = () => forget(entry => entry === step);
  const failed = (error: unknown) => {
    if (undo.includes(step) || redo.includes(step)) {
      const stale = error instanceof Error && "status" in error && error.status === 409;
      toast(stale ? error.message : `Could not ${direction} this change`);
    }
    remove();
  };
  replaying = true;
  try {
    const result = step[direction]();
    if (result === "obsolete") {
      remove();
      return false;
    }
    if (result === false) remove();
    else if (result != null) void Promise.resolve(result).then(ok => { if (ok === false) remove(); }, failed);
  } catch (error) {
    failed(error);
  } finally {
    replaying = false;
  }
  return true;
}
