import { describe, expect, it, vi } from "vitest";
import type { EnqueueOpRequest, Operation } from "../../../contracts";
import { TriageOperations } from "../triageOperations";

const request = { account_id: "a", thread_id: "t", kind: "archive", payload_json: null } as EnqueueOpRequest;
const operation = (id: string) => ({ id }) as Operation;
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

describe("triage operations", () => {
  it("reconciles undo requested before enqueue resolves", async () => {
    const pending = deferred<Operation>();
    const undoOp = vi.fn().mockResolvedValue(operation("undo"));
    const ops = new TriageOperations({ enqueueOp: () => pending.promise, undoOp });
    ops.enqueue("local", request, vi.fn());
    const undo = ops.undo("local");
    expect(undoOp).not.toHaveBeenCalled();
    pending.resolve(operation("server"));
    expect(await undo).toBe("undone");
    expect(undoOp).toHaveBeenCalledWith("server");
  });

  it("keeps failed undo retryable and prevents duplicate requests", async () => {
    const pending = deferred<Operation>();
    const undoOp = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValueOnce(operation("retry"));
    const ops = new TriageOperations({ enqueueOp: async () => operation("server"), undoOp });
    ops.enqueue("local", request, vi.fn());
    const first = ops.undo("local");
    expect(await ops.undo("local")).toBe("failed");
    pending.reject(new Error("offline"));
    expect(await first).toBe("failed");
    expect(await ops.undo("local")).toBe("undone");
    expect(undoOp).toHaveBeenCalledTimes(2);
  });

  it("independently reverses rapid operations and handles enqueue failure", async () => {
    const a = deferred<Operation>();
    const b = deferred<Operation>();
    const enqueueOp = vi.fn().mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
    const undoOp = vi.fn().mockResolvedValue(operation("undo"));
    const failed = vi.fn();
    const ops = new TriageOperations({ enqueueOp, undoOp });
    ops.enqueue("a", request, failed);
    ops.enqueue("b", request, failed);
    const undoB = ops.undo("b");
    const undoA = ops.undo("a");
    b.resolve(operation("b-server"));
    a.reject(new Error("offline"));
    expect(await undoB).toBe("undone");
    expect(await undoA).toBe("enqueue-failed");
    expect(undoOp).toHaveBeenCalledWith("b-server");
    expect(failed).toHaveBeenCalledOnce();
  });

  it("bounds retained successes and evicts failed enqueues", async () => {
    const failed = deferred<Operation>();
    const enqueueOp = vi.fn().mockReturnValueOnce(failed.promise).mockResolvedValue(operation("server"));
    const ops = new TriageOperations({ enqueueOp, undoOp: vi.fn().mockResolvedValue(operation("undo")) });
    ops.enqueue("failure", request, vi.fn());
    failed.reject(new Error("offline"));
    await Promise.resolve();
    expect(await ops.undo("failure")).toBe("failed");
    for (let i = 0; i < 26; i++) ops.enqueue(String(i), request, vi.fn());
    expect(await ops.undo("0")).toBe("failed");
    expect(await ops.undo("25")).toBe("undone");
  });
});
