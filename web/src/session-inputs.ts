import {
  WebInputNotAdmittedError,
  type BrainInput,
  type BrainInputImage,
  type BrainInputLane,
  type WebBrainClient,
} from "./brain-api.ts";
import { DRAFT_SESSION_ID } from "./draft-session.ts";

export const INPUT_IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;
const MAX_INPUT_IMAGE_BYTES = 256 * 1024;

interface DraftImage extends BrainInputImage {
  name: string;
}

export interface InputDraft {
  text: string;
  lane: BrainInputLane;
  images: readonly DraftImage[];
}

export interface PendingInput {
  operationId: string;
  draft: InputDraft;
  status: "sending" | "rejected" | "unknown" | "checking";
  error?: string;
}

interface SessionInputState {
  draft: InputDraft;
  pending: readonly PendingInput[];
  readingImages: boolean;
  clearing: boolean;
  feedback?: string;
}

const EMPTY_DRAFT: InputDraft = { text: "", lane: "steer", images: [] };
const INITIAL_STATE: SessionInputState = {
  draft: EMPTY_DRAFT,
  pending: [],
  readingImages: false,
  clearing: false,
};

function wireInput(draft: InputDraft): BrainInput {
  return {
    text: draft.text.trim(),
    lane: draft.lane,
    images: draft.images.map(({ type, mimeType, data }) => ({ type, mimeType, data })),
  };
}

function sameInput(left: InputDraft, right: InputDraft): boolean {
  return left.text.trim() === right.text.trim() && left.lane === right.lane && left.images.length === right.images.length
    && left.images.every(({ mimeType, data }, index) => right.images[index]?.mimeType === mimeType && right.images[index]?.data === data);
}

