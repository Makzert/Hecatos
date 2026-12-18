import { randomUUID } from "node:crypto";
import type { BrainClient } from "../brain/client.ts";
import { formatNodeActivity } from "../gateway/health.ts";
import { CLI_HELP_TEXT, parseModelRef, type CliStyle } from "./cli-args.ts";
import { formatSessionRow } from "./cli-format.ts";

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
  const parts = line.trim().split(/\s+/).filter(Boolean);
  const cmd = (parts[0] ?? "").toLowerCase();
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
      if (args.length > 0) {
        const sub = args[0].toLowerCase();
        if (sub !== "upgrade") {
          stdout.write(s.yellow("Usage: /nodes | /nodes upgrade [--dry-run] [--force] [--stop-on-error] (--all | <node>...)\n"));
          return "ok";
        }
        let all = false;
        let force = false;
        let dryRun = false;
        let stopOnError = false;
        const targetNames: string[] = [];
        for (const arg of args.slice(1)) {
          if (arg === "--all") all = true;
          else if (arg === "--force") force = true;
          else if (arg === "--dry-run") dryRun = true;
          else if (arg === "--stop-on-error") stopOnError = true;
          else if (arg.startsWith("-")) {
            stdout.write(s.red(`Unknown flag "${arg}". Usage: /nodes upgrade [--dry-run] [--force] [--stop-on-error] (--all | <node>...)\n`));
            return "ok";
          } else {
            targetNames.push(arg);
          }
        }
        if ((all && targetNames.length > 0) || (!all && targetNames.length === 0)) {
          stdout.write(s.yellow("Usage: /nodes upgrade [--dry-run] [--force] [--stop-on-error] (--all | <node>...)\n"));
          return "ok";
        }
        const res = await client.request(
          "/nodes/upgrade",
          {
            ...(all ? { all: true } : { nodes: targetNames }),
            ...(force ? { force: true } : {}),
            ...(dryRun ? { dryRun: true } : {}),
            ...(stopOnError ? { stopOnError: true } : {}),
          },
          undefined,
          600_000,
        );
        const results: any[] = res?.results ?? [];
        for (const r of results) {
          if (r.status === "upgraded") {
            stdout.write(`${s.green("✓")} ${s.bold(r.node)} — upgraded ${r.previousVersion ?? "?"} → ${r.version ?? "?"}\n`);
          } else if (r.status === "would_upgrade") {
            stdout.write(`${s.cyan("→")} ${s.bold(r.node)} — would upgrade ${r.previousVersion ?? "?"}${r.targetVersion ? ` → ${r.targetVersion}` : ""}\n`);
          } else if (r.status === "up_to_date") {
            stdout.write(`${s.green("●")} ${s.bold(r.node)} — up-to-date (v${r.version ?? "?"})\n`);
          } else if (r.status === "failed" || r.status === "offline" || r.status === "no_local_binary" || r.status === "unsupported_platform" || (!dryRun && (r.status === "blocked_allowlist" || r.status === "blocked_missing_signature"))) {
            stdout.write(`${s.red("✗")} ${s.bold(r.node)} — ${r.status}: ${r.error ?? r.reason ?? "failed"}\n`);
          } else {
            stdout.write(`${s.yellow("−")} ${s.bold(r.node)} — ${r.status}: ${r.reason ?? ""}\n`);
          }
        }
        const sum = res?.summary ?? {};
        if (dryRun) {
          stdout.write(
            s.dim(
              `Dry-run summary: ${sum.wouldUpgrade ?? 0} would upgrade, ${sum.upToDate ?? 0} up-to-date, ${sum.skipped ?? 0} skipped, ${sum.failed ?? 0} failed\n`,
            ),
          );
        } else {
          stdout.write(
            s.dim(
              `Upgrade summary: ${sum.upgraded ?? 0} upgraded, ${sum.upToDate ?? 0} up-to-date, ${sum.skipped ?? 0} skipped, ${sum.failed ?? 0} failed\n`,
            ),
          );
        }
        return "ok";
      }
      const res = await client.request("/nodes?probe=1");
      const nodes: any[] = res?.nodes ?? [];
      if (nodes.length === 0) {
        stdout.write(s.dim("No nodes configured. Use /onboard invite to add a node.\n"));
        return "ok";
      }
      const rel = res?.controllerRelease;
      if (rel) {
        const verLabel = rel.version
          ? `v${rel.version}${rel.buildSeq ? ` #${rel.buildSeq}` : ""}`
          : rel.manifestStatus === "invalid"
            ? `manifest invalid (${rel.manifestError ?? "parse error"})`
            : `manifest ${rel.manifestStatus}`;
        const notes: string[] = [];
        if (rel.version && rel.manifestStatus === "stale") notes.push("manifest stale");
        if (rel.localBuildStale) notes.push("local source newer than binaries — run bash node-agent/build-all.sh");
        const noteText = notes.length > 0 ? ` ${s.yellow(`(${notes.join("; ")})`)}` : "";
        stdout.write(`${s.dim(`Controller release: ${verLabel}`)}${noteText}\n`);
      }
      for (const n of nodes) {
        if (n.online) {
          const h = n.health ?? {};
          const vs = n.versionStatus;
          const seqPart = typeof h.buildSeq === "number" && h.buildSeq > 0 ? ` #${h.buildSeq}` : "";
          let badge = "";
          if (vs) {
            if (vs.state === "up_to_date") badge = ` ${s.green("[up-to-date]")}`;
            else if (vs.state === "outdated") badge = ` ${s.yellow(`[outdated${vs.targetVersion ? ` → v${vs.targetVersion}` : ""}]`)}`;
            else if (vs.state === "rebuild_required") badge = ` ${s.yellow("[rebuild local binary]")}`;
            else if (vs.state === "ahead_of_controller") badge = ` ${s.cyan("[ahead]")}`;
            else if (vs.state === "no_local_binary") badge = ` ${s.yellow("[no local binary]")}`;
            else badge = ` ${s.dim("[unknown]")}`;
          }
          stdout.write(
            `${s.green("●")} ${s.bold(n.name)} — ${h.hostname ?? "?"} (${h.os ?? "?"}/${h.arch ?? "?"}, v${h.version ?? "?"}${seqPart})${badge} ${s.dim(n.url)}\n`,
          );
          if (vs && Array.isArray(vs.missingCapabilities) && vs.missingCapabilities.length > 0) {
            stdout.write(s.dim(`    missing ${vs.missingCapabilities.length} cap(s): ${vs.missingCapabilities.slice(0, 5).join(", ")}${vs.missingCapabilities.length > 5 ? ", …" : ""}\n`));
          }
          const activity = formatNodeActivity(h, { onlyWhenActive: true, sanitize: true });
          if (activity) {
            stdout.write(s.dim(`    activity: ${activity}\n`));
          }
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
      const sessions: any[] = Array.isArray(res?.sessions) ? res.sessions : [];
      if (sessions.length === 0) {
        stdout.write(s.dim("No sessions yet. Type a message or /new to start.\n"));
        return "ok";
      }
      for (const item of sessions) {
        stdout.write(formatSessionRow(item, ctx.getSessionId(), s));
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
    if (cmd === "/compact") {
      const trimmed = line.trim();
      const instructions = trimmed.slice(cmd.length).trim();
      const body = instructions ? { instructions } : {};
      const res = await client.request(
        `/sessions/${encodeURIComponent(ctx.getSessionId())}/compact`,
        body,
        undefined,
        50_000,
      );
      if (res?.compacted) {
        const count = typeof res.prunedMessages === "number" ? res.prunedMessages : 0;
        stdout.write(s.green(`Compacted ${count} earlier message${count === 1 ? "" : "s"}.\n`));
      } else {
        const reason = typeof res?.reason === "string" ? ` (${res.reason})` : "";
        stdout.write(s.dim(`Nothing to compact yet${reason}.\n`));
      }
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
