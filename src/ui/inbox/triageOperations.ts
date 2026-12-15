import type { InboxApiAdapter } from "./inboxState";
import type { EnqueueOpRequest, Operation } from "../../contracts";

/** Keeps an undo request alive even when it precedes the enqueue response. */
export class TriageOperations {
  private entries = new Map<string, { promise: Promise<string | null>; undoing: boolean }>();

  private remember(localId: string, entry: { promise: Promise<string | null>; undoing: boolean }) {
    this.entries.delete(localId);
    this.entries.set(localId, entry);
    while (this.entries.size > 25) this.entries.delete(this.entries.keys().next().value!);
  }

  constructor(private api: InboxApiAdapter) {}

  enqueue(
    localId: string,
    request: EnqueueOpRequest,
    onFailure: () => void,
    onSuccess: (op: Operation) => void = () => {},
  ) {
    const promise = this.api.enqueueOp(request).then((op) => {
      onSuccess(op);
      return op.id;
    }, () => {
      onFailure();
      this.entries.delete(localId);
      return null;
    });
    this.remember(localId, { promise, undoing: false });
  }

  async waitForOpId(localId: string): Promise<string | null> {
    const entry = this.entries.get(localId);
    if (!entry) return null;
    return entry.promise;
  }

  async revertMoveCategorySenderRule(localId: string): Promise<boolean> {
    if (!this.api.revertMoveCategorySenderRule) return false;
    const id = await this.waitForOpId(localId);
    if (!id) return false;
    await this.api.revertMoveCategorySenderRule(id);
    return true;
  }

  async undo(localId: string): Promise<"undone" | "enqueue-failed" | "failed"> {
    const entry = this.entries.get(localId);
    if (!entry || entry.undoing) return "failed";
    entry.undoing = true;
    const id = await entry.promise;
    if (!id) {
      this.entries.delete(localId);
      return "enqueue-failed";
    }
    try {
      await this.api.undoOp(id);
      this.entries.delete(localId);
      return "undone";
    } catch {
      entry.undoing = false;
      this.remember(localId, entry);
      return "failed";
    }
  }
}
