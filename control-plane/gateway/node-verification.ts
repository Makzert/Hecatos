import { AsyncLocalStorage } from "node:async_hooks";

export interface NodeVerificationRef { kind: "operation"; ref: string; nodeName?: string }
const verification = new AsyncLocalStorage<NodeVerificationRef>();
export const NODE_VERIFICATION_PATHS = new Set([
  "/health", "/read", "/list", "/fs/stat", "/result/read", "/result/status",
  "/command/head", "/command/status", "/command/list", "/job/status", "/bg/status", "/bg/list", "/bg/read",
  "/session/state", "/session/list", "/transfer/upload/status", "/transfer/download/chunk",
]);
export function currentNodeVerification(): NodeVerificationRef | undefined { return verification.getStore(); }
export function exitNodeVerification<T>(run: () => T): T { return verification.exit(run); }
/** Caller must first resolve this reference from the confirmed operation stream. */
export function withNodeVerification<T>(ref: NodeVerificationRef, run: () => Promise<T>): Promise<T> {
  if (ref.kind !== "operation" || typeof ref.ref !== "string" || !ref.ref || ref.ref.length > 1024) throw new Error("confirmed verification reference required");
  return verification.run(structuredClone(ref), run);
}
