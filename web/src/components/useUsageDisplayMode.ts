import { useEffect, useState } from "react";
import {
  loadUsageDisplayMode,
  saveUsageDisplayMode,
  type UsageDisplayMode,
} from "../session-usage.ts";

function getBrowserStorage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function useUsageDisplayMode(): [UsageDisplayMode, (mode: UsageDisplayMode) => void] {
  const [mode, setMode] = useState<UsageDisplayMode>(() => loadUsageDisplayMode(getBrowserStorage()));

  useEffect(() => {
    saveUsageDisplayMode(getBrowserStorage(), mode);
  }, [mode]);

  return [mode, setMode];
}
