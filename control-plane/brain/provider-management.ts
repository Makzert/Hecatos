import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { LeaderActivationUnavailableError } from "./host-mcp-sync.ts";
import { StageCommitUnavailableError } from "./stage-store.ts";

export interface BuiltinProviderManagementInfo {
  providerId: string;
  apiKeySupported: boolean;
  oauthSupported: boolean;
}

const BUILTIN_PROVIDER_INFO: readonly BuiltinProviderManagementInfo[] = builtinProviders().map((provider) => ({
  providerId: provider.id,
  apiKeySupported: Boolean(provider.auth.apiKey?.login),
  oauthSupported: Boolean(provider.auth.oauth),
}));

export function listBuiltinProviderManagementInfo(): readonly BuiltinProviderManagementInfo[] {
  return BUILTIN_PROVIDER_INFO;
}

export function getBuiltinProviderManagementInfo(providerId: string): BuiltinProviderManagementInfo | undefined {
  return BUILTIN_PROVIDER_INFO.find((provider) => provider.providerId === providerId);
}

export interface ProviderRouteHost {
  providerStatus?(): Promise<unknown>;
  setProviderApiKey?(providerId: string, apiKey: string): Promise<void>;
  deleteProviderCredential?(providerId: string): Promise<"deleted" | "missing" | "wrong_type">;
}

export interface ProviderRouteResult {
  status: number;
  body: unknown;
}

export async function dispatchProviderRoute(
  method: string,
  pathname: string,
  host: ProviderRouteHost,
  body: Record<string, unknown> = {},
): Promise<ProviderRouteResult | undefined> {
  if (method === "GET" && pathname === "/providers") {
    if (!host.providerStatus) return { status: 501, body: { error: "providers_unsupported" } };
    try {
      return { status: 200, body: await host.providerStatus() };
    } catch (error) {
      if (
        error instanceof LeaderActivationUnavailableError ||
        (error instanceof StageCommitUnavailableError && error.stageId === "leadership")
      ) {
        return { status: 503, body: { error: "leader_not_ready" } };
      }
      return { status: 503, body: { error: "providers_unavailable" } };
    }
  }
  if (method !== "POST" || (pathname !== "/providers/set" && pathname !== "/providers/delete")) return undefined;

  const providerId = typeof body.providerId === "string" ? body.providerId : "";
  if (!providerId || providerId.length > 128 || /[^a-z0-9-]/.test(providerId)) {
    return { status: 400, body: { error: "invalid_provider_id" } };
  }
  const providerInfo = getBuiltinProviderManagementInfo(providerId);
  if (!providerInfo || !providerInfo.apiKeySupported) {
    return { status: 400, body: { error: "provider_not_supported" } };
  }
  if (pathname === "/providers/set") {
    if (!host.setProviderApiKey) return { status: 501, body: { error: "providers_unsupported" } };
    const rawApiKey = typeof body.apiKey === "string" ? body.apiKey : "";
    const apiKey = rawApiKey.trim();
    if (!apiKey || rawApiKey.length > 16_384 || /[\u0000-\u001f\u007f]/.test(apiKey)) {
      body.apiKey = "";
      return { status: 400, body: { error: "invalid_api_key" } };
    }
    try {
      body.apiKey = "";
      await host.setProviderApiKey(providerId, apiKey);
      return { status: 200, body: { provider: await providerAcknowledgment(host, providerId, "api_key", true) } };
    } catch (error) {
      return providerWriteError(error);
    } finally {
      body.apiKey = "";
    }
  }
  if (!host.deleteProviderCredential) return { status: 501, body: { error: "providers_unsupported" } };
  if (body.confirmed !== true) return { status: 400, body: { error: "confirmation_required" } };
  try {
    const deleteResult = await host.deleteProviderCredential(providerId);
    if (deleteResult === "wrong_type") {
      return { status: 409, body: { error: "provider_credentials_oauth_delete_unsupported" } };
    }
    if (deleteResult === "missing") {
      return { status: 404, body: { error: "provider_credential_not_found" } };
    }
    return { status: 200, body: { provider: await providerAcknowledgment(host, providerId, null, false) } };
  } catch (error) {
    return providerWriteError(error);
  }
}

async function providerAcknowledgment(
  host: ProviderRouteHost,
  providerId: string,
  credentialType: "api_key" | "oauth" | null,
  configured: boolean,
): Promise<Record<string, unknown>> {
  try {
    const result = await host.providerStatus?.() as { providers?: Array<Record<string, unknown>> } | undefined;
    const provider = result?.providers?.find((item) => item.providerId === providerId);
    if (provider) return provider;
  } catch {
    // The mutation has committed. The client can refresh status separately.
  }
  return { providerId, credentialType, configured, writable: true, modelCount: 0 };
}

function providerWriteError(error: unknown): ProviderRouteResult {
  if (error instanceof LeaderActivationUnavailableError) {
    return { status: 503, body: { error: "leader_not_ready" } };
  }
  if (error instanceof StageCommitUnavailableError) {
    return {
      status: 503,
      body: { error: error.stageId === "leadership" ? "leader_not_ready" : "providers_unavailable" },
    };
  }
  const code = error instanceof Error ? error.message : "provider_operation_failed";
  const safeErrors = new Set([
    "provider_not_supported",
    "provider_credentials_cluster_key_required",
    "provider_credentials_cluster_capability_required",
    "provider_credentials_not_managed",
    "provider_credentials_oauth_present",
  ]);
  const conflict = code === "provider_credentials_cluster_key_required" ||
    code === "provider_credentials_cluster_capability_required" ||
    code === "provider_credentials_not_managed" || code === "provider_credentials_oauth_present";
  return {
    status: conflict ? 409 : code === "provider_not_supported" ? 400 : 500,
    body: {
      error: safeErrors.has(code) ? code : "provider_operation_failed",
      ...(code === "provider_credentials_cluster_key_required"
        ? { message: "Provider credentials are read-only. Configure HECATOS_CREDENTIALS_KEY on every Brain node to enable writes." }
        : code === "provider_credentials_cluster_capability_required"
          ? { message: "Provider credentials are read-only until every Brain node supports credentials-registry-v1." }
          : {}),
    },
  };
}

export function isProviderLeaderRoute(method: string | undefined, pathname: string): boolean {
  return (pathname === "/providers" && method === "GET") ||
    ((pathname === "/providers/set" || pathname === "/providers/delete") && method === "POST");
}

export function providerForwardOriginHeader(origin: string | string[] | undefined): Record<string, string> {
  return typeof origin === "string" ? { origin } : {};
}
