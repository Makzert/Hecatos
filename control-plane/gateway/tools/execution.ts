import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type { HecatosToolDefinition } from "../../runtime/tool-contract.ts";
import type { createExecution } from "../execution.ts";
import { MODEL_RESULT_BYTES } from "../result-envelope.ts";

export function createExecutionTools(execution: ReturnType<typeof createExecution>) {
  return {
    node_exec: {
      name: "node_exec",
      label: "Node Exec",
      description: "Run a command or program on a remote node. Starts once, waits up to waitTimeout, and switches to background (bgId) if still running.",
      promptSnippet: "Run a shell command or program on a remote node machine (sync-wait, auto-background)",
      promptGuidelines: [
        "Use node_exec to run commands on remote node machines configured in nodes.json.",
        "Commands and file operations on the same node run concurrently by default (shared RW mutation lane with per-file write locks). Set exclusive: true when a command needs a node-wide exclusive lock.",
        "On Windows nodes or multi-line diagnostic scripts, prefer argv mode ({ program, args, stdin }) to bypass shell quoting without writing temporary script files.",
        "node_exec starts the command once and waits synchronously up to waitTimeout (default 30s; MCP default 25s, max 55s). If the budget expires, it returns 【NODE_EXEC_ACCEPTED_BACKGROUND】 with backgrounded:true (success, do NOT retry).",
        "waitTimeout is the sync wait budget (0 = background immediately). timeout is the command lifetime in ms (default 120000, max 600000; 0 = unlimited / no auto-kill). Set detached: true for long-lived jobs/servers (implies timeout=0, defaults waitTimeout=0).",
        "Terminal outputs up to 24 KiB are returned inline; larger outputs return a head+tail preview with resultRef for node_read paging.",
      ],
      parameters: Type.Object({
        node: Type.String({ description: "Target node name (call node_status to list configured nodes)." }),
        command: Type.Optional(Type.String({ description: "Shell command to run (mutually exclusive with program)" })),
        program: Type.Optional(Type.String({ description: "Executable for direct argv mode without shell quoting (mutually exclusive with command)" })),
        args: Type.Optional(Type.Array(Type.String(), { description: "Arguments for program in argv mode" })),
        stdin: Type.Optional(Type.String({ description: "Standard input text sent to the process (up to 256 KiB; closes stdin with EOF unless keepStdin is true)" })),
        keepStdin: Type.Optional(Type.Boolean({ description: "Keep stdin pipe open for interactive node_bg write calls (default false)" })),
        cwd: Type.Optional(Type.String({ description: "Working directory (absolute path, or relative to sessionId cwd)" })),
        env: Type.Optional(Type.Record(Type.String(), Type.String(), { description: "Environment variable overrides" })),
        sessionId: Type.Optional(Type.String({ minLength: 1, description: "Session id from node_session to inherit persistent cwd/env" })),
        sourceEncoding: Type.Optional(Type.String({ description: "Process output/input source encoding; default auto/BOM then UTF-8" })),
        shellProfile: Type.Optional(StringEnum(["cmd", "powershell", "pwsh"] as const, { description: "Windows shell for command mode" })),
        timeout: Type.Optional(Type.Number({ description: "Command lifetime in ms (default 120000, max 600000; 0 = unlimited / no auto-kill timeout)" })),
        detached: Type.Optional(Type.Boolean({ description: "Launch a long-lived background process with no auto-kill timeout (implies timeout=0 and defaults waitTimeout=0; cannot combine with sessionId or exclusive)" })),
        waitTimeout: Type.Optional(Type.Number({ description: "Sync wait budget in ms before auto-backgrounding (default 30000, max 120000; 0 = background immediately)" })),
        waitTimeoutMs: Type.Optional(Type.Number({ description: "Legacy alias of waitTimeout" })),
        exclusive: Type.Optional(Type.Boolean({ description: "Acquire node-wide exclusive mutation lock (default false = shared concurrent)" })),
        concurrent: Type.Optional(Type.Boolean({ description: "Legacy detached read-only bypass flag" })),
        queueWaitMs: Type.Optional(Type.Number({ minimum: 0, maximum: 25_000, description: "Max ms to wait in node queue before 409 busy (default 5000, max 25000)" })),
        allowDuplicate: Type.Optional(Type.Boolean({ description: "Override same-session duplicate guard (default false)" })),
      }),
      execute: execution.node_exec,
    } satisfies HecatosToolDefinition,
    node_bg: {
      name: "node_bg",
      label: "Node Background",
      description: "Inspect, write stdin/EOF to, or stop background jobs on a remote node.",
      promptSnippet: "Manage background jobs on a remote node machine",
      promptGuidelines: [
        "Prefer node_exec with waitTimeout=0 or keepStdin=true to launch background or interactive processes; use node_bg to check status, read incremental output, write stdin (with optional eof=true), or kill/cancel.",
        "When a node_bg result is still needed in BrainSession and no independent work remains, use session_wait.",
      ],
      parameters: Type.Object({
        action: StringEnum(["start", "write", "read", "status", "kill", "cancel", "list"] as const),
        node: Type.String({ description: "Target node name (call node_status to list configured nodes)." }),
        bgId: Type.Optional(Type.String({ description: "Background job id (required for status/read/write/kill/cancel)" })),
        command: Type.Optional(Type.String({ description: "Shell command for start; mutually exclusive with program" })),
        program: Type.Optional(Type.String({ description: "Executable for argv mode; mutually exclusive with command" })),
        args: Type.Optional(Type.Array(Type.String())),
        env: Type.Optional(Type.Record(Type.String(), Type.String())),
        stdin: Type.Optional(Type.Boolean({ description: "Keep standard input open for action=write; default false" })),
        retention: Type.Optional(StringEnum(["auto", "manual"] as const)),
        sourceEncoding: Type.Optional(Type.String({ description: "Explicit process output source encoding; default auto/BOM then UTF-8" })),
        shellProfile: Type.Optional(StringEnum(["cmd", "powershell", "pwsh"] as const, { description: "Explicit Windows shell for command mode" })),
        input: Type.Optional(Type.String({ description: "Text for action=write (up to 16 KiB; optional when eof=true)" })),
        eof: Type.Optional(Type.Boolean({ description: "Close stdin (send EOF) after writing input in action=write" })),
        cursor: Type.Optional(Type.Object({ stdout: Type.Integer({ minimum: 0 }), stderr: Type.Integer({ minimum: 0 }) })),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: MODEL_RESULT_BYTES, description: `Max read response bytes (default ${MODEL_RESULT_BYTES})` })),
        cwd: Type.Optional(Type.String({ description: "Working directory on the node (absolute path)" })),
        timeout: Type.Optional(Type.Number({ description: "Optional auto-kill timeout in ms" })),
        allowDuplicate: Type.Optional(Type.Boolean({ description: "Override same-session duplicate guard (default false)" })),
      }),
      execute: execution.node_bg,
    } satisfies HecatosToolDefinition,
    node_session: {
      name: "node_session",
      label: "Node Session",
      description: "Manage persistent cwd/env sessions on a remote node for multi-step workflows.",
      promptSnippet: "Manage persistent sessions (cwd/env) on a remote node machine",
      promptGuidelines: [
        "Use node_session action=start to create a session, then pass sessionId to node_exec (supports shell commands, argv program+args, stdin, and auto-backgrounding).",
      ],
      parameters: Type.Object({
        action: StringEnum(["start", "state", "close", "list"] as const),
        node: Type.String({ description: "Target node name (call node_status to list configured nodes)." }),
        sessionId: Type.Optional(Type.String({ description: "Session id (required for state/close)" })),
        cwd: Type.Optional(Type.String({ description: "Initial working directory for start" })),
        env: Type.Optional(Type.Record(Type.String(), Type.String(), { description: "Persistent environment variables for start" })),
        queueWaitMs: Type.Optional(Type.Number({ minimum: 0, maximum: 25_000, description: "Max ms to wait in node queue for start/close" })),
      }),
      execute: execution.node_session,
    } satisfies HecatosToolDefinition,
  };
}
