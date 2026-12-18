import { useCallback, useEffect, useRef, useState } from "react";
import type { WebBrainClient } from "../brain-api.ts";
import { DRAFT_SESSION_ID } from "../draft-session.ts";

export interface UseSessionCompactionOptions {
  client: WebBrainClient;
  sessionId: string;
  isRunning: boolean;
  recovering: boolean;
  onError: (err: unknown | null) => void;
  setSlashNotice: (notice: string | null) => void;
}

export interface UseSessionCompactionResult {
  compacting: boolean;
  runCompact: (instructions?: string) => Promise<boolean>;
}

/**
 * Cohesive manual `/compact [focus]` controller for HecatosThread.
 * Guards against draft/running/recovering/concurrent invocations and suppresses stale
 * callbacks after session switches or component unmount.
 */
export function useSessionCompaction({
  client,
  sessionId,
  isRunning,
  recovering,
  onError,
  setSlashNotice,
}: UseSessionCompactionOptions): UseSessionCompactionResult {
  const [compacting, setCompacting] = useState(false);
  const mountedRef = useRef(true);
  const sessionIdRef = useRef(sessionId);
  const compactingRef = useRef(false);
  const seqRef = useRef(0);

  useEffect(() => {
    sessionIdRef.current = sessionId;
    compactingRef.current = false;
    seqRef.current += 1;
    setCompacting(false);
  }, [sessionId, client]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const runCompact = useCallback(async (instructions?: string): Promise<boolean> => {
    if (sessionId === DRAFT_SESSION_ID) {
      setSlashNotice("Start a conversation before compacting context.");
      return false;
    }
    if (isRunning) {
      setSlashNotice("Wait for the active turn to finish before compacting.");
      return false;
    }
    if (recovering) {
      setSlashNotice("Finish or dismiss session recovery before compacting.");
      return false;
    }
    if (compactingRef.current) {
      setSlashNotice("Context compaction is already in progress.");
      return false;
    }

    const targetSessionId = sessionId;
    const seq = ++seqRef.current;
    compactingRef.current = true;
    setCompacting(true);
    onError(null);
    setSlashNotice("Compacting conversation context…");

    const isCurrent = () =>
      mountedRef.current && sessionIdRef.current === targetSessionId && seqRef.current === seq;

    try {
      const res = await client.compactSession(targetSessionId, instructions);
      if (!isCurrent()) return true;
      if (res.compacted) {
        const count = res.prunedMessages ?? 0;
        setSlashNotice(`Compacted ${count} earlier message${count === 1 ? "" : "s"}.`);
      } else {
        setSlashNotice(
          res.reason === "not_enough_messages"
            ? "Not enough messages to compact yet."
            : "Nothing eligible to compact yet.",
        );
      }
      return true;
    } catch (err) {
      if (isCurrent()) {
        setSlashNotice(null);
        onError(err ?? new Error("Compaction failed"));
      }
      return true;
    } finally {
      if (isCurrent()) {
        compactingRef.current = false;
        setCompacting(false);
      }
    }
  }, [client, sessionId, isRunning, recovering, onError, setSlashNotice]);

  return { compacting, runCompact };
}
