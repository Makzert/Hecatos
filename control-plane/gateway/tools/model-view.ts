import { StringEnum } from "@earendil-works/pi-ai";
import { Type, type TObject, type TSchema } from "typebox";
import type { HecatosToolDefinition, HecatosToolModelScope } from "../../runtime/tool-contract.ts";
import { MODEL_RESULT_BYTES } from "../result-envelope.ts";

const SHORT_PARAM_DESCRIPTIONS: Readonly<Record<string, string>> = {
  node: "Target node",
  sourceNode: "Source node",
  targetNode: "Target node",
  path: "Absolute path on node",
  sourcePath: "Absolute path on source node",
  targetPath: "Absolute path on target node",
  src: "Source path (move/copy)",
  dst: "Destination path (move/copy)",
  localPath: "Local file path",
  remotePath: "Absolute path on node",
  cwd: "Working directory (abs, or rel to sessionId)",
  queueWaitMs: "Queue wait ms (0..25000)",
  sourceEncoding: "Charset (auto/utf8/utf16le/utf16be/gbk/gb18030)",
  shellProfile: "Windows shell (cmd/powershell/pwsh)",
  expectedSha256: "Optimistic SHA-256 lock",
  allowDuplicate: "Allow duplicate launch (default false)",
};

function describeSchema(
  schema: TSchema & Record<string, any>,
  scope: HecatosToolModelScope,
  fieldName = "",
  isRequired = false,
  shortenDescriptions = true,
): TSchema {
  if (scope.subagent?.allowedNodes?.length && ["node", "sourceNode", "targetNode"].includes(fieldName)) {
    const desc = isRequired
      ? `Required ${fieldName} in delegation scope.`
      : `Target ${fieldName} in delegation scope.`;
    return StringEnum([...scope.subagent.allowedNodes], { description: desc });
  }
  let updated = schema;
  if (shortenDescriptions && fieldName && Object.hasOwn(SHORT_PARAM_DESCRIPTIONS, fieldName) && typeof schema.description === "string") {
    updated = { ...updated, description: SHORT_PARAM_DESCRIPTIONS[fieldName] };
  }
  if (updated.properties) {
    const reqSet = new Set<string>(Array.isArray(updated.required) ? updated.required : []);
    updated = {
      ...updated,
      properties: Object.fromEntries(
        Object.entries(updated.properties as Record<string, TSchema & Record<string, any>>).map(([key, prop]) => [
          key,
          describeSchema(prop, scope, key, reqSet.has(key), shortenDescriptions),
        ]),
      ),
    };
  }
  if (Array.isArray(updated.anyOf)) {
    updated = {
      ...updated,
      anyOf: updated.anyOf.map((part: TSchema & Record<string, any>) => describeSchema(part, scope, fieldName, isRequired, shortenDescriptions)),
    };
  }
  return updated;
}

function buildFlattenedNodeReadParameters(): TObject {
  return Type.Object(
    {
      node: Type.Optional(Type.String({ description: "Target node (with path)" })),
      path: Type.Optional(Type.String({ description: "Absolute file path (with node)" })),
      resultRef: Type.Optional(
        Type.Object(
          {
            node: Type.String({ description: "Node owning the result" }),
            id: Type.String({ minLength: 1, description: "Result id" }),
          },
          { additionalProperties: false, description: "Persisted result ref (mutually exclusive with node+path)" },
        ),
      ),
      section: Type.Optional(
        StringEnum(["payload", "stdout", "stderr"] as const, {
          description: "Section for resultRef (default payload)",
        }),
      ),
      startLine: Type.Optional(Type.Integer({ minimum: 1, description: "1-based start line" })),
      endLine: Type.Optional(Type.Integer({ minimum: 1, description: "1-based end line (inclusive)" })),
      tailLines: Type.Optional(Type.Integer({ minimum: 1, maximum: 2000, description: "Last N lines (1..2000)" })),
      grep: Type.Optional(Type.String({ minLength: 1, maxLength: 4096, description: "Filter lines by text/regex" })),
      isRegex: Type.Optional(Type.Boolean({ description: "Treat grep as regex" })),
      caseSensitive: Type.Optional(Type.Boolean({ description: "Case-sensitive grep (default true)" })),
      contextLines: Type.Optional(Type.Integer({ minimum: 0, maximum: 10, description: "Context lines around grep match" })),
      offset: Type.Optional(Type.Integer({ minimum: 0, description: "Byte offset (default 0)" })),
      limit: Type.Optional(Type.Integer({ minimum: 1, description: "Max bytes to return" })),
      hash: Type.Optional(Type.Boolean({ description: "Also return file SHA-256" })),
      text: Type.Optional(Type.Boolean({ description: "Force UTF-8 text decoding" })),
      sourceEncoding: Type.Optional(Type.String({ description: SHORT_PARAM_DESCRIPTIONS.sourceEncoding })),
    },
    { additionalProperties: false },
  );
}

