import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type { HecatosToolDefinition } from "../../runtime/tool-contract.ts";
import type { createExecution } from "../execution.ts";
import { nodeNames } from "../nodes-config.ts";
import { MODEL_RESULT_BYTES } from "../result-envelope.ts";

export function createExecutionTools(execution: ReturnType<typeof createExecution>) {

  return {
    node_exec: {
      name: "node_exec",
      label: "Node Exec",
      description: "Run a shell command on a remote node. It starts exactly once, waits up to waitTimeout, and automatically switches to a durable background watcher when the wait budget expires. Background acceptance is success, not a retryable error.",
      promptSnippet: "Run a shell command on a remote node machine (sync-wait, auto-background)",
      promptGuidelines: [
        "Use node_exec to run commands on remote node machines configured in nodes.json.",
        "Commands and file operations on the same node run concurrently by default (shared RW mutation lane with per-file write locks). Set exclusive: true when a command needs a node-wide exclusive lock (e.g. package install, migration, or service restart that must not overlap other writes/commands). Set concurrent: true ONLY for detached read-only probes (e.g. docker ps, nvidia-smi) to bypass an active exclusive lock.",
        "On Windows nodes (especially PowerShell 5.1 without pwsh), prefer argv mode ({ program, args }) for quote-sensitive one-liners such as python -c.",
        "node_exec starts the command exactly once and waits synchronously up to waitTimeout (default 30s; MCP default 25s, max 55s). If the budget expires, it returns 【NODE_EXEC_ACCEPTED_BACKGROUND】 with backgrounded:true: this is successful acceptance, not a failure or retryable timeout. Do NOT call node_exec/node_bg again with the same node, cwd, and command.",
        "waitTimeout is the SYNC WAIT budget, NOT the command's lifetime. timeout is an optional explicit command deadline in ms (default 120000, clamped to 120000..600000); never confuse the two. Set waitTimeout=0 to start a command directly in the background (still via node_exec).",
        "Terminal outputs up to 24 KiB are returned inline in full. Larger outputs return a head+tail preview together with a resultRef pointer so you can page full stdout/stderr via node_read({ resultRef, section: 'stdout'|'stderr', offset }).",
        "node_read / node_write / node_list operate on remote files; node_status lists available nodes.",
      ],
      parameters: Type.Object({
        node: Type.String({ description: `Node name from nodes.json. Available: ${nodeNames()}` }),
        command: Type.Optional(Type.String({ description: "Shell command to run on the node (mutually exclusive with program; allowlist may restrict this)" })),
        program: Type.Optional(Type.String({ description: "Executable for direct argv mode without shell quoting (mutually exclusive with command; incompatible with shellProfile/sessionId)" })),
        args: Type.Optional(Type.Array(Type.String(), { description: "Arguments for program in argv mode (requires program)" })),
        cwd: Type.Optional(Type.String({ description: "Working directory on the node (absolute path)" })),
        env: Type.Optional(Type.Record(Type.String(), Type.String(), { description: "Environment overrides for this process; unsupported with sessionId" })),
        sourceEncoding: Type.Optional(Type.String({ description: "Process output source encoding; default auto/BOM then UTF-8; unsupported with sessionId" })),
        shellProfile: Type.Optional(StringEnum(["cmd", "powershell", "pwsh"] as const, { description: "Explicit Windows shell; unsupported with sessionId or program" })),
        timeout: Type.Optional(Type.Number({ description: "Optional command timeout in ms (default 120000, clamped to 120000..600000). This is NOT the sync wait budget — see waitTimeout." })),
        waitTimeout: Type.Optional(Type.Number({ description: "Synchronous wait budget in ms before auto-converting to a watched background job (default 30000, max 120000; MCP default 25000, max 55000). 0 = start directly in background." })),
        waitTimeoutMs: Type.Optional(Type.Number({ description: "Alias of waitTimeout (sync wait budget in ms)." })),
        exclusive: Type.Optional(Type.Boolean({ description: "Acquire the node-wide exclusive mutation lock (blocks concurrent mutations/writes on the same node until this command completes or its lease hold expires). Default false (shared concurrent execution). Mutually exclusive with concurrent: true." })),
        concurrent: Type.Optional(Type.Boolean({ description: "Bypass the node-side mutation queue (detached lane) for independent read-only probes even while an exclusive operation holds the node lock. Omit by default (commands already run concurrently in the shared lane; pass concurrent: false or exclusive: true to force node-wide exclusive serialization)." })),
        queueWaitMs: Type.Optional(Type.Number({ minimum: 0, maximum: 25_000, description: "Max ms to wait in the node-side mutation queue before failing fast with 409 node_mutation_busy (default 5000, max 25000, 0 = fail immediately if busy)." })),
        allowDuplicate: Type.Optional(Type.Boolean({ description: "Override the same-session duplicate guard and intentionally start an identical command while an earlier background job is still running. Default false." })),
        sessionId: Type.Optional(
          Type.String({ minLength: 1, description: "Session id from node_session (start); runs in that session with persistent cwd/env. When set, cwd is ignored. The sessionId path stays synchronous and does not support waitTimeout, program/args, or per-process env/encoding/shellProfile. For long interactive work use node_bg with stdin:true and a persistent shell." }),
        ),
      }),
      execute: execution.node_exec,
    } satisfies HecatosToolDefinition,
    node_bg: {
      name: "node_bg",
      label: "Node Background",
      description: "Start and inspect a background process, or keep stdin open for a persistent shell/program and use write/read on the same bgId. Background jobs run until they exit, hit an explicit timeout, or are stopped with action=kill/cancel.",
      promptSnippet: "Manage long-running background jobs on a remote node machine",
      promptGuidelines: [
        "Use node_bg action=start for long builds/tasks. If a running task is no longer needed because the goal was achieved another way, proactively use action=cancel; it kills the task and suppresses its final callback.",
        "A start call launches exactly once; do not repeat the same node+cwd+command. Use action=status only for an explicit check, or allowDuplicate=true for an intentional duplicate.",
        "When a node_bg result is still needed and no independent work remains, use session_wait; it waits for any background tool event in this session without polling or model requests.",
        "status returns a 4KB live tail while running, and returns full inline output (up to 24 KiB) or a head+tail preview with resultRef once finished.",
        "For live progress use action=read with the returned UTF-8 text cursor. A quiet process is still running; reading does not wait for completion.",
        "For a persistent shell use program plus stdin:true, then write input text including its newline. Pipe input is not a PTY: Ctrl-C bytes, password prompts and full-screen applications are not terminal controls.",
        "Background processes are NOT automatically reaped after a turn settles; pass timeout or stop them explicitly with action=kill or action=cancel when no longer needed. stdin is independent of retention.",
        "Kill with action=kill; it kills the whole process group (children included).",
      ],
      parameters: Type.Object({
        action: StringEnum(["start", "write", "read", "status", "kill", "cancel", "list"] as const),
        node: Type.String({ description: `Node name from nodes.json. Available: ${nodeNames()}` }),
        bgId: Type.Optional(Type.String({ description: "Background job id (required for read/write/status/kill/cancel)" })),
        command: Type.Optional(Type.String({ description: "Shell command for start; mutually exclusive with program" })),
        program: Type.Optional(Type.String({ description: "Executable for argv mode; mutually exclusive with command" })),
        args: Type.Optional(Type.Array(Type.String())),
        env: Type.Optional(Type.Record(Type.String(), Type.String())),
        stdin: Type.Optional(Type.Boolean({ description: "Keep standard input open for action=write; default false" })),
        retention: Type.Optional(StringEnum(["auto", "manual"] as const)),
        sourceEncoding: Type.Optional(Type.String({ description: "Explicit process output source encoding; default auto/BOM then UTF-8" })),
        shellProfile: Type.Optional(StringEnum(["cmd", "powershell", "pwsh"] as const, { description: "Explicit Windows shell for command mode; incompatible with program/args" })),
        input: Type.Optional(Type.String({ description: "Text for action=write, at most 16 KiB; include newline when the program expects a line" })),
        cursor: Type.Optional(Type.Object({ stdout: Type.Integer({ minimum: 0 }), stderr: Type.Integer({ minimum: 0 }) })),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: MODEL_RESULT_BYTES, description: `Maximum complete read JSON bytes including status/input/cursor metadata (default ${MODEL_RESULT_BYTES}); an insufficient budget is rejected` })),
        cwd: Type.Optional(Type.String({ description: "Working directory on the node (absolute path)" })),
        timeout: Type.Optional(Type.Number({ description: "Optional auto-kill timeout in ms" })),
        allowDuplicate: Type.Optional(Type.Boolean({ description: "Override the same-session duplicate guard and intentionally start an identical command while an earlier background job is still running. Default false." })),
      }),
      execute: execution.node_bg,
    } satisfies HecatosToolDefinition,
    node_session: {
      name: "node_session",
      label: "Node Session",
      description: "Manage persistent sessions on a node machine (persistent cwd/env for multi-step workflows).",
      promptSnippet: "Manage persistent sessions (cwd/env) on a remote node machine",
      promptGuidelines: [
        "Use node_session action=start to create a session, then pass sessionId to node_exec for stateful multi-step work.",
        "Session cwd auto-updates when a command cds; env is set at creation and persists.",
      ],
      parameters: Type.Object({
        action: StringEnum(["start", "state", "close", "list"] as const),
        node: Type.String({ description: `Node name from nodes.json. Available: ${nodeNames()}` }),
        sessionId: Type.Optional(Type.String({ description: "Session id (required for state/close)" })),
        cwd: Type.Optional(Type.String({ description: "Initial working directory for start (default: node agent's cwd)" })),
        env: Type.Optional(Type.Record(Type.String(), Type.String(), { description: "Environment variables for start (persist across execs)" })),
        queueWaitMs: Type.Optional(Type.Number({ minimum: 0, maximum: 25_000, description: "Max ms to wait in the node-side mutation queue for start/close (default 5000, max 25000, 0 = fail immediately if busy)" })),
      }),
      execute: execution.node_session,
    } satisfies HecatosToolDefinition,
  };
}
