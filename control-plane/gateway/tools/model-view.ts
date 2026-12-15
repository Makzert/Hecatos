import { StringEnum } from "@earendil-works/pi-ai";
import { Type, type TObject, type TSchema } from "typebox";
import type { HecatosToolDefinition, HecatosToolModelScope } from "../../runtime/tool-contract.ts";
import { recoveryParameter } from "../recovery.ts";

function toolDescription(text: string, tools: ReadonlySet<string>): string {
  if (!tools.has("node_status")) {
    text = text.replace(/ \((?:call node_status to list configured nodes|to list configured nodes, call node_status)\)/g, "");
  }
  if (!tools.has("node_image_model")) text = text.replace(" For the model to see the image, use node_image_model instead.", "");
  if (!tools.has("node_video_model")) text = text.replace(" For the model to reference the video, use node_video_model instead.", "");
  if (!tools.has("node_image")) text = text.replace(" To show the image to the user instead, use node_image.", "");
  if (!tools.has("node_video")) text = text.replace("; use node_video to show the video to the user", "");
  if (!tools.has("node_session")) text = text.replace("Session id from node_session", "Existing node session id");
  return text;
}

function describeSchema(
  schema: TSchema & Record<string, any>,
  scope: HecatosToolModelScope,
  fieldName = "",
): TSchema {
  if (scope.subagent?.allowedNodes?.length && ["node", "sourceNode", "targetNode"].includes(fieldName)) {
    return StringEnum([...scope.subagent.allowedNodes], { description: `Required ${fieldName} within this delegation's node scope.` });
  }
  let updated = schema;
  if (typeof schema.description === "string") {
    updated = { ...updated, description: toolDescription(schema.description, scope.activeTools) };
  }
  if (schema.properties) {
    updated = { ...updated, properties: Object.fromEntries(
      Object.entries(schema.properties as Record<string, TSchema & Record<string, any>>).map(([key, prop]) => [key, describeSchema(prop, scope, key)]),
    ) };
  }
  if (Array.isArray(schema.anyOf)) {
    updated = { ...updated, anyOf: schema.anyOf.map((part: TSchema & Record<string, any>) => describeSchema(part, scope, fieldName)) };
  }
  return updated;
}

export function gatewayToolModelView(
  tool: HecatosToolDefinition,
  { activeTools, subagent, recovering }: HecatosToolModelScope,
): Pick<HecatosToolDefinition, "description" | "parameters"> {
  let description = toolDescription(tool.description, activeTools);
  let parameters = tool.parameters;
  const props = (parameters as TObject).properties;
  if (tool.name === "node_status" && subagent) {
    const nodes = subagent.allowedNodes;
    const node = nodes?.length
      ? StringEnum([...nodes], { description: "Required target node in this delegation's scope." })
      : props.node!;
    const health = Type.Object({ node }, { additionalProperties: false });
    const operation = Type.Required(Type.Pick(parameters as TObject, ["operationRef"]), { additionalProperties: false });
    description = nodes?.length
      ? "Check health and capabilities of one node in this delegation's scope."
      : "Check health and capabilities of configured nodes.";
    if (recovering) description += " Query a confirmed original operation by supplying only its operationRef.";
    return { description, parameters: recovering ? Type.Union([health, operation]) : health };
  }
  if (tool.name === "node_bg") {
    description = subagent
      ? "Inspect background jobs on a remote node. Read with the returned cursor to continue incrementally."
      : "Inspect, write stdin/EOF to, or request termination of background jobs on a remote node.";
    parameters = subagent
      ? Type.Object({
          ...Type.Pick(parameters as TObject, ["node", "cursor", "limit"]).properties,
          bgId: Type.Optional(Type.String({ description: "Background job id (required for status/read)" })),
          action: StringEnum(["status", "list", "read"]),
        })
      : Type.Object({
          ...props,
          action: { ...props.action!, description: "kill requests termination and keeps any active native watcher receipt. cancel suppresses the receipt for a job tracked by this session. Verify terminal status if the task requires it." },
        });
  }
  if (tool.name === "node_session" && subagent) {
    description = "Inspect the state of a node session or list existing node sessions.";
    parameters = Type.Object({
      ...Type.Pick(parameters as TObject, ["node", "sessionId"]).properties,
      action: StringEnum(["state", "list"]),
    });
  }
  if (tool.name === "node_fs" && subagent?.mode === "readonly") {
    description = "Check whether a remote path exists and inspect its type, size, and mode.";
    parameters = Type.Object({ node: props.node!, action: Type.Literal("stat"), path: Type.String({ description: "Path to inspect" }) });
  }
  if (tool.name === "node_exec") {
    if (subagent) {
      description = "Run a bounded command synchronously on an explicitly authorized node. Prefer argv mode on Windows when possible.";
      parameters = Type.Object({
        ...Type.Omit(parameters as TObject, ["sessionId", "detached", "keepStdin", "waitTimeoutMs", "concurrent"]).properties,
        stdin: Type.Optional(Type.String({ description: "Standard input text sent before EOF (up to 256 KiB)" })),
        cwd: Type.Optional(Type.String({ description: "Absolute working directory" })),
        timeout: Type.Optional(Type.Number({ minimum: 1, description: "Command lifetime in ms, bounded by the delegation deadline" })),
        waitTimeout: Type.Optional(Type.Number({ minimum: 1, description: "Synchronous wait in ms, bounded by the delegation deadline" })),
      });
    } else {
      description += " Do not repeat an accepted launch. Prefer argv mode on Windows when possible.";
      const hidden = [
        ...(!activeTools.has("node_bg") ? ["keepStdin"] : []),
        "waitTimeoutMs", "concurrent",
      ];
      parameters = Type.Omit(parameters as TObject, hidden);
      if (!activeTools.has("node_bg")) {
        parameters = Type.Object({
          ...(parameters as TObject).properties,
          stdin: Type.Optional(Type.String({ description: "Standard input text sent before EOF (up to 256 KiB)" })),
        });
      }
    }
  }
  parameters = describeSchema(parameters, { activeTools, subagent, recovering });
  if (!["node_status", "session_wait"].includes(tool.name) && recovering) parameters = Type.Union([parameters, recoveryParameter]);
  return { description, parameters };
}
