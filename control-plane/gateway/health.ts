import { CURRENT_NODE_CAPABILITIES, type NodeVersionAssessment } from "./agent-release.ts";
import type { NodeConfig } from "./node-client.ts";

function formatUptime(sec: number): string {
  const s = Math.floor(sec || 0);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}d${h}h${m}m`;
  if (h > 0) return `${h}h${m}m`;
  return `${m}m${s % 60}s`;
}

function missingCapabilityHint(nodeName: string, h: any, versionStatus?: NodeVersionAssessment): string {
  if (versionStatus?.unsupportedPlatform) {
    return `unsupported platform ${h.os ?? "?"}/${h.arch ?? "?"}`;
  }
  if (versionStatus?.state === "rebuild_required") {
    return "rebuild local binary with bash node-agent/build-all.sh before node_update";
  }
  if (versionStatus?.upgradeBlockedReason === "node_allowlist_mode") {
    return "node runs in --allowlist mode; replace binary manually";
  }
  if (versionStatus?.upgradeBlockedReason === "missing_update_signature") {
    return "sign local binary (.sig) before node_update";
  }
  if (versionStatus?.upgradeBlockedReason === "local_resources_disabled") {
    return "local node_update is disabled on this host";
  }
  if (versionStatus?.state === "no_local_binary") {
    return `build ${h.os ?? "?"}/${h.arch ?? "?"} binary with bash node-agent/build-all.sh`;
  }
  return `run node_update({ node: "${nodeName}" })`;
}

const STANDARD_CAPABILITY_SET = new Set<string>(CURRENT_NODE_CAPABILITIES);

function formatCapabilitiesLine(caps: readonly string[], missing: readonly string[], view: "summary" | "full"): string {
  const capSet = new Set(caps);
  const hasAllStandard = missing.length === 0 && CURRENT_NODE_CAPABILITIES.every((cap) => capSet.has(cap));
  if (view === "summary" && hasAllStandard) {
    const extras = caps.filter((cap) => !STANDARD_CAPABILITY_SET.has(cap));
    const extraPart = extras.length > 0 ? ` + ${extras.join(", ")}` : "";
    return `   capabilities(${caps.length}): all ${CURRENT_NODE_CAPABILITIES.length} standard${extraPart} (full list: node_status({ node: "<name>" }))`;
  }
  return `   capabilities(${caps.length}): ${caps.join(", ")}`;
}

export function healthBlock(
  n: NodeConfig,
  h: any,
  versionStatus?: NodeVersionAssessment,
  view: "summary" | "full" = "full",
): string[] {
  const mode = h.mode === "allowlist" ? `allowlist(${h.allowlistCount ?? 0})` : (h.mode ?? "?");
  const warning = n.transport === "legacy-http" || (n.allowInsecureHttp === true && n.transport !== "tailscale")
    ? " ⚠️ legacy 明文 HTTP"
    : "";
  const buildSeqPart =
    typeof h.buildSeq === "number" && Number.isSafeInteger(h.buildSeq) && h.buildSeq > 0
      ? ` #${h.buildSeq}`
      : "";
  const caps = Array.isArray(h.capabilities) ? h.capabilities.map((c: unknown) => String(c)) : [];
  const missing = versionStatus
    ? versionStatus.missingCapabilities
    : CURRENT_NODE_CAPABILITIES.filter((cap) => !caps.includes(cap));
  const lines = [
    `✅ ${n.name} — ${h.hostname} (v${h.version ?? "?"}${buildSeqPart})`,
    `   ${h.os ?? "?"}/${h.arch ?? "?"} · ${mode} · up ${formatUptime(h.uptime)} · ${n.url}${warning}`,
    formatCapabilitiesLine(caps, missing, view),
  ];
  if (missing.length > 0) {
    lines.push(`   ⚠️ missing capabilities: ${missing.join(", ")} (${missingCapabilityHint(n.name, h, versionStatus)})`);
  }
  if (versionStatus && versionStatus.state !== "up_to_date") {
    if (versionStatus.state === "ahead_of_controller") {
      lines.push(`   ℹ️ version: ${versionStatus.reason}`);
    } else if (versionStatus.state === "outdated") {
      const actionNote = versionStatus.canUpgrade
        ? ` — run node_update({ node: "${n.name}" })`
        : versionStatus.upgradeBlockedReason === "node_allowlist_mode"
          ? " (blocked: node in --allowlist mode)"
          : versionStatus.upgradeBlockedReason === "missing_update_signature"
            ? " (blocked: missing valid .sig sidecar for update-signature-v3)"
            : versionStatus.upgradeBlockedReason === "local_resources_disabled"
              ? " (local node_update disabled on this host)"
              : "";
      lines.push(`   ⚠️ version: ${versionStatus.reason}${actionNote}`);
    } else if (versionStatus.state === "rebuild_required" || versionStatus.state === "no_local_binary" || versionStatus.state === "unknown") {
      lines.push(`   ⚠️ version: ${versionStatus.reason}`);
    }
  }
  const lane = h.mutationLane && typeof h.mutationLane === "object" ? h.mutationLane : undefined;
  const runningBgCount = typeof h.runningBgCount === "number" ? h.runningBgCount : undefined;
  if (lane || runningBgCount !== undefined) {
    let laneText = "idle";
    if (lane?.draining) {
      laneText = `draining (${lane.draining})`;
    } else if (lane?.busy) {
      const holder = lane.holder && typeof lane.holder === "object" ? lane.holder : undefined;
      const elapsedSec = holder && typeof holder.elapsedMs === "number" ? `${(holder.elapsedMs / 1000).toFixed(1)}s` : "?";
      const bgPart = holder?.bgId ? ` bgId=${holder.bgId}` : "";
      const previewPart = holder?.preview ? ` "${holder.preview}"` : "";
      laneText = `busy (${holder?.kind ?? "mutation"}${bgPart}, ${elapsedSec}${previewPart})`;
    }
    const qDepth = typeof lane?.queueDepth === "number" ? lane.queueDepth : 0;
    const bgPart = runningBgCount !== undefined ? ` · runningBg: ${runningBgCount}` : "";
    lines.push(`   mutationLane: ${laneText} · queued: ${qDepth}${bgPart}`);
  }
  return lines;
}
