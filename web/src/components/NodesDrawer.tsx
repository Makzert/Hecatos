import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowUpCircle, Check, Copy, Plus, RefreshCw, Server, Trash2, X } from "lucide-react";
import {
  WebBrainAuthError,
  type BrainNodeInfo,
  type BrainNodeVersionStatus,
  type OnboardInviteResult,
  type OnboardStatus,
  type WebBrainClient,
} from "../brain-api.ts";
import { formatNodeActivity } from "../node-activity.ts";
import { useCopyFeedback } from "./useCopyFeedback.ts";

function versionBadgeInfo(vs: BrainNodeVersionStatus): { label: string; tone: "ok" | "warn" | "info" | "muted" } {
  switch (vs.state) {
    case "up_to_date":
      return { label: "Up to date", tone: "ok" };
    case "outdated":
      return { label: vs.targetVersion ? `Update → v${vs.targetVersion}` : "Update available", tone: "warn" };
    case "rebuild_required":
      return { label: "Rebuild local binary", tone: "warn" };
    case "ahead_of_controller":
      return { label: "Ahead", tone: "info" };
    case "no_local_binary":
      return { label: "No local binary", tone: "muted" };
    default:
      return { label: "Unknown", tone: "muted" };
  }
}

function formatUptime(sec?: number): string {
  if (!sec || !Number.isFinite(sec)) return "-";
  const s = Math.floor(sec);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m ${s % 60}s`;
}

function upgradeBlockedLabel(reason?: BrainNodeVersionStatus["upgradeBlockedReason"]): string | null {
  switch (reason) {
    case "node_allowlist_mode":
      return "Upgrade disabled: node runs in --allowlist mode";
    case "missing_update_signature":
      return "Upgrade disabled: missing valid .sig sidecar (update-signature-v3)";
    case "local_resources_disabled":
      return "Upgrade disabled: local host updates are disabled on this controller";
    default:
      return null;
  }
}

export function NodesDrawer({
  client,
  open,
  isOverlay = false,
  onClose,
  onError,
  nodes,
  nodesLoading,
  nodesError,
  onRefreshNodes,
}: {
  client: WebBrainClient;
  open: boolean;
  isOverlay?: boolean;
  onClose: () => void;
  onError?: (err: unknown) => void;
  nodes: readonly BrainNodeInfo[];
  nodesLoading: boolean;
  nodesError: string | null;
  onRefreshNodes: (probe?: boolean) => Promise<void>;
}) {
  const [onboard, setOnboard] = useState<OnboardStatus | null>(null);
  const [latestInvite, setLatestInvite] = useState<OnboardInviteResult | null>(null);
  const [onboardLoading, setOnboardLoading] = useState(false);
  const [onboardError, setOnboardError] = useState<string | null>(null);
  const [upgradingNodes, setUpgradingNodes] = useState<Set<string>>(() => new Set());
  const [upgradeNotice, setUpgradeNotice] = useState<string | null>(null);
  const [upgradeError, setUpgradeError] = useState<string | null>(null);
  const { copiedKey, copy } = useCopyFeedback(1500);
  const mountedRef = useRef(true);
  const clientGenRef = useRef(0);
  const refreshSeqRef = useRef(0);
  const upgradingRef = useRef(false);
  const upgradeAbortRef = useRef<AbortController | null>(null);

  const loading = nodesLoading || onboardLoading;
  const error = upgradeError || onboardError || nodesError;
  const isUpgrading = upgradingNodes.size > 0;
  const outdatedUpgradeable = nodes.filter((n) => n.online && n.versionStatus?.canUpgrade === true);
  const hasOfflineNodes = nodes.length > 0 && nodes.some((n) => n.online === false);
  const onlineCount = hasOfflineNodes ? nodes.filter((n) => n.online === true).length : 0;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      upgradeAbortRef.current?.abort();
      upgradeAbortRef.current = null;
      upgradingRef.current = false;
    };
  }, []);

  const refreshOnboard = useCallback(async () => {
    const gen = clientGenRef.current;
    const seq = ++refreshSeqRef.current;
    setOnboardLoading(true);
    setOnboardError(null);
    try {
      const onboardSt = await client.onboardStatus();
      if (!mountedRef.current || clientGenRef.current !== gen || refreshSeqRef.current !== seq) return;
      setOnboard(onboardSt);
    } catch (err) {
      if (!mountedRef.current || clientGenRef.current !== gen || refreshSeqRef.current !== seq) return;
      if (err instanceof WebBrainAuthError) onError?.(err);
      setOnboardError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current && clientGenRef.current === gen && refreshSeqRef.current === seq) {
        setOnboardLoading(false);
      }
    }
  }, [client, onError]);

  const refresh = useCallback(async () => {
    await Promise.all([onRefreshNodes(true), refreshOnboard()]);
  }, [onRefreshNodes, refreshOnboard]);

  useEffect(() => {
    clientGenRef.current += 1;
    refreshSeqRef.current += 1;
    upgradeAbortRef.current?.abort();
    upgradeAbortRef.current = null;
    upgradingRef.current = false;
    setUpgradingNodes(new Set());
    setUpgradeNotice(null);
    setUpgradeError(null);
    setOnboardLoading(false);
    setOnboardError(null);
    setOnboard(null);
    setLatestInvite(null);
  }, [client]);

  const handleUpgrade = useCallback(
    async (targetNames: string[]) => {
      if (targetNames.length === 0 || upgradingRef.current) return;
      const gen = clientGenRef.current;
      upgradingRef.current = true;
      const ac = new AbortController();
      upgradeAbortRef.current = ac;
      setUpgradingNodes(new Set(targetNames));
      setUpgradeError(null);
      setUpgradeNotice(null);
      try {
        const res = await client.upgradeNodes({ nodes: targetNames }, ac.signal);
        if (!mountedRef.current || clientGenRef.current !== gen) return;
        const failedItems = res.results.filter(
          (r) =>
            r.status === "failed" ||
            r.status === "offline" ||
            r.status === "no_local_binary" ||
            r.status === "unsupported_platform" ||
            r.status === "blocked_allowlist" ||
            r.status === "blocked_missing_signature",
        );
        if (failedItems.length > 0) {
          const detail = failedItems.map((r) => `${r.node}: ${r.error ?? r.reason ?? r.status}`).join("; ");
          setUpgradeError(
            `Upgrade finished (${res.summary.upgraded} upgraded, ${res.summary.upToDate} up-to-date, ${res.summary.failed} failed): ${detail}`,
          );
        } else {
          setUpgradeNotice(
            `Upgrade completed: ${res.summary.upgraded} upgraded, ${res.summary.upToDate} up-to-date${res.summary.skipped > 0 ? `, ${res.summary.skipped} skipped` : ""}.`,
          );
        }
        if (mountedRef.current && clientGenRef.current === gen) {
          await onRefreshNodes(true);
        }
      } catch (err) {
        if (!mountedRef.current || clientGenRef.current !== gen) return;
        if (ac.signal.aborted) return;
        if (err instanceof WebBrainAuthError) onError?.(err);
        setUpgradeError(err instanceof Error ? err.message : String(err));
      } finally {
        if (upgradeAbortRef.current === ac) {
          upgradeAbortRef.current = null;
        }
        if (clientGenRef.current === gen) {
          upgradingRef.current = false;
          if (mountedRef.current) {
            setUpgradingNodes(new Set());
          }
        }
      }
    },
    [client, onError, onRefreshNodes],
  );

  useEffect(() => {
    if (open) void refresh();
  }, [open, refresh]);

  const handleInvite = async () => {
    const gen = clientGenRef.current;
    setOnboardError(null);
    try {
      const inv = await client.onboardInvite();
      if (!mountedRef.current || clientGenRef.current !== gen) return;
      setLatestInvite(inv);
      await refresh();
    } catch (err) {
      if (!mountedRef.current || clientGenRef.current !== gen) return;
      if (err instanceof WebBrainAuthError) onError?.(err);
      setOnboardError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRevoke = async (code?: string) => {
    const gen = clientGenRef.current;
    setOnboardError(null);
    try {
      const next = await client.onboardRevoke(code);
      if (!mountedRef.current || clientGenRef.current !== gen) return;
      setOnboard(next);
      if (!code || latestInvite?.invite === code) setLatestInvite(null);
    } catch (err) {
      if (!mountedRef.current || clientGenRef.current !== gen) return;
      if (err instanceof WebBrainAuthError) onError?.(err);
      setOnboardError(err instanceof Error ? err.message : String(err));
    }
  };

  if (!open) return null;

  return (
    <aside
      className={`nodes-drawer ${isOverlay ? "nodes-drawer-overlay" : ""}`}
      role={isOverlay ? "dialog" : undefined}
      aria-modal={isOverlay ? true : undefined}
      aria-label="Nodes and onboarding"
    >
      <div className="drawer-header">
        <div className="drawer-title">
          <Server size={16} />
          <span>Nodes &amp; Onboarding</span>
        </div>
        <div className="drawer-actions">
          <button
            type="button"
            className="icon-btn"
            onClick={() => {
              if (!upgradingRef.current) {
                setUpgradeError(null);
                setUpgradeNotice(null);
              }
              void refresh();
            }}
            title="Refresh"
          >
            <RefreshCw size={15} className={loading ? "spin" : ""} />
          </button>
          <button type="button" className="icon-btn" onClick={onClose} title="Close">
            <X size={16} />
          </button>
        </div>
      </div>

      {error && <div className="drawer-error">{error}</div>}
      {upgradeNotice && !error && <div className="node-upgrade-notice">{upgradeNotice}</div>}

      <div className="drawer-section">
        <div className="section-header-row">
          <span className="section-label-group">
            <span className="section-label">Configured Nodes ({nodes.length})</span>
            {hasOfflineNodes && (
              <span className="section-sub-meta">
                {onlineCount}/{nodes.length} online
              </span>
            )}
          </span>
          {outdatedUpgradeable.length > 0 && (
            <button
              type="button"
              className="btn-secondary-sm"
              disabled={isUpgrading}
              onClick={() => void handleUpgrade(outdatedUpgradeable.map((n) => n.name))}
              title="Sequentially upgrade all outdated online nodes"
            >
              <ArrowUpCircle size={13} />
              {isUpgrading ? "Upgrading…" : `Upgrade Outdated (${outdatedUpgradeable.length})`}
            </button>
          )}
        </div>
        {nodes.length === 0 ? (
          <div className="muted-empty">No remote nodes registered yet.</div>
        ) : (
          <div className="node-list">
            {nodes.map((n) => {
              const vs = n.online ? n.versionStatus : undefined;
              const badge = vs ? versionBadgeInfo(vs) : null;
              const activity = n.online && n.health ? formatNodeActivity(n.health) : null;
              const nodeUpgrading = upgradingNodes.has(n.name);
              return (
                <div key={n.name} className="node-card">
                  <div className="node-card-top">
                    <span className={`dot ${n.online ? "dot-green" : "dot-red"}`} />
                    <span className="node-name">{n.name}</span>
                    <span className="node-transport">{n.transport || "default"}</span>
                  </div>
                  <div className="node-url">{n.url}</div>
                  {n.online && n.health ? (
                    <>
                      <div className="node-meta">
                        {n.health.hostname} · {n.health.os}/{n.health.arch} · v{n.health.version}
                        {typeof n.health.buildSeq === "number" && n.health.buildSeq > 0 ? ` #${n.health.buildSeq}` : ""} · up{" "}
                        {formatUptime(n.health.uptime)}
                      </div>
                      {activity && (
                        <div className="node-activity-row" title={activity.title}>
                          <span className={`node-activity-badge node-activity-${activity.tone}`}>
                            {activity.label}
                          </span>
                          {activity.detail && (
                            <span className="node-activity-detail">{activity.detail}</span>
                          )}
                        </div>
                      )}
                      {badge && vs && (
                        <div className="node-version-row">
                          <span className={`node-version-badge node-version-${badge.tone}`} title={vs.reason}>
                            {badge.label}
                          </span>
                          {vs.canUpgrade && (
                            <button
                              type="button"
                              className="btn-secondary-sm node-upgrade-btn"
                              disabled={isUpgrading}
                              onClick={() => void handleUpgrade([n.name])}
                            >
                              <ArrowUpCircle size={12} />
                              {nodeUpgrading ? "Upgrading…" : "Upgrade"}
                            </button>
                          )}
                        </div>
                      )}
                      {vs && vs.state !== "up_to_date" && (
                        <div className="node-version-detail">
                          {vs.missingCapabilities.length > 0
                            ? `Missing ${vs.missingCapabilities.length} cap(s): ${vs.missingCapabilities.slice(0, 4).join(", ")}${vs.missingCapabilities.length > 4 ? ", …" : ""}`
                            : vs.reason}
                          {vs.state === "outdated" && !vs.canUpgrade && upgradeBlockedLabel(vs.upgradeBlockedReason)
                            ? ` · ${upgradeBlockedLabel(vs.upgradeBlockedReason)}`
                            : ""}
                        </div>
                      )}
                    </>
                  ) : (
                    <div className="node-meta node-meta-err">{n.error || "offline"}</div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div className="drawer-section">
        <div className="section-header-row">
          <span className="section-label">Node Onboarding</span>
          <button type="button" className="btn-primary-sm" onClick={() => void handleInvite()}>
            <Plus size={13} /> New Invite
          </button>
        </div>
        {onboard && (
          <div className="onboard-meta">
            Server: <strong>{onboard.running ? `listening :${onboard.port}` : "stopped"}</strong> · LAN{" "}
            <code>{onboard.lanIP}</code>
          </div>
        )}

        {latestInvite && (
          <div className="invite-box">
            <div className="invite-cmd-row">
              <span className="invite-label">macOS / Linux</span>
              <button
                type="button"
                className="icon-btn"
                onClick={() => copy(latestInvite.curlCommand, "sh")}
                title="Copy command"
              >
                {copiedKey === "sh" ? <Check size={13} /> : <Copy size={13} />}
              </button>
            </div>
            <pre className="invite-code">{latestInvite.curlCommand}</pre>
            <div className="invite-cmd-row">
              <span className="invite-label">Windows PowerShell</span>
              <button
                type="button"
                className="icon-btn"
                onClick={() => copy(latestInvite.psCommand, "ps")}
                title="Copy command"
              >
                {copiedKey === "ps" ? <Check size={13} /> : <Copy size={13} />}
              </button>
            </div>
            <pre className="invite-code">{latestInvite.psCommand}</pre>
          </div>
        )}

        {onboard && onboard.invites.length > 0 && (
          <div className="invite-list">
            <div className="section-header-row">
              <span className="invite-label">Active Invites ({onboard.invites.length})</span>
              <button type="button" className="btn-link-danger" onClick={() => void handleRevoke()}>
                Revoke all
              </button>
            </div>
            {onboard.invites.map((code) => (
              <div key={code} className="invite-item">
                <code>{code}</code>
                <button type="button" className="icon-btn" onClick={() => void handleRevoke(code)} title="Revoke">
                  <Trash2 size={13} />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </aside>
  );
}
