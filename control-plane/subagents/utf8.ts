import {
  SUBAGENT_BATCH_OUTPUT_MAX_BYTES,
  SUBAGENT_DETAILS_MAX_BYTES,
  SUBAGENT_ITEM_OUTPUT_MAX_BYTES,
  type SubagentTaskOutcome,
  type SubagentTerminalStatus,
} from "./types.ts";

/**
 * Sanitize lone UTF-16 surrogates before UTF-8 encoding so output never emits U+FFFD
 * from slicing or malformed input.
 */
function isLoneSurrogate(codePoint: number): boolean {
  return codePoint >= 0xd800 && codePoint <= 0xdfff;
}

/**
 * Strictly code-point-safe UTF-8 byte truncation.
 * Never splits multi-byte UTF-8 sequences or UTF-16 surrogate pairs, and never emits U+FFFD.
 */
export function truncateUtf8(
  input: string,
  maxBytes: number,
  suffix = "\n…[truncated]",
): { text: string; truncated: boolean; bytes: number } {
  if (maxBytes <= 0) {
    for (const ch of input) {
      if (!isLoneSurrogate(ch.codePointAt(0)!)) {
        return { text: "", truncated: true, bytes: 0 };
      }
    }
    return { text: "", truncated: false, bytes: 0 };
  }
  const cleanChars: string[] = [];
  let totalBytes = 0;
  let exceeded = false;
  for (const ch of input) {
    const cp = ch.codePointAt(0)!;
    if (isLoneSurrogate(cp)) continue;
    const b = Buffer.byteLength(ch, "utf8");
    if (totalBytes + b > maxBytes) {
      exceeded = true;
      break;
    }
    cleanChars.push(ch);
    totalBytes += b;
  }
  if (!exceeded) {
    return { text: cleanChars.join(""), truncated: false, bytes: totalBytes };
  }

  const suffixBytes = suffix ? Buffer.byteLength(suffix, "utf8") : 0;
  if (maxBytes <= suffixBytes) {
    return { text: cleanChars.join(""), truncated: true, bytes: totalBytes };
  }

  const budget = maxBytes - suffixBytes;
  let used = 0;
  const parts: string[] = [];
  for (const ch of cleanChars) {
    const b = Buffer.byteLength(ch, "utf8");
    if (used + b > budget) break;
    parts.push(ch);
    used += b;
  }
  const result = parts.join("") + suffix;
  return { text: result, truncated: true, bytes: used + suffixBytes };
}

function overallBatchStatus(outcomes: readonly SubagentTaskOutcome[]): SubagentTerminalStatus | "partial_failure" {
  if (outcomes.length === 0) return "failed";
  if (outcomes.some((o) => o.status === "unknown_outcome")) return "unknown_outcome";
  if (outcomes.every((o) => o.status === "succeeded")) return "succeeded";
  if (outcomes.length === 1) return outcomes[0].status;
  if (outcomes.some((o) => o.status === "succeeded")) return "partial_failure";
  if (outcomes.every((o) => o.status === "canceled")) return "canceled";
  if (outcomes.every((o) => o.status === "timed_out")) return "timed_out";
  if (outcomes.every((o) => o.status === "interrupted")) return "interrupted";
  return "failed";
}

