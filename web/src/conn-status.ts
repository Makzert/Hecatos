import { WebBrainAuthError, WebBrainConnectError, type BrainHealth, type ConnStatus } from "./brain-api.ts";

export type BannerKind = "auth" | "connection" | "client";

export interface ConnectionState {
  status: ConnStatus;
  health: BrainHealth | null;
  authError: WebBrainAuthError | null;
  bannerError: string | null;
  bannerKind?: BannerKind;
  bannerNeedsSettings?: boolean;
}

export type ConnectionAction =
  | { type: "reset" }
  | { type: "subscribe_status"; status: ConnStatus; health?: BrainHealth }
  | { type: "auth_failure"; error: WebBrainAuthError }
  | { type: "client_error"; error: unknown }
  | { type: "locate_success"; health: BrainHealth }
  | { type: "clear_banner" };

export const initialConnectionState: ConnectionState = {
  status: "reconnecting",
  health: null,
  authError: null,
  bannerError: null,
};

const DEFAULT_UNAUTHORIZED_BANNER =
  "Authentication failed. Check or update your Bearer Token in Settings.";

function formatAuthErrorBanner(err: WebBrainAuthError): string {
  if (err.status === 403) {
    if (err.code === "forbidden_origin") {
      return "Request blocked by server CORS policy (HTTP 403: forbidden_origin). Serve the Web UI from an allowed origin or update Brain Host CORS settings.";
    }
    if (err.code === "forbidden_host") {
      return "Request blocked by server Host policy (HTTP 403: forbidden_host). Access the Brain Host via its allowed Host header.";
    }
    return `Access forbidden (HTTP 403): ${err.message}`;
  }
  return `Authentication failed (HTTP ${err.status}). Check or update your Bearer Token in Settings.`;
}

function formatClientError(err: unknown): string {
  if (err instanceof Error) {
    return err.message || err.name || "Unknown error";
  }
  const text = String(err);
  return text || "Unknown error";
}

function withoutBanner(status: ConnStatus, health: BrainHealth | null, authError: WebBrainAuthError | null): ConnectionState {
  return { status, health, authError, bannerError: null };
}

export function reduceConnectionState(state: ConnectionState, action: ConnectionAction): ConnectionState {
  switch (action.type) {
    case "reset":
      return initialConnectionState;

    case "locate_success":
      return withoutBanner("connected", action.health, null);

    case "auth_failure":
      return {
        status: "unauthorized",
        health: null,
        authError: action.error,
        bannerError: formatAuthErrorBanner(action.error),
        bannerKind: "auth",
        bannerNeedsSettings: true,
      };

    case "client_error": {
      if (action.error instanceof WebBrainAuthError) {
        return reduceConnectionState(state, { type: "auth_failure", error: action.error });
      }
      if (state.status === "unauthorized") {
        return state;
      }
      if (action.error instanceof WebBrainConnectError) {
        return {
          status: state.status,
          health: state.health,
          authError: state.authError,
          bannerError: formatClientError(action.error),
          bannerKind: "connection",
          ...(action.error.needsSettings ? { bannerNeedsSettings: true } : {}),
        };
      }
      return {
        status: state.status,
        health: state.health,
        authError: state.authError,
        bannerError: formatClientError(action.error),
        bannerKind: "client",
      };
    }

    case "clear_banner": {
      if (state.status === "unauthorized") {
        const authBanner = state.authError ? formatAuthErrorBanner(state.authError) : DEFAULT_UNAUTHORIZED_BANNER;
        if (state.bannerError === authBanner && state.bannerKind === "auth" && state.bannerNeedsSettings === true) {
          return state;
        }
        return {
          status: "unauthorized",
          health: null,
          authError: state.authError,
          bannerError: authBanner,
          bannerKind: "auth",
          bannerNeedsSettings: true,
        };
      }
      return state.bannerError === null ? state : withoutBanner(state.status, state.health, state.authError);
    }

    case "subscribe_status": {
      if (state.status === "unauthorized") {
        // Reconnect / transient offline callbacks must never clobber an active 401/403 state.
        if (action.status === "reconnecting" || action.status === "offline") {
          return state;
        }
        if (action.status === "unauthorized") {
          return state.health === null ? state : { ...state, health: null };
        }
      }
      if (action.status === "connected") {
        const nextHealth = action.health ?? state.health;
        if (state.status !== "unauthorized" && state.bannerKind === "client" && state.bannerError) {
          return {
            status: "connected",
            health: nextHealth,
            authError: null,
            bannerError: state.bannerError,
            bannerKind: "client",
            ...(state.bannerNeedsSettings ? { bannerNeedsSettings: true } : {}),
          };
        }
        return withoutBanner("connected", nextHealth, null);
      }
      if (action.status === "unauthorized") {
        return {
          status: "unauthorized",
          health: null,
          authError: state.authError,
          bannerError: state.authError ? formatAuthErrorBanner(state.authError) : DEFAULT_UNAUTHORIZED_BANNER,
          bannerKind: "auth",
          bannerNeedsSettings: true,
        };
      }
      return {
        ...state,
        status: action.status,
        health: action.health ?? state.health,
        authError: null,
      };
    }
  }
}

export function getClusterPillLabel(state: ConnectionState, sessionIndex?: number): string {
  if (state.status === "unauthorized") {
    return state.authError?.status === 403 ? "forbidden" : "unauthorized";
  }
  if (state.health?.replicaId) {
    const cluster = state.health.clusterId || "raft";
    const index = sessionIndex ?? state.health.leadership?.appliedIndex ?? 0;
    return `${cluster} / ${state.health.replicaId} · #${index}`;
  }
  return state.status;
}

export function shouldShowOpenSettingsButton(state: ConnectionState): boolean {
  return state.status === "unauthorized" || state.bannerNeedsSettings === true;
}
