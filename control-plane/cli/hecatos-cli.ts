#!/usr/bin/env node
import { randomBytes, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { BrainClient } from "../brain/client.ts";
import { startEmbeddedBrain, type EmbeddedBrainHandle } from "../brain/embedded-brain.ts";
import type { BrainStageStore } from "../brain/http-stage-store.ts";
import { ManagedBrainHost } from "../brain/host.ts";
import { createBrainHostServer } from "../brain/host-server.ts";
import type { LlmProvider } from "../brain/llm-provider.ts";
import { createGatewayServer } from "../gateway/gateway-server.ts";
import { assertSafeBindAuth, formatUrlHost, normalizeBindHost } from "../gateway/http-routes.ts";
import { loadConfig } from "../gateway/nodes-config.ts";
import { configFilePath, getBootstrapConfig } from "../gateway/onboarding/config.ts";
import {
  CLI_HELP_TEXT,
  extractText,
  makeStyle,
  parseCliArgs,
  parseModelRef,
  summarizeArgs,
  type CliOptions,
} from "./cli-args.ts";
import { handleSlashCommand } from "./cli-commands.ts";

export { CLI_HELP_TEXT, parseCliArgs, type CliOptions };

export interface CliRuntimeDeps {
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  /** Optional custom LlmProvider for standalone mode (primarily for tests). */
  llmProvider?: LlmProvider;
  /** Optional in-memory BrainStageStore override for tests. */
  localStore?: BrainStageStore;
  /** Optional abort signal for stopping --gateway-only mode cleanly (tests). */
  abortSignal?: AbortSignal;
  /** Control whether MCP toggle persists to nodes.json (default true; tests may pass false). */
  persistMcpConfig?: boolean;
  /** Optional port override (including 0 for ephemeral port in tests). */
  port?: number;
  /** Optional callback when --gateway-only server starts listening (tests). */
  onGatewayListening?: (info: { url: string; port: number; bind: string }) => void;
}

export async function runHecatosCli(argv: string[], deps: CliRuntimeDeps = {}): Promise<number> {
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const stdin = deps.stdin ?? process.stdin;

  let opts: CliOptions;
  try {
    opts = parseCliArgs(argv);
  } catch (error) {
    stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }

  if (opts.help) {
    stdout.write(CLI_HELP_TEXT);
    return 0;
  }

  const useColor = !opts.noColor && Boolean((stdout as any).isTTY);
  const s = makeStyle(useColor);

  if (opts.gatewayOnly) {
    const bind = normalizeBindHost(opts.bind ?? process.env.BRAIN_HOST_BIND ?? "") || "127.0.0.1";
    const envPortRaw = process.env.BRAIN_HOST_PORT?.trim();
    const port = deps.port ?? opts.port ?? (envPortRaw ? Number(envPortRaw) : 9080);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      stderr.write(s.red(`Invalid port: ${port}\n`));
      return 2;
    }
    assertSafeBindAuth(bind, opts.token, "--gateway-only");
    const gateway = createGatewayServer({
      bearerToken: opts.token,
      corsOrigin: process.env.BRAIN_CORS_ORIGIN,
      allowLocalResources: opts.allowLocalResources ?? process.env.HECATOS_ALLOW_LOCAL_RESOURCES !== "0",
      mcpEnabled: opts.mcpEnabled,
      persistMcpConfig: deps.persistMcpConfig,
    });
    const bootstrap = getBootstrapConfig(loadConfig());
    if (bootstrap.autoStart && !gateway.services.onboarding.isRunning()) {
      try {
        const onboardPort = bootstrap.port ?? 9200;
        await gateway.services.onboarding.start(onboardPort, { tlsDir: dirname(configFilePath()) });
        const onboardScheme = gateway.services.onboarding.tlsInfo?.()?.scheme ?? "https";
        stdout.write(s.dim(`[hecatos-gateway] onboarding server (${onboardScheme}) on :${onboardPort}\n`));
      } catch (error) {
        stderr.write(s.yellow(`[hecatos-gateway] onboarding auto-start failed: ${error instanceof Error ? error.message : error}\n`));
      }
    }
    try {
      await new Promise<void>((resolveListen, rejectListen) => {
        gateway.server.once("error", rejectListen);
        gateway.server.listen(port, bind, () => {
          gateway.server.off("error", rejectListen);
          resolveListen();
        });
      });
      const actualPort = (gateway.server.address() as AddressInfo).port;
      const displayHost = formatUrlHost(bind);
      const baseUrl = `http://${displayHost}:${actualPort}`;
      const mcp = gateway.mcpController.status();
      stdout.write(`${s.bold("Hecatos Gateway")} ${s.dim("(gateway-only)")} listening on ${s.cyan(baseUrl)}\n`);
      stdout.write(
        `  MCP: ${mcp.enabled ? s.green(`enabled at ${baseUrl}/mcp`) : s.yellow("disabled (enable via POST /mcp/toggle)")}\n`,
      );
      if (opts.token) {
        stdout.write(`  Auth: ${s.dim("Bearer token required")}\n`);
      }
      deps.onGatewayListening?.({ url: baseUrl, port: actualPort, bind });

      await new Promise<void>((resolveWait) => {
        if (deps.abortSignal?.aborted) {
          resolveWait();
          return;
        }
        const finish = () => {
          process.off("SIGINT", finish);
          process.off("SIGTERM", finish);
          deps.abortSignal?.removeEventListener("abort", finish);
          resolveWait();
        };
        process.once("SIGINT", finish);
        process.once("SIGTERM", finish);
        deps.abortSignal?.addEventListener("abort", finish, { once: true });
      });
      return 0;
    } finally {
      await gateway.close();
    }
  }

  let embeddedBrain: EmbeddedBrainHandle | undefined;
  let localHost: ManagedBrainHost | undefined;
  let localServer: ReturnType<typeof createBrainHostServer> | undefined;
  let localToken: string | undefined;
  let client: BrainClient;
  let modeLabel: string;

  try {
    if (opts.url) {
      client = new BrainClient(opts.url, opts.token, opts.peers);
      await client.locate();
      modeLabel = `cluster (${opts.url})`;
    } else {
      const listenPort = opts.port ?? 0;
      const listenBind = normalizeBindHost(opts.bind ?? "127.0.0.1") || "127.0.0.1";
      assertSafeBindAuth(listenBind, opts.token, "--local");
      process.env.HECATOS_MANAGED_BRAIN = "1";
      const agentDir = opts.agentDir ?? join(homedir(), ".pi", "agent");
      let store: BrainStageStore;
      if (deps.localStore) {
        store = deps.localStore;
      } else {
        embeddedBrain = await startEmbeddedBrain({
          stateDir: opts.stateDir ?? join(agentDir, "hecatos-local-brain"),
        });
        store = embeddedBrain.store;
      }
      localHost = new ManagedBrainHost({
        store,
        agentDir,
        llmProvider: deps.llmProvider,
        allowLocalResources: opts.allowLocalResources ?? process.env.HECATOS_ALLOW_LOCAL_RESOURCES !== "0",
        onError: (err) => {
          stderr.write(s.red(`[brain error] ${err instanceof Error ? err.message : String(err)}\n`));
        },
      });
      await localHost.start();
      const ephemeralToken = opts.token ?? randomBytes(16).toString("hex");
      localToken = opts.token ? undefined : ephemeralToken;
      localServer = createBrainHostServer(localHost, ephemeralToken, undefined, {
        mcpEnabled: opts.mcpEnabled,
        persistMcpConfig: deps.persistMcpConfig,
      });
      await new Promise<void>((resolveListen, rejectListen) => {
        localServer!.once("error", rejectListen);
        localServer!.listen(listenPort, listenBind, () => {
          localServer!.off("error", rejectListen);
          resolveListen();
        });
      });
      const { port } = localServer.address() as AddressInfo;
      const clientHost =
        listenBind === "::" ? "[::1]" : listenBind === "0.0.0.0" ? "127.0.0.1" : formatUrlHost(listenBind);
      client = new BrainClient(`http://${clientHost}:${port}`, ephemeralToken);
      await client.locate();
      modeLabel = "local";
    }

    // Resolve or create initial session
    const initialModel = opts.modelSpec ? parseModelRef(opts.modelSpec) : undefined;
    let activeSessionId: string;
    let createdNewSession = false;
    if (opts.sessionId) {
      try {
        await client.request(`/sessions/${encodeURIComponent(opts.sessionId)}/state`);
      } catch (error) {
        stderr.write(
          s.red(
            `Session "${opts.sessionId}" is unavailable: ${error instanceof Error ? error.message : String(error)}\n`,
          ),
        );
        return 1;
      }
      activeSessionId = opts.sessionId;
    } else if (opts.newSession) {
      const created = await client.request("/sessions", {
        config: initialModel ? { modelRef: initialModel } : {},
      });
      activeSessionId = created.sessionId;
      createdNewSession = true;
    } else {
      const list = await client.request("/sessions");
      const existing: any[] = Array.isArray(list?.sessions) ? list.sessions : [];
      if (existing.length > 0 && !opts.prompt) {
        existing.sort((a, b) => (b.summary?.modified ?? 0) - (a.summary?.modified ?? 0));
        activeSessionId = existing[0].sessionId;
      } else {
        const created = await client.request("/sessions", {
          config: initialModel ? { modelRef: initialModel } : {},
        });
        activeSessionId = created.sessionId;
        createdNewSession = true;
      }
    }

    if (initialModel && !createdNewSession) {
      try {
        await client.request(`/sessions/${encodeURIComponent(activeSessionId)}/config`, {
          modelRef: initialModel,
        });
      } catch (error) {
        stderr.write(
          s.red(
            `Failed to switch session ${activeSessionId} to model ${initialModel.provider}/${initialModel.id}: ${
              error instanceof Error ? error.message : String(error)
            }\n`,
          ),
        );
        return 1;
      }
    }

    // One-shot prompt mode
    if (opts.prompt) {
      return await runOneShot(client, activeSessionId, opts.prompt, stdout, stderr, s);
    }

    // Interactive REPL mode
    stdout.write(
      `${s.bold("Hecatos CLI")} ${s.dim(`[${modeLabel}]`)} · session ${s.cyan(activeSessionId)} · type ${s.dim("/help")} for commands\n`,
    );

    let isStreaming = false;
    let streamAbort: AbortController | undefined;
    let hasShownInitialSnapshot = false;
    let inThinking = false;
    let inText = false;
    let rlClosed = false;
    let rl: ReturnType<typeof createInterface> | undefined;

    const promptStr = () => (useColor ? `\x1b[36mhecatos>\x1b[0m ` : "hecatos> ");

    const clearPromptLine = () => {
      if ((stdout as any).isTTY) stdout.write("\r\x1b[K");
    };

    const reDisplayPrompt = () => {
      if (rl && !rlClosed && !isStreaming) {
        rl.setPrompt(promptStr());
        rl.prompt(true);
      }
    };

    const renderAgUiEvent = (ev: any) => {
      if (!ev || typeof ev !== "object") return;
      if (ev.type === "STATE_SNAPSHOT") {
        const snap = ev.snapshot;
        isStreaming = Boolean(snap?.runtime?.isStreaming);
        if (!hasShownInitialSnapshot) {
          hasShownInitialSnapshot = true;
          const entries: any[] = snap?.history?.entries ?? [];
          if (entries.length > 0) {
            clearPromptLine();
            stdout.write(s.dim(`--- resumed ${entries.length} committed messages ---\n`));
            for (const msg of entries.slice(-4)) {
              const role = msg?.role ?? "?";
              const text = extractText(msg?.content).replace(/\s+/g, " ").trim();
              if (text) {
                stdout.write(s.dim(`  [${role}] ${text.slice(0, 120)}${text.length > 120 ? "..." : ""}\n`));
              }
            }
            stdout.write(s.dim("---\n"));
          }
        } else {
          clearPromptLine();
          stdout.write(s.green(`[reconnected to Brain leader @ index ${snap?.index ?? "?"}]\n`));
        }
        reDisplayPrompt();
        return;
      }

      if (ev.type === "CUSTOM" && ev.name === "brain_disconnect") {
        clearPromptLine();
        stdout.write(s.yellow("[disconnected from Brain leader — reconnecting...]\n"));
        return;
      }

      if (ev.type === "RUN_STARTED") {
        isStreaming = true;
        inThinking = false;
        inText = false;
        return;
      }

      if (ev.type === "THINKING_TEXT_MESSAGE_START") {
        clearPromptLine();
        inThinking = true;
        stdout.write(s.gray("[thinking] "));
        return;
      }

      if (ev.type === "THINKING_TEXT_MESSAGE_CONTENT" && typeof ev.delta === "string") {
        stdout.write(s.gray(ev.delta));
        return;
      }

      if (ev.type === "THINKING_TEXT_MESSAGE_END") {
        if (inThinking) {
          stdout.write("\n");
          inThinking = false;
        }
        return;
      }

      if (ev.type === "TEXT_MESSAGE_START") {
        if (inThinking) {
          stdout.write("\n");
          inThinking = false;
        }
        clearPromptLine();
        inText = true;
        return;
      }

      if (ev.type === "TEXT_MESSAGE_CONTENT" && typeof ev.delta === "string") {
        stdout.write(ev.delta);
        return;
      }

      if (ev.type === "TEXT_MESSAGE_END") {
        if (inText) {
          stdout.write("\n");
          inText = false;
        }
        return;
      }

      if (ev.type === "CUSTOM" && ev.name === "tool_execution_start") {
        if (inText || inThinking) {
          stdout.write("\n");
          inText = false;
          inThinking = false;
        }
        clearPromptLine();
        const v = ev.value ?? {};
        stdout.write(`${s.cyan(`▶ ${v.toolName ?? "tool"}`)} ${s.dim(summarizeArgs(v.args))}\n`);
        return;
      }

      if (ev.type === "TOOL_CALL_RESULT") {
        clearPromptLine();
        const badge = ev.isError ? s.red("✗") : s.green("✓");
        const firstLine = String(ev.content ?? "").split("\n")[0]?.slice(0, 140) ?? "";
        stdout.write(`${badge} ${s.dim(ev.toolCallName ?? "tool")}${firstLine ? ` ${s.dim(firstLine)}` : ""}\n`);
        return;
      }

      if (ev.type === "CUSTOM" && ev.name === "message_committed") {
        const msg = ev.value?.message;
        if (msg?.role === "custom") {
          clearPromptLine();
          const ctype = msg.customType ?? "event";
          const text = extractText(msg.content).split("\n")[0]?.slice(0, 140) ?? "";
          stdout.write(`${s.magenta(`[${ctype}]`)} ${text}\n`);
          reDisplayPrompt();
        }
        return;
      }

      if (ev.type === "RUN_ERROR") {
        clearPromptLine();
        stdout.write(s.red(`[error] ${ev.message ?? "unknown error"}\n`));
        return;
      }

      if (ev.type === "RUN_FINISHED") {
        if (inText || inThinking) {
          stdout.write("\n");
          inText = false;
          inThinking = false;
        }
        isStreaming = false;
        reDisplayPrompt();
      }
    };

    const startSessionStream = (sessionId: string) => {
      streamAbort?.abort();
      const abort = new AbortController();
      streamAbort = abort;
      hasShownInitialSnapshot = false;
      isStreaming = false;
      inThinking = false;
      inText = false;
      void (async () => {
        try {
          for await (const ev of client.agUiEvents(sessionId, abort.signal)) {
            if (abort.signal.aborted) break;
            renderAgUiEvent(ev);
          }
        } catch (err) {
          if (!abort.signal.aborted) {
            stderr.write(s.red(`[stream error] ${err instanceof Error ? err.message : String(err)}\n`));
          }
        }
      })();
    };

    startSessionStream(activeSessionId);

    rl = createInterface({ input: stdin, output: stdout, terminal: Boolean((stdin as any).isTTY) });
    rl.setPrompt(promptStr());

    rl.on("SIGINT", () => {
      if (isStreaming) {
        stdout.write(s.yellow("\n[aborting active turn...]\n"));
        void client.request(`/sessions/${encodeURIComponent(activeSessionId)}/abort`, {}).catch(() => {});
      } else {
        stdout.write("\n");
        rl?.close();
      }
    });

    await new Promise<void>((resolveRepl) => {
      let queue = Promise.resolve();
      rl!.on("line", (rawLine) => {
        queue = queue
          .then(async () => {
            const line = rawLine.trim();
            if (!line) {
              reDisplayPrompt();
              return;
            }
            if (line.startsWith("/")) {
              const handled = await handleSlashCommand(line, {
                client,
                localEphemeralToken: localToken,
                getSessionId: () => activeSessionId,
                switchSession: (nextId) => {
                  activeSessionId = nextId;
                  startSessionStream(nextId);
                },
                close: () => rl?.close(),
                stdout,
                s,
              });
              if (handled !== "closed") reDisplayPrompt();
              return;
            }
            try {
              const operationId = randomUUID();
              await client.request(`/sessions/${encodeURIComponent(activeSessionId)}/input`, {
                text: line,
                operationId,
              });
            } catch (error) {
              stdout.write(s.red(`[send error] ${error instanceof Error ? error.message : String(error)}\n`));
              reDisplayPrompt();
            }
          })
          .catch((error) => {
            stderr.write(s.red(`[cli error] ${error instanceof Error ? error.message : String(error)}\n`));
          });
      });

      rl!.on("close", () => {
        rlClosed = true;
        void queue.finally(() => {
          streamAbort?.abort();
          resolveRepl();
        });
      });
    });

    return 0;
  } finally {
    localServer?.closeAllConnections();
    localServer?.close();
    if (localHost) await localHost.stop().catch(() => {});
    if (embeddedBrain) await embeddedBrain.close().catch(() => {});
  }
}

