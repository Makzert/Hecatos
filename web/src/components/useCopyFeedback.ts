import { useCallback, useEffect, useRef, useState } from "react";

export function useCopyFeedback(resetMs = 1500) {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const timerRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current !== undefined) {
        window.clearTimeout(timerRef.current);
        timerRef.current = undefined;
      }
    };
  }, []);

  const copy = useCallback(
    (text: string, key = "default") => {
      try {
        if (typeof navigator !== "undefined") {
          void navigator.clipboard?.writeText(text)?.catch(() => {});
        }
      } catch {
        // Ignore clipboard errors in unsupported or restricted contexts.
      }
      if (!mountedRef.current) return;
      setCopiedKey(key);
      if (timerRef.current !== undefined) {
        window.clearTimeout(timerRef.current);
      }
      timerRef.current = window.setTimeout(() => {
        timerRef.current = undefined;
        if (mountedRef.current) setCopiedKey(null);
      }, resetMs);
    },
    [resetMs],
  );

  return {
    copiedKey,
    copied: copiedKey !== null,
    copy,
  };
}
