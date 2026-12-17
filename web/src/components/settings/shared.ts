import { shouldRestoreSettingsOpener } from "../../settings-menu.ts";

export type { ManagedProviderModelEntry, ModelEditDraft, ModelEditInitial } from "./model-helpers.ts";

export type AllSettingsSection = "general" | "connection" | "providers";
export type CreateTab = "preset" | "custom";
export type ConfirmAction = null | "delete_key" | "remove_provider";
export type BusyAction =
  | null
  | "save_key"
  | "delete_key"
  | "add_preset"
  | "create_custom"
  | "delete_custom"
  | "fetch_models"
  | "refresh_models"
  | "manage_fetch"
  | "manage_save"
  | "add_model"
  | "edit_model"
  | "remove_model"
  | "toggle_model_cap"
  | "set_default_model";

export type PendingDiscardTarget =
  | null
  | { kind: "close" }
  | { kind: "exit-create" }
  | { kind: "select-provider"; providerId: string }
  | { kind: "close-model-panel" };

export interface SettingsRequestGate {
  getSignal: () => AbortSignal;
  currentGeneration: () => number;
  setBusyAction: (action: BusyAction) => void;
  clearBusyAction: (generation: number) => void;
  isRequestActive: (generation: number, expectedProviderId?: string) => boolean;
  isCurrentGeneration: (generation: number) => boolean;
  clearDefaultModelError: () => void;
}

export interface GeneralSettingsHandle {
  isPickerOpen: () => boolean;
  closePickerForEscape: () => void;
}

export interface ProviderModelsHandle {
  hasOpenPanel: () => boolean;
  closeInlinePanel: () => void;
}

export const CONTEXT_WINDOW_PRESETS: readonly { label: string; value: number }[] = [
  { label: "32K", value: 32_768 },
  { label: "64K", value: 65_536 },
  { label: "128K", value: 128_000 },
  { label: "200K", value: 200_000 },
  { label: "256K", value: 256_000 },
  { label: "1M", value: 1_000_000 },
];

export const MAX_TOKENS_PRESETS: readonly { label: string; value: number }[] = [
  { label: "4K", value: 4096 },
  { label: "8K", value: 8192 },
  { label: "16K", value: 16_384 },
  { label: "32K", value: 32_768 },
  { label: "64K", value: 65_536 },
];

export const DEFAULT_SUPPORTED_APIS = ["openai-completions"];

export function canFocusOpener(opener: HTMLButtonElement | null): boolean {
  const openerRect = opener?.getBoundingClientRect();
  const mobileViewport = window.matchMedia("(max-width: 820px)").matches;
  const sidebar = opener?.closest(".sidebar");
  return shouldRestoreSettingsOpener({
    connected: Boolean(opener?.isConnected && opener.getClientRects().length > 0),
    insideMobileSidebar: Boolean(sidebar && mobileViewport),
    mobileSidebarOpen: Boolean(sidebar?.classList.contains("sidebar-open")),
    intersectsViewport: Boolean(
      openerRect && openerRect.right > 0 && openerRect.bottom > 0
      && openerRect.left < window.innerWidth && openerRect.top < window.innerHeight,
    ),
  });
}