function makeOperationId(): string {
  return globalThis.crypto.randomUUID?.()
    ?? `op-${Array.from(globalThis.crypto.getRandomValues(new Uint32Array(4)), (part) => part.toString(16).padStart(8, "0")).join("")}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function readImage(file: File): Promise<DraftImage> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result !== "string" || !reader.result.includes(",")) {
        reject(new Error("Failed to read attachment"));
        return;
      }
      resolve({ type: "image", name: file.name, mimeType: file.type, data: reader.result.split(",", 2)[1] });
    };
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read attachment"));
    reader.readAsDataURL(file);
  });
}

export interface SessionQueueStamp {
  head: number;
  activationId?: string;
}

export interface SessionInputMeta {
  readonly hasDraft: boolean;
  readonly hasSendError: boolean;
}

export interface SessionInputsOptions {
  getQueueStamp?: (sessionId: string) => SessionQueueStamp | undefined;
  onQueueCleared?: (sessionId: string, expected?: SessionQueueStamp) => void;
}

function computeInputMeta(state: SessionInputState): SessionInputMeta | null {
  const hasDraft = Boolean(state.draft.text.trim() || state.draft.images.length > 0);
  const hasSendError = state.pending.some((p) => p.status === "rejected" || p.status === "unknown");
  return hasDraft || hasSendError ? { hasDraft, hasSendError } : null;
}

/** One in-memory input state per session for the lifetime of a connection. */
export class SessionInputs {
  private readonly sessions = new Map<string, SessionInputState>();
  private readonly listeners = new Set<() => void>();
  private metaSnapshot: ReadonlyMap<string, SessionInputMeta> = new Map();
  private readonly client: Pick<WebBrainClient, "sendInput" | "hasInputReceipt" | "clearQueue">;
  private readonly options: SessionInputsOptions;

  constructor(
    client: Pick<WebBrainClient, "sendInput" | "hasInputReceipt" | "clearQueue">,
    options: SessionInputsOptions = {},
  ) {
    this.client = client;
    this.options = options;
  }

  get(sessionId: string): SessionInputState {
    return this.sessions.get(sessionId) ?? INITIAL_STATE;
  }

  getMetaSnapshot = (): ReadonlyMap<string, SessionInputMeta> => this.metaSnapshot;

  hasLocalInput(sessionId: string): boolean {
    const state = this.sessions.get(sessionId);
    if (!state) return false;
    return Boolean(
      state.draft.text.trim() ||
        state.draft.images.length > 0 ||
        state.pending.length > 0 ||
        state.readingImages,
    );
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private syncMetaSnapshot(sessionId: string, nextMeta: SessionInputMeta | null): void {
    if (sessionId === DRAFT_SESSION_ID) return;
    const prevMeta = this.metaSnapshot.get(sessionId) ?? null;
    if (
      prevMeta === null && nextMeta === null ||
      (prevMeta !== null &&
        nextMeta !== null &&
        prevMeta.hasDraft === nextMeta.hasDraft &&
        prevMeta.hasSendError === nextMeta.hasSendError)
    ) {
      return;
    }
    const next = new Map(this.metaSnapshot);
    if (nextMeta === null) next.delete(sessionId);
    else next.set(sessionId, nextMeta);
    this.metaSnapshot = next;
  }

  deleteSession(sessionId: string): void {
    const hadSession = this.sessions.delete(sessionId);
    const hadMeta = this.metaSnapshot.has(sessionId);
    if (hadMeta) {
      this.syncMetaSnapshot(sessionId, null);
    }
    if (hadSession || hadMeta) {
      for (const listener of this.listeners) listener();
    }
  }

  private update(sessionId: string, transform: (state: SessionInputState) => SessionInputState) {
    const previous = this.get(sessionId);
    const state = transform(previous);
    if (state === previous) return;
    this.sessions.set(sessionId, state);
    this.syncMetaSnapshot(sessionId, computeInputMeta(state));
    for (const listener of this.listeners) listener();
  }

  setDraft(sessionId: string, patch: Partial<InputDraft>) {
    this.update(sessionId, (state) => ({ ...state, draft: { ...state.draft, ...patch } }));
  }

  clearDraft(sessionId: string, expectedDraft?: InputDraft) {
    this.update(sessionId, (state) => {
      if (expectedDraft !== undefined && !sameInput(state.draft, expectedDraft)) {
        return state;
      }
      if (
        state.draft.text === "" &&
        state.draft.lane === "steer" &&
        state.draft.images.length === 0 &&
        state.feedback === undefined
      ) {
        return state;
      }
      return { ...state, draft: EMPTY_DRAFT, feedback: undefined };
    });
  }

  async attach(sessionId: string, files: readonly File[]) {
    const state = this.get(sessionId);
    if (!files.length || state.readingImages) return;
    const limit = MAX_INPUT_IMAGE_BYTES * 4 / 3;
    const total = files.reduce((sum, file) => sum + Math.ceil(file.size / 3) * 4, 0)
      + state.draft.images.reduce((sum, image) => sum + image.data.length, 0);
    if (files.some((file) => !INPUT_IMAGE_TYPES.some((type) => type === file.type) || !file.size) || total > limit) {
      this.update(sessionId, (previous) => ({ ...previous, feedback: "Attachments must be PNG, JPEG, GIF, or WebP and 256 KiB total max." }));
      return;
    }
    this.update(sessionId, (previous) => ({ ...previous, readingImages: true }));
    try {
      const images = await Promise.all(files.map(readImage));
      this.update(sessionId, (previous) => {
        if (!previous.readingImages) return previous;
        return {
          ...previous,
          readingImages: false,
          draft: { ...previous.draft, images: [...previous.draft.images, ...images] },
        };
      });
    } catch (error) {
      this.update(sessionId, (previous) => {
        if (!previous.readingImages) return previous;
        return { ...previous, readingImages: false, feedback: errorMessage(error) };
      });
    }
  }

  hasMatchingInput(sessionId: string, draft = this.get(sessionId).draft): boolean {
    return this.get(sessionId).pending.some((pending) => sameInput(pending.draft, draft));
  }

  submit(sessionId: string, options: { asNew?: boolean; starter?: string } = {}) {
    if (sessionId === DRAFT_SESSION_ID) return;
    const state = this.get(sessionId);
    const draft: InputDraft = options.starter === undefined ? state.draft : { ...EMPTY_DRAFT, text: options.starter };
    if ((!draft.text.trim() && !draft.images.length) || state.readingImages) return;
    if (this.hasMatchingInput(sessionId, draft) && !options.asNew) {
      this.update(sessionId, (previous) => ({ ...previous, feedback: "A matching message is pending verification." }));
      return;
    }
    const pending: PendingInput = { operationId: makeOperationId(), draft, status: "sending" };
    this.update(sessionId, (previous) => ({ ...previous,
      draft: options.starter === undefined ? EMPTY_DRAFT : previous.draft,
      pending: [...previous.pending, pending],
      feedback: undefined,
    }));
    return this.send(sessionId, pending);
  }

  submitDraft(sessionId: string, draft: InputDraft) {
    if (sessionId === DRAFT_SESSION_ID) return;
    if (!draft.text.trim() && !draft.images.length) return;
    const pending: PendingInput = { operationId: makeOperationId(), draft, status: "sending" };
    this.update(sessionId, (previous) => ({
      ...previous,
      pending: [...previous.pending, pending],
      feedback: undefined,
    }));
    return this.send(sessionId, pending);
  }

  private replace(sessionId: string, expected: PendingInput, next?: PendingInput, feedback?: string) {
    this.update(sessionId, (state) => {
      if (!state.pending.includes(expected)) return state;
      return {
        ...state,
        pending: state.pending.flatMap((pending) => pending === expected ? next ?? [] : pending),
        ...(feedback ? { feedback } : {}),
      };
    });
  }

  private async send(sessionId: string, pending: PendingInput) {
    try {
      await this.client.sendInput(sessionId, wireInput(pending.draft), pending.operationId);
      this.replace(sessionId, pending);
    } catch (error) {
      const status = error instanceof WebInputNotAdmittedError ? "rejected" : "unknown";
      this.replace(sessionId, pending, { ...pending, status, error: errorMessage(error) });
    }
  }

  retry(sessionId: string, operationId: string) {
    const previous = this.get(sessionId).pending.find((pending) => pending.operationId === operationId);
    if (previous?.status !== "rejected") return;
    const sending: PendingInput = { ...previous, status: "sending", error: undefined };
    this.replace(sessionId, previous, sending);
    return this.send(sessionId, sending);
  }

  async verify(sessionId: string, operationId: string) {
    const previous = this.get(sessionId).pending.find((pending) => pending.operationId === operationId);
    if (previous?.status !== "unknown") return;
    const checking: PendingInput = { ...previous, status: "checking", error: undefined };
    this.replace(sessionId, previous, checking);
    try {
      const found = await this.client.hasInputReceipt(sessionId, operationId, wireInput(previous.draft));
      if (found) {
        this.replace(sessionId, checking, undefined, "Verified: original message was received.");
      } else {
        this.replace(sessionId, checking, { ...previous, error: "No receipt found for the original message." });
      }
    } catch (error) {
      this.replace(sessionId, checking, { ...previous, error: errorMessage(error) });
    }
  }

  confirmPending(sessionId: string, operationId: string) {
    const pending = this.get(sessionId).pending.find((input) => input.operationId === operationId);
    if (!pending) return;
    const feedback = pending.status === "sending" ? undefined : "Confirmed: original message was received.";
    this.replace(sessionId, pending, undefined, feedback);
  }

  dismiss(sessionId: string, operationId: string) {
    const pending = this.get(sessionId).pending.find((input) => input.operationId === operationId);
    if (!pending || (pending.status !== "unknown" && pending.status !== "rejected")) return;
    this.replace(sessionId, pending);
  }

  async clearQueue(sessionId: string) {
    if (sessionId === DRAFT_SESSION_ID) return;
    if (this.get(sessionId).clearing) return;
    const expected = this.options.getQueueStamp?.(sessionId);
    this.update(sessionId, (state) => ({ ...state, clearing: true }));
    let feedback: string;
    try {
      const cleared = await this.client.clearQueue(sessionId, makeOperationId());
      this.options.onQueueCleared?.(sessionId, expected);
      const count = cleared.steering.length + cleared.followUp.length;
      feedback = count ? `Cleared ${count} queued message${count === 1 ? "" : "s"}.` : "No queued messages to clear.";
    } catch (error) {
      feedback = `Could not confirm queue clear. ${errorMessage(error)}`;
    }
    this.update(sessionId, (state) => {
      if (!state.clearing) return state;
      return { ...state, clearing: false, feedback };
    });
  }
}
