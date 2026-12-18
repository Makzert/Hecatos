import { normalizeBindHost } from "../gateway/http-routes.ts";

export interface CliOptions {
  url?: string;
  token?: string;
  peers: string[];
  sessionId?: string;
  newSession: boolean;
  modelSpec?: string;
  stateDir?: string;
  agentDir?: string;
  prompt?: string;
  gatewayOnly: boolean;
  mcpEnabled?: boolean;
  allowLocalResources?: boolean;
  port?: number;
  bind?: string;
  noColor: boolean;
  help: boolean;
}

export const CLI_HELP_TEXT = `Hecatos Terminal CLI (Native Raft-first Brain + Gateway MCP)

Usage:
  hecatos [options]
  hecatos -p "check all nodes"
  hecatos --gateway-only [--port 9080] [--bind 127.0.0.1] [--token <tok>]

Options:
  --gateway-only        Start lightweight Brain-free Gateway + MCP server only
  --mcp / --no-mcp      Enable or disable Gateway MCP (/mcp) on startup
  --port <n>            Listen port for --gateway-only (or standalone local server)
  --bind <host>         Listen bind host (default 127.0.0.1; use "tailscale" for local Tailscale IP)
  --url <url>           Connect to remote Brain Host / cluster (or BRAIN_HOST_URL)
  --token <token>       Bearer token for Brain Host / Gateway (or BRAIN_HOST_TOKEN)
  --peers <u1,u2>       Additional Brain Host peer URLs for failover
  -s, --session <id>    Attach to an existing session ID
  --new                 Create a fresh session on startup
  -m, --model <p/id>    Select model (e.g. openai-codex/gpt-5.4 or deepseek/deepseek-chat)
  --state-dir <dir>     Local single-node stage store directory
  --agent-dir <dir>     Agent config directory (~/.pi/agent)
  -p, --prompt <text>   Run one prompt non-interactively and exit
  --no-color            Disable ANSI color output
  -h, --help            Show this help

Interactive Commands:
  /help                 Show commands
  /nodes                Probe and list configured Nodes (with version status)
  /nodes upgrade ...    Upgrade outdated Nodes ([--dry-run] [--force] [--stop-on-error] --all|<node>...)
  /mcp [status|on|off]  Inspect or hot-toggle Gateway MCP (/mcp) endpoint
  /onboard [cmd]        status | start | stop | invite | revoke <code> | revoke --all
  /models               List available models
  /model <p/id> [lvl]   Switch session model (and optional thinking level)
  /sessions             List sessions
  /use <id>             Switch active session
  /new                  Create and switch to a new session
  /steer <text>         Send a steering message while streaming
  /abort                Abort active turn
  /clear                Clear queued user messages
  /compact [focus]      Compact earlier conversation context (optional focus hint)
  /exit                 Quit Hecatos CLI
`;

function parsePeersEnv(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed.filter((s): s is string => typeof s === "string");
  } catch {
    return raw.split(",").map((s) => s.trim()).filter(Boolean);
  }
  return [];
}

