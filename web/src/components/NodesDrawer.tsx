import { useCallback, useEffect, useRef, useState } from "react";
import { Check, Copy, Plus, RefreshCw, Server, Trash2, X } from "lucide-react";
import { WebBrainAuthError, type BrainNodeInfo, type OnboardInviteResult, type OnboardStatus, type WebBrainClient } from "../brain-api.ts";
import { useCopyFeedback } from "./useCopyFeedback.ts";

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
  const { copiedKey, copy } = useCopyFeedback(1500);
  const mountedRef = useRef(true);
  const clientGenRef = useRef(0);
  const refreshSeqRef = useRef(0);

  const loading = nodesLoading || onboardLoading;
  const error = onboardError || nodesError;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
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
    setOnboardLoading(false);
    setOnboardError(null);
    setOnboard(null);
    setLatestInvite(null);
  }, [client]);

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
          <button type="button" className="icon-btn" onClick={() => void refresh()} title="Refresh">
            <RefreshCw size={15} className={loading ? "spin" : ""} />
          </button>
          <button type="button" className="icon-btn" onClick={onClose} title="Close">
            <X size={16} />
          </button>
        </div>
      </div>

      {error && <div className="drawer-error">{error}</div>}

      <div className="drawer-section">
        <div className="section-label">Configured Nodes ({nodes.length})</div>
        {nodes.length === 0 ? (
          <div className="muted-empty">No remote nodes registered yet.</div>
        ) : (
          <div className="node-list">
            {nodes.map((n) => (
              <div key={n.name} className="node-card">
                <div className="node-card-top">
                  <span className={`dot ${n.online ? "dot-green" : "dot-red"}`} />
                  <span className="node-name">{n.name}</span>
                  <span className="node-transport">{n.transport || "default"}</span>
                </div>
                <div className="node-url">{n.url}</div>
                {n.online && n.health ? (
                  <div className="node-meta">
                    {n.health.hostname} · {n.health.os}/{n.health.arch} · v{n.health.version} · up{" "}
                    {formatUptime(n.health.uptime)}
                  </div>
                ) : (
                  <div className="node-meta node-meta-err">{n.error || "offline"}</div>
                )}
              </div>
            ))}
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
