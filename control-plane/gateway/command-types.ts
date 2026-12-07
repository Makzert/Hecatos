export interface NodeCommandMeta {
  commandId: string;
  commandSessionId: string;
  executionStreamId: string;
  commandSeq: number;
}

export function commandDetails(meta: NodeCommandMeta, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ...extra,
    commandId: meta.commandId,
    commandSessionId: meta.commandSessionId,
    executionStreamId: meta.executionStreamId,
    commandSeq: meta.commandSeq,
  };
}

export function commandMetadata(meta?: NodeCommandMeta): Record<string, string | number> {
  return meta ? {
    commandId: meta.commandId,
    commandSessionId: meta.commandSessionId,
    streamId: meta.executionStreamId,
    commandSeq: meta.commandSeq,
  } : {};
}
