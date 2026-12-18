import { randomUUID } from "node:crypto";
import type { BrainClient } from "../brain/client.ts";
import type { BrainRecoveryView } from "../brain/http-stage-store.ts";
import { extractText, type makeStyle } from "./cli-args.ts";

function committedPromptAnswer(
  view: BrainRecoveryView,
  sessionId: string,
  baseline: number,
  operationId: string,
  prompt: string,
): { answer?: { content?: unknown; stopReason?: string; errorMessage?: string }; queued: boolean; received: boolean } {
  const unknown = () => new Error("Cannot verify which committed reply belongs to this prompt");
  if (view?.sessionId !== sessionId || view.branchId !== "main"
    || !Array.isArray(view.stages) || !Number.isSafeInteger(view.history?.head)
    || view.history.head < baseline || (view.compactedBeforeIndex ?? 0) > baseline) {
    throw unknown();
  }

  let previousHead = baseline;
  let admitted = false;
  let takeHead = 0;
  let generation = false;
  const historyHeads = new Set([baseline]);
  for (const { stage, receipt } of view.stages) {
    if (receipt.head <= baseline) continue;
    if (stage.sessionId !== sessionId || stage.branchId !== view.branchId || receipt.stageId !== stage.stageId
      || !Number.isSafeInteger(receipt.head) || receipt.head <= previousHead || receipt.head > view.history.head) {
      throw unknown();
    }
    previousHead = receipt.head;
    const payload = stage.payload as { lane?: string; historyHead?: number; message?: { role?: string; content?: unknown } };
    if (stage.kind === "queued_input" && stage.stageId === operationId) {
      if (payload?.lane !== "steer" || payload.message?.role !== "user" || extractText(payload.message.content) !== prompt) {
        throw unknown();
      }
      admitted = true;
    }
    if (stage.kind === "queue_take") {
      const items = receipt.queueEffect?.kind === "take" ? receipt.queueEffect.items : [];
      if (takeHead || items.length !== 1 || items[0]?.itemId !== operationId
        || items[0].message?.role !== "user" || extractText(items[0].message.content) !== prompt) {
        throw unknown();
      }
      takeHead = receipt.head;
    }
    if (stage.kind === "user_message" || stage.kind === "external_event" && stage.historyDelta !== undefined) {
      throw unknown();
    }
    if (stage.kind === "generation_context") {
      if (!takeHead || typeof payload?.historyHead !== "number"
        || payload.historyHead < takeHead || !historyHeads.has(payload.historyHead)) {
        throw unknown();
      }
      generation = true;
    }
    if (stage.kind === "assistant_message") {
      const message = stage.historyDelta as { role?: string; content?: unknown; stopReason?: string; errorMessage?: string };
      if (!generation || message?.role !== "assistant") throw unknown();
      if (message.stopReason !== "toolUse") return { answer: message, queued: false, received: true };
      generation = false;
    }
    historyHeads.add(receipt.head);
  }

  if (previousHead !== view.history.head) throw unknown();
  const queued = Boolean(view.queue?.steer?.some((item) => item.itemId === operationId));
  return { queued, received: admitted || Boolean(takeHead) || queued };
}

