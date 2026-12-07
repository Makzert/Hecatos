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
const CORE_V1_CAPABILITIES = [
  "bg-io-v1",
  "text-encoding-v1",
  "persistent-results-v1",
  "mutation-queue-v1",
  "exec-argv-v1",
  "journal-epoch-v1",
] as const;

export function healthBlock(n: NodeConfig, h: any): string[] {
  const mode = h.mode === "allowlist" ? `allowlist(${h.allowlistCount ?? 0})` : (h.mode ?? "?");
  const warning = n.transport === "legacy-http" || (n.allowInsecureHttp === true && n.transport !== "tailscale")
    ? " ⚠️ legacy 明文 HTTP"
    : "";
  const caps = Array.isArray(h.capabilities) ? h.capabilities.map((c: unknown) => String(c)) : [];
  const missing = CORE_V1_CAPABILITIES.filter((cap) => !caps.includes(cap));
  const capSummary = missing.length > 0
    ? `   ⚠️ missing capabilities: ${missing.join(", ")} (run node_update({ node: "${n.name}" }))`
    : `   capabilities(${caps.length}): ${caps.join(", ")}`;
  const lines = [
    `✅ ${n.name} — ${h.hostname} (v${h.version ?? "?"})`,
    `   ${h.os ?? "?"}/${h.arch ?? "?"} · ${mode} · up ${formatUptime(h.uptime)} · ${n.url}${warning}`,
    capSummary,
  ];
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
