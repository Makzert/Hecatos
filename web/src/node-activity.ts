import type { BrainNodeInfo } from "./brain-api.ts";
import { formatDurationMs } from "./duration.ts";

export interface NodeActivityDisplay {
  tone: "warn" | "busy" | "active";
  label: string;
  detail?: string;
  title?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function cleanText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function nonNegativeInt(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

function nonNegativeFinite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function formatNodeActivity(health: BrainNodeInfo["health"] | unknown): NodeActivityDisplay | null {
  if (!isRecord(health)) return null;
  const lane = isRecord(health.mutationLane) ? health.mutationLane : undefined;
  const hasBgField = typeof health.runningBgCount === "number" && Number.isFinite(health.runningBgCount);
  if (!lane && !hasBgField) return null;

  const draining = cleanText(lane?.draining);
  const busy = lane?.busy === true;
  const qDepth = nonNegativeInt(lane?.queueDepth);
  const bgCount = nonNegativeInt(health.runningBgCount);

  if (draining) {
    const parts = [draining];
    if (qDepth > 0) parts.push(`${qDepth} queued`);
    if (bgCount > 0) parts.push(`${bgCount} bg`);
    return {
      tone: "warn",
      label: "Draining",
      detail: parts.join(" · "),
      title: draining,
    };
  }

  if (busy) {
    const holder = isRecord(lane?.holder) ? lane.holder : undefined;
    const kind = cleanText(holder?.kind) || "mutation";
    const elapsed = formatDurationMs(nonNegativeFinite(holder?.elapsedMs));
    const holderLabel = elapsed ? `${kind} (${elapsed})` : kind;
    const parts = [holderLabel];
    if (qDepth > 0) parts.push(`${qDepth} queued`);
    if (bgCount > 0) parts.push(`${bgCount} bg`);

    const bgId = cleanText(holder?.bgId);
    const preview = cleanText(holder?.preview);
    const titleParts: string[] = [];
    if (bgId) titleParts.push(`[${bgId}]`);
    if (preview) titleParts.push(preview);
    const title = titleParts.length > 0 ? titleParts.join(" ") : undefined;

    return {
      tone: "busy",
      label: "Busy",
      detail: parts.join(" · "),
      ...(title ? { title } : {}),
    };
  }

  if (qDepth > 0 && bgCount > 0) {
    return {
      tone: "active",
      label: `${qDepth} queued`,
      detail: `${bgCount} bg`,
    };
  }
  if (qDepth > 0) {
    return {
      tone: "active",
      label: `${qDepth} queued`,
    };
  }
  if (bgCount > 0) {
    return {
      tone: "active",
      label: `${bgCount} bg`,
    };
  }
  return null;
}
