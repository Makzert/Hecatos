import { exitAllRuntimeContexts } from "../gateway/node-client.ts";

/**
 * Exit all 7 parent AsyncLocalStorage contexts before starting a subagent or
 * draining a committed queue so Brain/subagent turns never inherit parent
 * stage, direct-gateway, node-fence, ticket, signal, result-envelope, or verification stores.
 */
export function runDetachedSubagentContext<T>(fn: () => Promise<T>): Promise<T> {
  return exitAllRuntimeContexts(fn);
}