export function formatSubagentBatchEnvelope(
  outcomes: readonly SubagentTaskOutcome[],
  overrideOverallStatus?: SubagentTerminalStatus | "partial_failure",
): { text: string; details: Record<string, unknown>; isError: boolean } {
  const status = overrideOverallStatus ?? overallBatchStatus(outcomes);
  const succeeded = outcomes.filter((o) => o.status === "succeeded").length;
  const headerLines = [
    `Subagent batch (${outcomes.length} task${outcomes.length === 1 ? "" : "s"}): ${status} (${succeeded}/${outcomes.length} succeeded)`,
  ];
  const header = headerLines.join("\n");
  const headerBytes = Buffer.byteLength(header, "utf8") + 2;

  const perItemEnvelopeAllowance = Math.max(
    256,
    Math.floor((SUBAGENT_BATCH_OUTPUT_MAX_BYTES - headerBytes) / Math.max(1, outcomes.length)),
  );

  const sections: string[] = [];
  for (const item of outcomes) {
    const metaHeader = [
      `### [${item.index + 1}/${outcomes.length}] ${item.name} — ${item.status.toUpperCase()}`,
      `session: ${item.sessionId} | mode: ${item.mode} | model: ${item.model} | turns: ${item.turnsUsed} | duration: ${item.durationMs}ms${item.nodes.length ? ` | nodes: ${item.nodes.join(",")}` : ""}`,
    ];
    if (item.error) {
      metaHeader.push(`error: ${truncateUtf8(item.error, 256, "…").text}`);
    }
    if (item.unresolvedOperations?.length) {
      const refs = item.unresolvedOperations
        .map((op) => `${op.node}:${op.pathname}(${op.operationRef})`)
        .join(", ");
      metaHeader.push(`unresolved: ${truncateUtf8(refs, 384, "…").text}`);
    }
    const prefix = metaHeader.join("\n") + "\n";
    const prefixBytes = Buffer.byteLength(prefix, "utf8");
    const bodyBudget = Math.min(
      SUBAGENT_ITEM_OUTPUT_MAX_BYTES,
      Math.max(64, perItemEnvelopeAllowance - prefixBytes - 4),
    );
    const rawBody = item.output.trim() || (item.error ? `(no assistant output; ${item.error})` : "(no output)");
    const body = truncateUtf8(rawBody, bodyBudget).text;
    sections.push(`${prefix}${body}`);
  }

  const combined = `${header}\n\n${sections.join("\n\n")}`;
  const finalText = truncateUtf8(combined, SUBAGENT_BATCH_OUTPUT_MAX_BYTES).text;

  const compactTasks = outcomes.map((item) => ({
    index: item.index,
    name: truncateUtf8(item.name, 64, "").text,
    sessionId: item.sessionId,
    status: item.status,
    mode: item.mode,
    nodes: item.nodes,
    model: item.model,
    thinkingLevel: item.thinkingLevel,
    durationMs: item.durationMs,
    turnsUsed: item.turnsUsed,
    ...(item.error ? { error: truncateUtf8(item.error, 160, "…").text } : {}),
    ...(item.unresolvedOperations?.length
      ? {
          unresolvedOperations: item.unresolvedOperations.slice(0, 8).map((op) => ({
            operationRef: truncateUtf8(String(op.operationRef ?? ""), 128, "…").text,
            node: truncateUtf8(String(op.node ?? ""), 64, "…").text,
            pathname: truncateUtf8(String(op.pathname ?? ""), 96, "…").text,
            ...(op.toolName ? { toolName: truncateUtf8(String(op.toolName), 48, "…").text } : {}),
          })),
        }
      : {}),
  }));

  const details: Record<string, unknown> = {
    status,
    total: outcomes.length,
    succeeded,
    failed: outcomes.length - succeeded,
    tasks: compactTasks,
  };

  if (Buffer.byteLength(JSON.stringify(details), "utf8") > SUBAGENT_DETAILS_MAX_BYTES) {
    for (const task of compactTasks) {
      delete (task as Record<string, unknown>).error;
      if (Buffer.byteLength(JSON.stringify(details), "utf8") <= SUBAGENT_DETAILS_MAX_BYTES) break;
    }
  }
  if (Buffer.byteLength(JSON.stringify(details), "utf8") > SUBAGENT_DETAILS_MAX_BYTES) {
    details.tasks = compactTasks.map(({ index, sessionId, status: taskStatus, mode, durationMs, turnsUsed, unresolvedOperations }) => ({
      index,
      sessionId: truncateUtf8(String(sessionId ?? ""), 64, "").text,
      status: taskStatus,
      mode,
      durationMs,
      turnsUsed,
      ...(unresolvedOperations ? { unresolvedOperations: unresolvedOperations.slice(0, 2) } : {}),
    }));
  }
  if (Buffer.byteLength(JSON.stringify(details), "utf8") > SUBAGENT_DETAILS_MAX_BYTES) {
    details.tasks = compactTasks.map(({ index, sessionId, status: taskStatus, mode }) => ({
      index,
      sessionId: truncateUtf8(String(sessionId ?? ""), 64, "").text,
      status: taskStatus,
      mode,
    }));
  }

  const isError = status !== "succeeded";
  return { text: finalText, details, isError };
}