export async function runOneShot(
  client: BrainClient,
  sessionId: string,
  prompt: string,
  stdout: NodeJS.WritableStream,
  stderr: NodeJS.WritableStream,
  s: ReturnType<typeof makeStyle>,
  fatalSignal?: AbortSignal,
): Promise<number> {
  const abort = new AbortController();
  const sessionPath = `/sessions/${encodeURIComponent(sessionId)}`;
  const operationId = randomUUID();
  let baseline: number | undefined;
  let interrupted = false;
  let evidenceTimer: ReturnType<typeof setTimeout> | undefined;
  const requireEvidence = () => {
    evidenceTimer ??= setTimeout(() => abort.abort(new Error("Timed out waiting for committed prompt evidence")), 30_000);
  };
  const clearEvidenceTimer = () => {
    clearTimeout(evidenceTimer);
    evidenceTimer = undefined;
  };
  const onSignal = () => {
    interrupted = true;
    abort.abort();
  };
  const onFatalAbort = () => {
    abort.abort(fatalSignal?.reason ?? new Error("Local Brain host exited unexpectedly"));
  };
  if (fatalSignal?.aborted) {
    onFatalAbort();
  } else {
    fatalSignal?.addEventListener("abort", onFatalAbort, { once: true });
  }
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    requireEvidence();
    for await (const ev of client.agUiEvents(sessionId, abort.signal)) {
      if (abort.signal.aborted) break;
      if (ev.type === "STATE_SNAPSHOT" && baseline === undefined) {
        const snapshot = ev.snapshot;
        const queue = snapshot?.queue;
        const runtime = snapshot?.runtime;
        if (snapshot?.sessionId !== sessionId || !Number.isSafeInteger(snapshot.history?.head)
          || runtime?.isStreaming !== false || runtime?.recovering !== false
          || !["steer", "followUp", "events", "nextTurn"].every((lane) => Array.isArray(queue?.[lane]) && queue[lane].length === 0)) {
          throw new Error("Cannot submit a one-shot prompt without a confirmed idle session");
        }
        baseline = snapshot.history.head;
        try {
          const reply = await client.request(`${sessionPath}/input`, { text: prompt, operationId }, abort.signal);
          if (reply?.accepted !== true || reply.operationId !== operationId) throw new Error("Input acknowledgment is missing");
        } catch (error) {
          abort.signal.throwIfAborted();
          const view = await client.request(sessionPath, undefined, abort.signal);
          const proof = committedPromptAnswer(view, sessionId, baseline!, operationId, prompt);
          if (!proof.received) throw new Error(`Prompt admission is unknown (operation ${operationId})`, { cause: error });
        }
        clearEvidenceTimer();
        continue;
      }
      if (ev.type === "CUSTOM" && ev.name === "brain_disconnect") {
        requireEvidence();
        continue;
      }
      if (baseline === undefined) continue;
      const committedAssistant = ev.type === "CUSTOM" && ev.name === "message_committed"
        && ev.value?.message?.role === "assistant" && ev.value.message.stopReason !== "toolUse";
      if (!committedAssistant && !["STATE_SNAPSHOT", "RUN_FINISHED", "RUN_ERROR"].includes(ev.type)) continue;

      let view: BrainRecoveryView & { runtime?: { isStreaming?: boolean; recovering?: boolean } };
      try {
        view = await client.request(sessionPath, undefined, abort.signal);
      } catch {
        abort.signal.throwIfAborted();
        requireEvidence();
        continue;
      }
      abort.signal.throwIfAborted();
      const proof = committedPromptAnswer(view, sessionId, baseline, operationId, prompt);
      if (proof.answer) {
        const { answer } = proof;
        if (answer.stopReason !== "stop") {
          throw new Error(answer.errorMessage || `Prompt reply ended with ${answer.stopReason ?? "unknown status"}`);
        }
        const text = extractText(answer.content);
        if (text) {
          await new Promise<void>((resolve, reject) => {
            stdout.write(text.endsWith("\n") ? text : `${text}\n`, (error) => error ? reject(error) : resolve());
          });
        }
        return interrupted ? 130 : 0;
      }
      if (!proof.queued && (ev.type === "RUN_FINISHED" || ev.type === "RUN_ERROR"
        || ev.type === "STATE_SNAPSHOT" && view.runtime?.isStreaming === false && view.runtime.recovering === false && !proof.received)) {
        throw new Error(ev.type === "RUN_ERROR" && ev.message
          ? String(ev.message)
          : `Prompt ended without a verified final reply (operation ${operationId})`);
      }
      if (ev.type === "STATE_SNAPSHOT" && (proof.queued || view.runtime?.isStreaming === true)) clearEvidenceTimer();
    }
    abort.signal.throwIfAborted();
    throw new Error("Event stream ended without a verified final reply");
  } catch (error) {
    if (fatalSignal?.aborted) return 1;
    if (interrupted) return 130;
    stderr.write(s.red(`[error] ${error instanceof Error ? error.message : String(error)}\n`));
    return 1;
  } finally {
    abort.abort();
    clearEvidenceTimer();
    fatalSignal?.removeEventListener("abort", onFatalAbort);
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}
