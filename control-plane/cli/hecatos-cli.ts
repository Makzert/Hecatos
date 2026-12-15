#!/usr/bin/env node
import { randomBytes, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { BrainClient } from "../brain/client.ts";
import { startEmbeddedBrain, type EmbeddedBrainHandle } from "../brain/embedded-brain.ts";
import type { BrainRecoveryView, BrainStageStore } from "../brain/http-stage-store.ts";
import { ManagedBrainHost } from "../brain/host.ts";
import { createBrainHostServer } from "../brain/host-server.ts";
import type { LlmProvider } from "../brain/llm-provider.ts";
import { createGatewayServer } from "../gateway/gateway-server.ts";
import { assertSafeBindAuth, formatUrlHost, resolveBindHost } from "../gateway/http-routes.ts";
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
    const bind = resolveBindHost(opts.bind ?? process.env.BRAIN_HOST_BIND ?? "") || "127.0.0.1";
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
      const listenBind = resolveBindHost(opts.bind ?? "127.0.0.1") || "127.0.0.1";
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
        corsOrigin: process.env.BRAIN_CORS_ORIGIN,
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

function committedPromptAnswer(
  view: BrainRecoveryView,
  sessionId: string,
  baseline: number,
  operationId: string,
  prompt: string,
): { answer?: { content?: unknown; stopReason?: string; errorMessage?: string }; queued: boolean; received: boolean } {
  const unknown = () => new Error("Cannot verify which committed reply belongs to this prompt");
  if (view?.sessionId !== sessionId || view.branchId !== "main"
    || !Array.isArray(view.stages) || !Number.isSafeInteger(view.history?.head)
    || view.history.head < baseline || (view.compactedBeforeIndex ?? 0) > baseline) {
    throw unknown();
  }

  let previousHead = baseline;
  let admitted = false;
  let takeHead = 0;
  let generation = false;
  const historyHeads = new Set([baseline]);
  for (const { stage, receipt } of view.stages) {
    if (receipt.head <= baseline) continue;
    if (stage.sessionId !== sessionId || stage.branchId !== view.branchId || receipt.stageId !== stage.stageId
      || !Number.isSafeInteger(receipt.head) || receipt.head <= previousHead || receipt.head > view.history.head) {
      throw unknown();
    }
    previousHead = receipt.head;
    const payload = stage.payload as { lane?: string; historyHead?: number; message?: { role?: string; content?: unknown } };
    if (stage.kind === "queued_input" && stage.stageId === operationId) {
      if (payload?.lane !== "steer" || payload.message?.role !== "user" || extractText(payload.message.content) !== prompt) {
        throw unknown();
      }
      admitted = true;
    }
    if (stage.kind === "queue_take") {
      const items = receipt.queueEffect?.kind === "take" ? receipt.queueEffect.items : [];
      if (takeHead || items.length !== 1 || items[0]?.itemId !== operationId
        || items[0].message?.role !== "user" || extractText(items[0].message.content) !== prompt) {
        throw unknown();
      }
      takeHead = receipt.head;
    }
    if (stage.kind === "user_message" || stage.kind === "external_event" && stage.historyDelta !== undefined) {
      throw unknown();
    }
    if (stage.kind === "generation_context") {
      if (!takeHead || typeof payload?.historyHead !== "number"
        || payload.historyHead < takeHead || !historyHeads.has(payload.historyHead)) {
        throw unknown();
      }
      generation = true;
    }
    if (stage.kind === "assistant_message") {
      const message = stage.historyDelta as { role?: string; content?: unknown; stopReason?: string; errorMessage?: string };
      if (!generation || message?.role !== "assistant") throw unknown();
      if (message.stopReason !== "toolUse") return { answer: message, queued: false, received: true };
      generation = false;
    }
    historyHeads.add(receipt.head);
  }

  if (previousHead !== view.history.head) throw unknown();
  const queued = Boolean(view.queue?.steer?.some((item) => item.itemId === operationId));
  return { queued, received: admitted || Boolean(takeHead) || queued };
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
  const sessionPath = `/sessions/${encodeURIComponent(sessionId)}`;
  const operationId = randomUUID();
  let baseline: number | undefined;
  let interrupted = false;
  let evidenceTimer: ReturnType<typeof setTimeout> | undefined;
  const requireEvidence = () => {
    evidenceTimer ??= setTimeout(() => abort.abort(new Error("Timed out waiting for committed prompt evidence")), 30_000);
  };
  const clearEvidenceTimer = () => {
    clearTimeout(evidenceTimer);
    evidenceTimer = undefined;
  };
  const onSignal = () => {
    interrupted = true;
    abort.abort();
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    requireEvidence();
    for await (const ev of client.agUiEvents(sessionId, abort.signal)) {
      if (abort.signal.aborted) break;
      if (ev.type === "STATE_SNAPSHOT" && baseline === undefined) {
        const snapshot = ev.snapshot;
        const queue = snapshot?.queue;
        const runtime = snapshot?.runtime;
        if (snapshot?.sessionId !== sessionId || !Number.isSafeInteger(snapshot.history?.head)
          || runtime?.isStreaming !== false || runtime?.recovering !== false
          || !["steer", "followUp", "events", "nextTurn"].every((lane) => Array.isArray(queue?.[lane]) && queue[lane].length === 0)) {
          throw new Error("Cannot submit a one-shot prompt without a confirmed idle session");
        }
        baseline = snapshot.history.head;
        try {
          const reply = await client.request(`${sessionPath}/input`, { text: prompt, operationId }, abort.signal);
          if (reply?.accepted !== true || reply.operationId !== operationId) throw new Error("Input acknowledgment is missing");
        } catch (error) {
          abort.signal.throwIfAborted();
          const view = await client.request(sessionPath, undefined, abort.signal);
          const proof = committedPromptAnswer(view, sessionId, baseline!, operationId, prompt);
          if (!proof.received) throw new Error(`Prompt admission is unknown (operation ${operationId})`, { cause: error });
        }
        clearEvidenceTimer();
        continue;
      }
      if (ev.type === "CUSTOM" && ev.name === "brain_disconnect") {
        requireEvidence();
        continue;
      }
      if (baseline === undefined) continue;
      const committedAssistant = ev.type === "CUSTOM" && ev.name === "message_committed"
        && ev.value?.message?.role === "assistant" && ev.value.message.stopReason !== "toolUse";
      if (!committedAssistant && !["STATE_SNAPSHOT", "RUN_FINISHED", "RUN_ERROR"].includes(ev.type)) continue;

      let view: BrainRecoveryView & { runtime?: { isStreaming?: boolean; recovering?: boolean } };
      try {
        view = await client.request(sessionPath, undefined, abort.signal);
      } catch {
        abort.signal.throwIfAborted();
        requireEvidence();
        continue;
      }
      abort.signal.throwIfAborted();
      const proof = committedPromptAnswer(view, sessionId, baseline, operationId, prompt);
      if (proof.answer) {
        const { answer } = proof;
        if (answer.stopReason !== "stop") {
          throw new Error(answer.errorMessage || `Prompt reply ended with ${answer.stopReason ?? "unknown status"}`);
        }
        const text = extractText(answer.content);
        if (text) {
          await new Promise<void>((resolve, reject) => {
            stdout.write(text.endsWith("\n") ? text : `${text}\n`, (error) => error ? reject(error) : resolve());
          });
        }
        return interrupted ? 130 : 0;
      }
      if (!proof.queued && (ev.type === "RUN_FINISHED" || ev.type === "RUN_ERROR"
        || ev.type === "STATE_SNAPSHOT" && view.runtime?.isStreaming === false && view.runtime.recovering === false && !proof.received)) {
        throw new Error(ev.type === "RUN_ERROR" && ev.message
          ? String(ev.message)
          : `Prompt ended without a verified final reply (operation ${operationId})`);
      }
      if (ev.type === "STATE_SNAPSHOT" && (proof.queued || view.runtime?.isStreaming === true)) clearEvidenceTimer();
    }
    abort.signal.throwIfAborted();
    throw new Error("Event stream ended without a verified final reply");
  } catch (error) {
    if (interrupted) return 130;
    stderr.write(s.red(`[error] ${error instanceof Error ? error.message : String(error)}\n`));
    return 1;
  } finally {
    abort.abort();
    clearEvidenceTimer();
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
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
