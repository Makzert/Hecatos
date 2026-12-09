import type { NodeConfig } from "./node-types.ts";

const key = (cfg: NodeConfig, bgId: string) => JSON.stringify([cfg.name, bgId]);

interface InputReceipt { seq: number; uncertain: boolean }
const inputs = new Map<string, { busy: boolean; pending?: InputReceipt }>();

export async function writeBgInput(
  cfg: NodeConfig,
  bgId: string,
  input: string,
  call: (path: string, body: unknown) => Promise<any>,
  eof = false,
): Promise<any> {
  if (typeof input !== "string" || Buffer.byteLength(input, "utf8") > 16 * 1024) throw new Error("BG input must be text of at most 16 KiB");
  const id = key(cfg, bgId);
  let state = inputs.get(id);
  if (!state) {
    if (inputs.size >= 512) {
      const idle =
        [...inputs].find(([, item]) => !item.busy && !item.pending) ??
        [...inputs].find(([, item]) => !item.busy && !item.pending?.uncertain);
      if (!idle) throw new Error("BG input tracking capacity exhausted");
      inputs.delete(idle[0]);
    }
    state = { busy: false };
    inputs.set(id, state);
  }
  if (state.busy) throw new Error("BG input busy; wait for the existing input receipt");
  state.busy = true;
  try {
    // /bg/read's limit budgets the complete JSON snapshot, including input
    // metadata. Omit it to use the Node's bounded 32 KiB default.
    const status = await call("/bg/read", { bgId });
    const remote = status.input;
    if (!remote || remote.closed || remote.status === "disabled" || remote.status === "failed") {
      throw new Error("BG standard input is unavailable or closed");
    }
    if (state.pending) {
      const previous = state.pending;
      if (previous.uncertain) throw new Error("previous BG input delivery is unknown; recover its original sequence and text before sending new input");
      if (Number(remote.lastSeq) === previous.seq && ["written", "failed"].includes(remote.status)) state.pending = undefined;
      else if (Number(remote.pendingSeq) === previous.seq || Number(remote.nextSeq) > previous.seq) {
        throw new Error("previous BG input is still pending or its receipt is no longer retained; observe/recover that input before sending new text");
      } else {
        state.pending = undefined;
      }
    }
    if (Number(remote.pendingSeq) > 0) throw new Error("BG input busy; its one pending slot is occupied");
    const seq = Number(remote.nextSeq);
    if (!Number.isSafeInteger(seq) || seq <= 0) throw new Error("invalid BG input sequence from Node");
    // The immutable Brain node_request stores the original text for recovery.
    // Local bookkeeping only guards sequence allocation while its ACK is unknown.
    const pending: InputReceipt = { seq, uncertain: true };
    state.pending = pending;
    try {
      const result = await call("/bg/write", { bgId, input, inputSeq: seq, ...(eof ? { eof: true } : {}) });
      pending.uncertain = false;
      if (
        ["written", "failed"].includes(result.status) ||
        (eof && ["accepted", "writing", "written", "failed"].includes(result.status))
      ) {
        state.pending = undefined;
      }
      return result;
    } catch (error) {
      const body = (error as any)?.body;
      if (body?.thisAttemptAccepted === false || (error as any)?.status === 429) state.pending = undefined;
      throw error;
    }
  } finally {
    state.busy = false;
  }
}

export function forgetBgInputState(cfg: NodeConfig, bgId: string): void {
  const id = key(cfg, bgId);
  const state = inputs.get(id);
  if (state && !state.busy) {
    inputs.delete(id);
  } else if (state) {
    state.pending = undefined;
  }
}

export function rememberBgInputRecovery(cfg: NodeConfig, bgId: string, seq: number, status: string): void {
  const state = inputs.get(key(cfg, bgId));
  if (state?.pending?.seq !== seq) return;
  state.pending.uncertain = false;
  if (["written", "failed"].includes(status)) state.pending = undefined;
}