async function runOneShot(
  client: BrainClient,
  sessionId: string,
  prompt: string,
  stdout: NodeJS.WritableStream,
  stderr: NodeJS.WritableStream,
  s: ReturnType<typeof makeStyle>,
): Promise<number> {
  const abort = new AbortController();
  let sent = false;
  let baselineCount = 0;
  let exitCode = 0;
  let wroteTextInCurrentTurn = false;
  let lastCharNewline = true;

  const onSignal = () => {
    exitCode = 130;
    void client.request(`/sessions/${encodeURIComponent(sessionId)}/abort`, {}).catch(() => {});
    abort.abort();
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    for await (const ev of client.agUiEvents(sessionId, abort.signal)) {
      if (ev.type === "STATE_SNAPSHOT") {
        const entries: any[] = Array.isArray(ev.snapshot?.history?.entries) ? ev.snapshot.history.entries : [];
        if (!sent) {
          sent = true;
          baselineCount = entries.length;
          await client.request(`/sessions/${encodeURIComponent(sessionId)}/input`, {
            text: prompt,
            operationId: randomUUID(),
          });
          continue;
        }
        // Failover reconnect: only treat the run as complete when the host is idle,
        // not recovering, all queue lanes are drained, and the final committed entry
        // is a terminal assistant message (not toolUse).
        const rt = ev.snapshot?.runtime ?? {};
        const q = ev.snapshot?.queue ?? {};
        const queueEmpty =
          (!Array.isArray(q.steer) || q.steer.length === 0) &&
          (!Array.isArray(q.events) || q.events.length === 0) &&
          (!Array.isArray(q.followUp) || q.followUp.length === 0);
        if (!rt.isStreaming && !rt.recovering && queueEmpty) {
          const added = entries.slice(baselineCount);
          const lastEntry = added.at(-1);
          if (lastEntry?.role === "assistant" && lastEntry.stopReason !== "toolUse") {
            if (lastEntry.stopReason === "error") {
              stderr.write(s.red(`[error] ${lastEntry.errorMessage ?? "LLM request failed"}\n`));
              exitCode = 1;
            } else if (!wroteTextInCurrentTurn) {
              const text = extractText(lastEntry.content);
              if (text) {
                stdout.write(text + "\n");
                wroteTextInCurrentTurn = true;
                lastCharNewline = true;
              }
            } else if (!lastCharNewline) {
              stdout.write("\n");
              lastCharNewline = true;
            }
            abort.abort();
            break;
          }
        }
        continue;
      }
      if (ev.type === "CUSTOM" && ev.name === "brain_disconnect") {
        wroteTextInCurrentTurn = false;
      } else if (ev.type === "TEXT_MESSAGE_CONTENT" && typeof ev.delta === "string") {
        stdout.write(ev.delta);
        wroteTextInCurrentTurn = true;
        lastCharNewline = ev.delta.endsWith("\n");
      } else if (ev.type === "CUSTOM" && ev.name === "tool_execution_start") {
        if (wroteTextInCurrentTurn && !lastCharNewline) {
          stdout.write("\n");
          lastCharNewline = true;
        }
        const v = ev.value ?? {};
        stderr.write(s.cyan(`▶ ${v.toolName ?? "tool"} ${summarizeArgs(v.args)}\n`));
      } else if (ev.type === "TOOL_CALL_RESULT") {
        wroteTextInCurrentTurn = false;
        const mark = ev.isError ? s.red("✗") : s.green("✓");
        stderr.write(`${mark} ${ev.toolCallName ?? "tool"}\n`);
      } else if (ev.type === "RUN_ERROR") {
        stderr.write(s.red(`[error] ${ev.message ?? "unknown"}\n`));
        exitCode = 1;
        abort.abort();
        break;
      } else if (ev.type === "RUN_FINISHED") {
        if (wroteTextInCurrentTurn && !lastCharNewline) stdout.write("\n");
        abort.abort();
        break;
      }
    }
  } catch (error) {
    if (!abort.signal.aborted) {
      stderr.write(s.red(`${error instanceof Error ? error.message : String(error)}\n`));
      exitCode = 1;
    }
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
  return exitCode;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  void runHecatosCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    });
}