export function parseCliArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): CliOptions {
  const opts: CliOptions = {
    url: env.BRAIN_HOST_URL || undefined,
    token: env.BRAIN_HOST_TOKEN || undefined,
    peers: env.BRAIN_HOST_URLS ? parsePeersEnv(env.BRAIN_HOST_URLS) : [],
    newSession: false,
    gatewayOnly: env.HECATOS_MODE === "gateway-only",
    noColor: Boolean(env.NO_COLOR),
    help: false,
    stateDir: env.BRAIN_STATE_DIR || undefined,
    agentDir: env.BRAIN_AGENT_DIR || undefined,
  };

  const requireFlagValue = (flag: string, index: number, rejectDash = true): string => {
    if (index + 1 >= argv.length) throw new Error(`Missing value for ${flag}`);
    const val = argv[index + 1];
    if (!val || (rejectDash && val.startsWith("-"))) {
      throw new Error(`Invalid value for ${flag}: ${val || "(empty)"}`);
    }
    return val;
  };

  const positionals: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--new") opts.newSession = true;
    else if (arg === "--gateway-only") opts.gatewayOnly = true;
    else if (arg === "--mcp") {
      if (opts.mcpEnabled === false) throw new Error("Cannot combine --mcp and --no-mcp");
      opts.mcpEnabled = true;
    } else if (arg === "--no-mcp") {
      if (opts.mcpEnabled === true) throw new Error("Cannot combine --mcp and --no-mcp");
      opts.mcpEnabled = false;
    } else if (arg === "--allow-local-resources") {
      opts.allowLocalResources = true;
    } else if (arg === "--no-local-resources") {
      opts.allowLocalResources = false;
    } else if (arg === "--no-color") opts.noColor = true;
    else if (arg === "--url") {
      opts.url = requireFlagValue("--url", i);
      i++;
    } else if (arg === "--token") {
      opts.token = requireFlagValue("--token", i, false);
      i++;
    } else if (arg === "--bind") {
      const normalized = normalizeBindHost(requireFlagValue("--bind", i));
      if (!normalized) throw new Error(`Invalid value for --bind: ${argv[i + 1]}`);
      opts.bind = normalized;
      i++;
    } else if (arg === "--port") {
      const raw = requireFlagValue("--port", i);
      i++;
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
        throw new Error(`Invalid --port value: ${raw}`);
      }
      opts.port = parsed;
    } else if (arg === "--peers") {
      const raw = requireFlagValue("--peers", i);
      i++;
      opts.peers.push(...raw.split(",").map((s) => s.trim()).filter(Boolean));
    } else if (arg === "--session" || arg === "-s") {
      opts.sessionId = requireFlagValue(arg, i, false);
      i++;
    } else if (arg === "--model" || arg === "-m") {
      opts.modelSpec = requireFlagValue(arg, i);
      i++;
    } else if (arg === "--state-dir") {
      opts.stateDir = requireFlagValue("--state-dir", i, false);
      i++;
    } else if (arg === "--agent-dir") {
      opts.agentDir = requireFlagValue("--agent-dir", i, false);
      i++;
    } else if (arg === "--prompt" || arg === "-p") {
      opts.prompt = requireFlagValue(arg, i, false);
      i++;
    } else if (arg.startsWith("-")) throw new Error(`Unknown option: ${arg}`);
    else positionals.push(arg);
  }
  if (!opts.prompt && positionals.length > 0) {
    opts.prompt = positionals.join(" ");
  }
  return opts;
}

export function parseModelRef(spec: string): { provider: string; id: string } {
  const sep = spec.includes("/") ? "/" : spec.includes(":") ? ":" : "";
  if (!sep) throw new Error(`Model must be formatted as <provider>/<modelId> (got "${spec}")`);
  const idx = spec.indexOf(sep);
  const provider = spec.slice(0, idx).trim();
  const id = spec.slice(idx + 1).trim();
  if (!provider || !id) throw new Error(`Invalid model spec: "${spec}"`);
  return { provider, id };
}

export function makeStyle(useColor: boolean) {
  const wrap = (code: string) => (text: string) => (useColor ? `\x1b[${code}m${text}\x1b[0m` : text);
  return {
    bold: wrap("1"),
    dim: wrap("2"),
    italic: wrap("3"),
    red: wrap("31"),
    green: wrap("32"),
    yellow: wrap("33"),
    cyan: wrap("36"),
    magenta: wrap("35"),
    gray: wrap("90"),
  };
}

export type CliStyle = ReturnType<typeof makeStyle>;

export function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((p: any) => p && p.type === "text" && typeof p.text === "string")
    .map((p: any) => p.text)
    .join("\n");
}

export function summarizeArgs(args: unknown): string {
  if (!args || typeof args !== "object") return "";
  const raw = JSON.stringify(args);
  return raw.length > 100 ? raw.slice(0, 97) + "..." : raw;
}
