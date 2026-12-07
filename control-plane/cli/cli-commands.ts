import { randomUUID } from "node:crypto";
import type { BrainClient } from "../brain/client.ts";
import { CLI_HELP_TEXT, parseModelRef, type CliStyle } from "./cli-args.ts";

export interface SlashCommandContext {
  client: BrainClient;
  localEphemeralToken?: string;
  getSessionId: () => string;
  switchSession: (id: string) => void;
  close: () => void;
  stdout: NodeJS.WritableStream;
  s: CliStyle;
}

export async function handleSlashCommand(
  line: string,
  ctx: SlashCommandContext,
): Promise<"ok" | "closed"> {
  const { client, stdout, s } = ctx;
  const parts = line.split(/\s+/);
  const cmd = parts[0].toLowerCase();
  const args = parts.slice(1);

  try {
    if (cmd === "/exit" || cmd === "/quit") {
      ctx.close();
      return "closed";
    }
    if (cmd === "/help") {
      stdout.write(CLI_HELP_TEXT);
      return "ok";
    }
    if (cmd === "/mcp") {
      const sub = (args[0] ?? "status").toLowerCase();
      if (sub === "status") {
        const st = await client.request("/mcp/status");
        const endpointUrl = `${client.currentBaseUrl}${st.endpoint ?? "/mcp"}`;
        stdout.write(
          `Gateway MCP: ${st.enabled ? s.green("enabled") : s.dim("disabled")} · endpoint: ${s.cyan(endpointUrl)} · sessions: ${st.activeSessions ?? 0} · tools: ${Array.isArray(st.tools) ? st.tools.length : 0}\n`,
        );
        if (st.enabled && ctx.localEphemeralToken) {
          stdout.write(s.dim(`  Local standalone Bearer token: ${ctx.localEphemeralToken}\n`));
        }
      } else if (sub === "on" || sub === "enable") {
        const st = await client.request("/mcp/toggle", { enabled: true });
        const endpointUrl = `${client.currentBaseUrl}${st.endpoint ?? "/mcp"}`;
        stdout.write(`${s.green("Gateway MCP enabled:")} ${s.cyan(endpointUrl)} (${Array.isArray(st.tools) ? st.tools.length : 0} tools)\n`);
        if (ctx.localEphemeralToken) {
          stdout.write(s.dim(`  Local standalone Bearer token: ${ctx.localEphemeralToken}\n`));
        }
      } else if (sub === "off" || sub === "disable") {
        await client.request("/mcp/toggle", { enabled: false });
        stdout.write(s.yellow("Gateway MCP disabled (active MCP sessions closed).\n"));
      } else {
        stdout.write(s.yellow("Usage: /mcp [status|on|off]\n"));
      }
      return "ok";
    }
    if (cmd === "/nodes") {
      const res = await client.request("/nodes?probe=1");
      const nodes: any[] = res?.nodes ?? [];
      if (nodes.length === 0) {
        stdout.write(s.dim("No nodes configured. Use /onboard invite to add a node.\n"));
        return "ok";
      }
      for (const n of nodes) {
        if (n.online) {
          const h = n.health ?? {};
          stdout.write(
            `${s.green("●")} ${s.bold(n.name)} — ${h.hostname ?? "?"} (${h.os ?? "?"}/${h.arch ?? "?"}, v${h.version ?? "?"}) ${s.dim(n.url)}\n`,
          );
        } else {
          stdout.write(`${s.red("○")} ${s.bold(n.name)} — offline (${n.error ?? "unreachable"}) ${s.dim(n.url)}\n`);
        }
      }
      return "ok";
    }
    if (cmd === "/onboard") {
      const sub = (args[0] ?? "status").toLowerCase();
      if (sub === "status") {
        const st = await client.request("/onboard/status");
        stdout.write(
          `Onboard server: ${st.running ? s.green("running") : s.dim("stopped")} on :${st.port} (LAN ${st.lanIP}) · ${st.invitesCount} active invite(s)\n`,
        );
        for (const inv of st.invites ?? []) stdout.write(`  - ${inv}\n`);
      } else if (sub === "start") {
        let port: number | undefined;
        if (args[1] !== undefined) {
          const parsed = Number(args[1]);
          if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
            stdout.write(s.red(`Invalid port "${args[1]}": must be an integer between 1 and 65535\n`));
            return "ok";
          }
          port = parsed;
        }
        const st = await client.request("/onboard/start", port !== undefined ? { port } : {});
        stdout.write(s.green(`Onboard server started on :${st.port} (LAN ${st.lanIP})\n`));
      } else if (sub === "stop") {
        await client.request("/onboard/stop", {});
        stdout.write(s.yellow("Onboard server stopped.\n"));
      } else if (sub === "invite") {
        const res = await client.request("/onboard/invite", {});
        stdout.write(`${s.green("Invite created:")} ${s.bold(res.invite)}\n`);
        stdout.write(`  macOS/Linux: ${s.cyan(res.curlCommand)}\n`);
        stdout.write(`  Windows PS:  ${s.cyan(res.psCommand)}\n`);
      } else if (sub === "revoke") {
        const target = args[1];
        if (!target) {
          stdout.write(s.yellow("Usage: /onboard revoke <code> | /onboard revoke --all\n"));
        } else {
          const res = await client.request("/onboard/revoke", target === "--all" ? { all: true } : { invite: target });
          stdout.write(`Revoked. Remaining invites: ${res.invitesCount}\n`);
        }
      } else {
        stdout.write(s.yellow("Usage: /onboard [status|start|stop|invite|revoke <code>|revoke --all]\n"));
      }
      return "ok";
    }
    if (cmd === "/models") {
      const cat = await client.request("/models");
      const list: any[] = cat?.modelList ?? [];
      if (list.length === 0) {
        stdout.write(s.dim("No authenticated models found.\n"));
        return "ok";
      }
      for (const m of list) {
        stdout.write(`  ${s.cyan(`${m.provider}/${m.id}`)} ${s.dim(m.name ?? "")}\n`);
      }
      return "ok";
    }
    if (cmd === "/model") {
      if (!args[0]) {
        const st = await client.request(`/sessions/${encodeURIComponent(ctx.getSessionId())}/state`);
        const m = st?.runtime?.model;
        stdout.write(
          `Current model: ${m ? s.cyan(`${m.provider}/${m.id}`) : "(none)"} (thinking: ${st?.runtime?.thinkingLevel ?? "off"})\n`,
        );
        return "ok";
      }
      const modelRef = parseModelRef(args[0]);
      const changes: Record<string, unknown> = { modelRef };
      if (args[1]) changes.thinkingLevel = args[1];
      await client.request(`/sessions/${encodeURIComponent(ctx.getSessionId())}/config`, changes);
      stdout.write(s.green(`Switched model to ${modelRef.provider}/${modelRef.id}${args[1] ? ` (thinking: ${args[1]})` : ""}\n`));
      return "ok";
    }
    if (cmd === "/sessions") {
      const res = await client.request("/sessions");
      const sessions: any[] = res?.sessions ?? [];
      for (const item of sessions) {
        const active = item.sessionId === ctx.getSessionId() ? s.green("* ") : "  ";
        const snippet = item.summary?.firstMessage ? ` — ${item.summary.firstMessage.slice(0, 60)}` : "";
        stdout.write(`${active}${s.cyan(item.sessionId)} ${s.dim(`(${item.summary?.messageCount ?? 0} msgs)`)}${snippet}\n`);
      }
      return "ok";
    }
    if (cmd === "/use") {
      if (!args[0]) {
        stdout.write(s.yellow("Usage: /use <sessionId>\n"));
        return "ok";
      }
      await client.request(`/sessions/${encodeURIComponent(args[0])}/state`);
      ctx.switchSession(args[0]);
      stdout.write(s.green(`Switched to session ${args[0]}\n`));
      return "ok";
    }
    if (cmd === "/new") {
      const created = await client.request("/sessions", { config: {} });
      ctx.switchSession(created.sessionId);
      stdout.write(s.green(`Created and switched to session ${created.sessionId}\n`));
      return "ok";
    }
    if (cmd === "/abort") {
      await client.request(`/sessions/${encodeURIComponent(ctx.getSessionId())}/abort`, {});
      stdout.write(s.yellow("Aborted active turn.\n"));
      return "ok";
    }
    if (cmd === "/clear") {
      await client.request(`/sessions/${encodeURIComponent(ctx.getSessionId())}/clear-queue`, { operationId: randomUUID() });
      stdout.write(s.yellow("Cleared queued messages.\n"));
      return "ok";
    }
    if (cmd === "/steer") {
      const text = line.slice("/steer".length).trim();
      if (!text) {
        stdout.write(s.yellow("Usage: /steer <message>\n"));
        return "ok";
      }
      await client.request(`/sessions/${encodeURIComponent(ctx.getSessionId())}/input`, {
        text,
        operationId: randomUUID(),
        lane: "steer",
      });
      stdout.write(s.cyan("[steering message queued]\n"));
      return "ok";
    }
    stdout.write(s.yellow(`Unknown command: ${cmd}. Type /help for available commands.\n`));
  } catch (error) {
    stdout.write(s.red(`[command error] ${error instanceof Error ? error.message : String(error)}\n`));
  }
  return "ok";
}