/**
 * Build the model-facing tool view (description + JSON Schema).
 *
 * Invariant: tool schemas stay 100% constant across normal and recovering turns
 * (zero top-level anyOf, zero prompt-cache invalidation on failover recovery).
 * Recovery actions are exposed via the dedicated permanent `node_recover` tool.
 */
export function gatewayToolModelView(
  tool: HecatosToolDefinition,
  { activeTools, subagent, recovering }: HecatosToolModelScope,
): Pick<HecatosToolDefinition, "description" | "parameters"> {
  let description = tool.description;
  let parameters = tool.parameters;
  const props = (parameters as TObject).properties ?? {};

  if (tool.name === "node_status") {
    if (subagent) {
      const nodes = subagent.allowedNodes;
      const node = nodes?.length
        ? Type.Optional(
            StringEnum([...nodes], {
              description: "Target node in delegation scope (required unless operationRef is given)",
            }),
          )
        : Type.Optional(
            Type.String({
              description: "Optional node name (omit for all; mutually exclusive with operationRef)",
            }),
          );
      description = nodes?.length
        ? "Check health/capabilities of a node in scope, or inspect a pending recovery operationRef."
        : "Check health/capabilities of configured nodes, or inspect a pending recovery operationRef.";
      parameters = Type.Object(
        {
          node,
          operationRef: Type.Optional(Type.String({ description: "Inspect a pending recovery operation by ref" })),
        },
        { additionalProperties: false },
      );
      return { description, parameters };
    }
    description = "Check node health/capabilities (omit node for all), or inspect a pending recovery operationRef.";
    parameters = Type.Object(
      {
        node: Type.Optional(Type.String({ description: "Optional node name (omit for all)" })),
        operationRef: Type.Optional(Type.String({ description: "Inspect a pending recovery operation by ref" })),
        tracking: Type.Optional(Type.Boolean({ description: "Include active bg watcher diagnostics" })),
      },
      { additionalProperties: false },
    );
    return { description, parameters };
  }

  if (tool.name === "node_recover") {
    return {
      description: "Resolve a pending recovery operation during takeover.",
      parameters,
    };
  }

  if (tool.name === "node_read") {
    description = "Read or search a remote file (node+path) or a persisted result (resultRef+section). Page with nextOffset/nextLine.";
    parameters = describeSchema(buildFlattenedNodeReadParameters(), { activeTools, subagent, recovering }, "", false, false);
    return { description, parameters };
  }

  if (tool.name === "node_bg") {
    if (subagent) {
      description = "Inspect background jobs on a remote node. Read incrementally with cursor.";
      parameters = Type.Object(
        {
          action: StringEnum(["status", "list", "read"] as const, { description: "status, list, or read" }),
          node: props.node!,
          bgId: Type.Optional(Type.String({ description: "Job id (for status/read)" })),
          cursor: Type.Optional(Type.Object({ stdout: Type.Integer({ minimum: 0 }), stderr: Type.Integer({ minimum: 0 }) })),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: MODEL_RESULT_BYTES, description: `Max bytes (default ${MODEL_RESULT_BYTES})` })),
        },
        { additionalProperties: false },
      );
    } else {
      description = activeTools.has("node_exec")
        ? "Inspect, write stdin/EOF to, or stop background jobs (launch new jobs with node_exec)."
        : "Inspect, write stdin/EOF to, or stop background jobs on a remote node.";
      parameters = Type.Object(
        {
          action: StringEnum(["status", "read", "write", "kill", "cancel", "list"] as const, {
            description: "kill terminates & keeps receipt; cancel suppresses receipt",
          }),
          node: props.node!,
          bgId: Type.Optional(Type.String({ description: "Job id (for status/read/write/kill/cancel)" })),
          input: Type.Optional(Type.String({ description: "Stdin text for write (<=16 KiB)" })),
          eof: Type.Optional(Type.Boolean({ description: "Close stdin after write" })),
          cursor: Type.Optional(Type.Object({ stdout: Type.Integer({ minimum: 0 }), stderr: Type.Integer({ minimum: 0 }) })),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: MODEL_RESULT_BYTES, description: `Max bytes (default ${MODEL_RESULT_BYTES})` })),
        },
        { additionalProperties: false },
      );
    }
    parameters = describeSchema(parameters, { activeTools, subagent, recovering });
    return { description, parameters };
  }

  if (tool.name === "node_exec") {
    if (subagent) {
      description = "Run a bounded command synchronously on an authorized node. Prefer argv mode on Windows.";
      parameters = Type.Object({
        node: props.node!,
        command: Type.Optional(Type.String({ description: "Shell command (exclusive with program)" })),
        program: Type.Optional(Type.String({ description: "Executable for argv mode (exclusive with command)" })),
        args: Type.Optional(Type.Array(Type.String(), { description: "Arguments for program" })),
        stdin: Type.Optional(Type.String({ description: "Stdin text (<=256 KiB; sends EOF)" })),
        cwd: Type.Optional(Type.String({ description: SHORT_PARAM_DESCRIPTIONS.cwd })),
        env: Type.Optional(Type.Record(Type.String(), Type.String(), { description: "Env overrides" })),
        sourceEncoding: Type.Optional(Type.String({ description: SHORT_PARAM_DESCRIPTIONS.sourceEncoding })),
        shellProfile: Type.Optional(StringEnum(["cmd", "powershell", "pwsh"] as const, { description: SHORT_PARAM_DESCRIPTIONS.shellProfile })),
        timeout: Type.Optional(Type.Number({ minimum: 1, description: "Lifetime ms (bounded by delegation)" })),
        waitTimeout: Type.Optional(Type.Number({ minimum: 1, description: "Sync wait ms (bounded by delegation)" })),
        exclusive: Type.Optional(Type.Boolean({ description: "Node-wide exclusive lock" })),
        queueWaitMs: Type.Optional(Type.Number({ minimum: 0, maximum: 25_000, description: SHORT_PARAM_DESCRIPTIONS.queueWaitMs })),
        allowDuplicate: Type.Optional(Type.Boolean({ description: SHORT_PARAM_DESCRIPTIONS.allowDuplicate })),
      });
    } else {
      description = "Run a command/program on a node; auto-backgrounds (bgId) after waitTimeout. Prefer argv on Windows; do not repeat accepted launches.";
      parameters = Type.Object({
        node: props.node!,
        command: Type.Optional(Type.String({ description: "Shell command (exclusive with program)" })),
        program: Type.Optional(Type.String({ description: "Executable for argv mode (exclusive with command)" })),
        args: Type.Optional(Type.Array(Type.String(), { description: "Arguments for program" })),
        stdin: Type.Optional(
          Type.String({
            description: activeTools.has("node_bg") ? "Stdin text (<=256 KiB; EOF unless keepStdin)" : "Stdin text (<=256 KiB; sends EOF)",
          }),
        ),
        ...(activeTools.has("node_bg")
          ? { keepStdin: Type.Optional(Type.Boolean({ description: "Keep stdin open for node_bg write" })) }
          : {}),
        cwd: Type.Optional(Type.String({ description: SHORT_PARAM_DESCRIPTIONS.cwd })),
        env: Type.Optional(Type.Record(Type.String(), Type.String(), { description: "Env overrides" })),
        sessionId: Type.Optional(
          Type.String({
            minLength: 1,
            description: activeTools.has("node_session") ? "Persistent cwd/env sessionId from node_session" : "Existing node sessionId",
          }),
        ),
        sourceEncoding: Type.Optional(Type.String({ description: SHORT_PARAM_DESCRIPTIONS.sourceEncoding })),
        shellProfile: Type.Optional(StringEnum(["cmd", "powershell", "pwsh"] as const, { description: SHORT_PARAM_DESCRIPTIONS.shellProfile })),
        timeout: Type.Optional(Type.Number({ description: "Lifetime ms (default 120000, max 600000, 0=unlimited)" })),
        detached: Type.Optional(Type.Boolean({ description: "Long-lived bg process (timeout=0, waitTimeout=0)" })),
        waitTimeout: Type.Optional(Type.Number({ description: "Sync wait ms (default 30000, max 120000, 0=immediate bg)" })),
        exclusive: Type.Optional(Type.Boolean({ description: "Node-wide exclusive lock" })),
        queueWaitMs: Type.Optional(Type.Number({ minimum: 0, maximum: 25_000, description: SHORT_PARAM_DESCRIPTIONS.queueWaitMs })),
        allowDuplicate: Type.Optional(Type.Boolean({ description: SHORT_PARAM_DESCRIPTIONS.allowDuplicate })),
      });
    }
    parameters = describeSchema(parameters, { activeTools, subagent, recovering });
    return { description, parameters };
  }

  if (tool.name === "node_session") {
    if (subagent) {
      description = "Inspect a node session's state or list existing sessions.";
      parameters = Type.Object({
        action: StringEnum(["state", "list"] as const),
        node: Type.String({ description: SHORT_PARAM_DESCRIPTIONS.node }),
        sessionId: Type.Optional(Type.String({ description: "Session id (for state)" })),
      });
    } else {
      description = "Manage persistent cwd/env sessions on a node.";
      parameters = Type.Object({
        action: StringEnum(["start", "state", "close", "list"] as const),
        node: Type.String({ description: SHORT_PARAM_DESCRIPTIONS.node }),
        sessionId: Type.Optional(Type.String({ description: "Session id (for state/close)" })),
        cwd: Type.Optional(Type.String({ description: "Initial abs cwd (for start)" })),
        env: Type.Optional(Type.Record(Type.String(), Type.String(), { description: "Initial env (for start)" })),
        queueWaitMs: Type.Optional(Type.Number({ minimum: 0, maximum: 25_000, description: SHORT_PARAM_DESCRIPTIONS.queueWaitMs })),
      });
    }
    parameters = describeSchema(parameters, { activeTools, subagent, recovering }, "", false, false);
    return { description, parameters };
  }

  if (tool.name === "node_fs") {
    if (subagent?.mode === "readonly") {
      description = "Check if a remote path exists and inspect type, size, and mode.";
      parameters = Type.Object({
        node: props.node!,
        action: Type.Literal("stat"),
        path: Type.String({ description: SHORT_PARAM_DESCRIPTIONS.path }),
      });
    } else {
      description = "Remote filesystem ops: stat, rm, mv, cp.";
    }
    parameters = describeSchema(parameters, { activeTools, subagent, recovering });
    return { description, parameters };
  }

  if (tool.name === "node_write") {
    description = "Atomically write a file on a node (creates parent dirs).";
  } else if (tool.name === "node_edit") {
    description = "Apply exact non-overlapping text edits to a file on a node.";
  } else if (tool.name === "node_list") {
    description = "List entries in a directory on a node.";
  } else if (tool.name === "node_upload") {
    description = "Upload a local file from the controller to a remote node.";
  } else if (tool.name === "node_download") {
    description = "Download a file from a remote node to the controller.";
  } else if (tool.name === "node_transfer") {
    description = "Transfer a file or directory directly between two remote nodes.";
  } else if (tool.name === "node_update") {
    description = "Upgrade node-agent from the controller's trusted build directory.";
    parameters = Type.Object({
      node: Type.String({ description: SHORT_PARAM_DESCRIPTIONS.node }),
      binaryPath: Type.Optional(Type.String({ description: "Trusted local binary path (omit to auto-select)" })),
      queueWaitMs: Type.Optional(Type.Number({ minimum: 0, maximum: 25_000, description: "Queue wait ms (default 25000)" })),
      signature: Type.Optional(Type.String({ description: "Ed25519 signature if node enforces --update-pubkey" })),
      targetVersion: Type.Optional(Type.String({ description: "Target semver (defaults to .sig sidecar)" })),
      targetBuildSeq: Type.Optional(Type.Integer({ minimum: 1, description: "Monotonic build sequence" })),
    });
    parameters = describeSchema(parameters, { activeTools, subagent, recovering }, "", false, false);
    return { description, parameters };
  } else if (tool.name === "node_image") {
    description = activeTools.has("node_image_model")
      ? "Render a remote image to the user (not visible to model; use node_image_model to inspect)."
      : "Render a remote image to the user.";
  } else if (tool.name === "node_video") {
    description = activeTools.has("node_video_model")
      ? "Render a remote video to the user (not visible to model; use node_video_model to inspect)."
      : "Render a remote video to the user.";
  } else if (tool.name === "node_image_model") {
    description = activeTools.has("node_image")
      ? "Load a remote image into model context (use node_image to show user)."
      : "Load a remote image into model context.";
  } else if (tool.name === "node_video_model") {
    description = activeTools.has("node_video")
      ? "Load a remote video into model context (use node_video to show user)."
      : "Load a remote video into model context.";
  } else if (tool.name === "session_wait") {
    description = "Pause session until a background event, user steer, or timeoutMs (call alone).";
    parameters = Type.Object({
      timeoutMs: Type.Integer({ minimum: 1, maximum: 86_400_000, description: "Max wait ms (1..86400000)" }),
    });
  }

  parameters = describeSchema(parameters, { activeTools, subagent, recovering });
  return { description, parameters };
}
