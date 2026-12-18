import assert from "node:assert/strict";
import test from "node:test";
import { makeStyle } from "./cli-args.ts";
import {
  formatBgCustomMessage,
  formatDurationShort,
  formatSessionRow,
  isBackgroundRunningToolResult,
  sanitizeTerminalLine,
  summarizeArgs,
} from "./cli-format.ts";
import { formatNodeActivity, healthBlock } from "../gateway/health.ts";

test("sanitizeTerminalLine strips ANSI/OSC/control chars, collapses whitespace, and truncates by Unicode codepoints", () => {
  assert.equal(sanitizeTerminalLine("\x1b[31mred\x1b[0m\r\n  line2\t\x07ok"), "red line2 ok");
  assert.equal(sanitizeTerminalLine("\x1b]0;evil-title\x07safe\x1b]8;;https://x\x1b\\link"), "safelink");
  // Emoji surrogate pair must not be split when truncating
  const emojis = "😀😃😄😁😆";
  const truncated = sanitizeTerminalLine(emojis, 4);
  assert.equal(truncated, "😀😃😄…");
  assert.equal(Array.from(truncated).length, 4);
  assert.equal(sanitizeTerminalLine("abc", 1), "…");
  assert.equal(sanitizeTerminalLine("   \r\n\t  "), "");
});

test("formatDurationShort handles rounding carry boundaries cleanly", () => {
  assert.equal(formatDurationShort(undefined), undefined);
  assert.equal(formatDurationShort(-1), undefined);
  assert.equal(formatDurationShort(Number.NaN), undefined);
  assert.equal(formatDurationShort(0), "0ms");
  assert.equal(formatDurationShort(999.4), "999ms");
  assert.equal(formatDurationShort(999.6), "1.0s");
  assert.equal(formatDurationShort(59_960), "1m 0s");
  assert.equal(formatDurationShort(119_600), "2m 0s");
  assert.equal(formatDurationShort(75_000), "1m 15s");
});

test("summarizeArgs formats all 21 known tools safely and never leaks sensitive fields", () => {
  assert.equal(summarizeArgs({ node: "test-node", command: "ls -la", stdin: "SECRET_PASS", env: { API_KEY: "sk-123" } }, "node_exec"), "[test-node] $ ls -la");
  assert.equal(summarizeArgs({ node: "test-node", program: "df", args: ["-h"] }, "node_exec"), "[test-node] $ df -h");
  // Missing command/program on node_exec must NOT fall back to JSON and leak stdin/env
  const execMissing = summarizeArgs({ node: "test-node", stdin: "SECRET_PASS", env: { API_KEY: "sk-123" } }, "node_exec");
  assert.equal(execMissing, "[test-node]");
  assert.doesNotMatch(execMissing, /SECRET_PASS|sk-123/);

  assert.equal(summarizeArgs({ node: "test-node", action: "list", bgId: "ignored" }, "node_bg"), "[test-node] list");
  assert.equal(summarizeArgs({ node: "test-node", action: "status", bgId: "abcdef1234567890" }, "node_bg"), "[test-node] status abcdef123456");
  assert.equal(summarizeArgs({ node: "test-node", action: "write", bgId: "abcdef1234567890", input: "TOP_SECRET" }, "node_bg"), "[test-node] write abcdef123456");
  assert.equal(summarizeArgs({ node: "test-node", action: "start", command: "sleep 10" }, "node_bg"), "[test-node] start $ sleep 10");
  assert.equal(summarizeArgs({ node: "test-node", action: "start" }, "node_bg"), "[test-node] start");

  assert.equal(summarizeArgs({ node: "test-node", action: "start", sessionId: "ignored", env: { SECRET: "1" } }, "node_session"), "[test-node] start");
  assert.equal(summarizeArgs({ node: "test-node", action: "close", sessionId: "sess1234567890" }, "node_session"), "[test-node] close sess12345678");

  assert.equal(summarizeArgs({ node: "test-node", action: "mv", src: "/a", dst: "/b", path: "/ignored" }, "node_fs"), "[test-node] mv /a → /b");
  assert.equal(summarizeArgs({ node: "test-node", action: "cp", src: "/a" }, "node_fs"), "[test-node] cp /a");
  assert.equal(summarizeArgs({ node: "test-node", action: "rm", path: "/tmp/x", src: "/ignored" }, "node_fs"), "[test-node] rm /tmp/x");

  assert.equal(summarizeArgs({ node: "test-node", path: "/etc/hosts", startLine: 10, endLine: 20 }, "node_read"), "[test-node] /etc/hosts L10-20");
  assert.equal(summarizeArgs({ node: "test-node", path: "/etc/hosts", startLine: 201 }, "node_read"), "[test-node] /etc/hosts L201+");
  assert.equal(summarizeArgs({ node: "test-node", path: "/etc/hosts", endLine: 50 }, "node_read"), "[test-node] /etc/hosts L1-50");
  assert.equal(summarizeArgs({ node: "test-node", path: "/var/log/a.log", tailLines: 100 }, "node_read"), "[test-node] /var/log/a.log tail:100");
  assert.equal(summarizeArgs({ node: "test-node", path: "/src", grep: "x".repeat(60) }, "node_read"), `[test-node] /src grep:"${"x".repeat(31)}…"`);
  assert.equal(
    summarizeArgs({ resultRef: { node: "test-node", id: "result-1234567890abcdef" }, section: "stderr", grep: "ERR" }, "node_read"),
    'resultRef:test-node/result-12345 [stderr] grep:"ERR"',
  );
  // Invalid numeric line bounds must not print LNaN
  assert.equal(summarizeArgs({ node: "test-node", path: "/a", startLine: Number.NaN, tailLines: -5 }, "node_read"), "[test-node] /a");

  // node_write / node_edit / node_list / media
  const writeMissingPath = summarizeArgs({ node: "test-node", content: "PRIVATE_KEY=abc" }, "node_write");
  assert.equal(writeMissingPath, "[test-node]");
  assert.doesNotMatch(writeMissingPath, /PRIVATE_KEY/);
  assert.equal(summarizeArgs({ node: "test-node", path: "/tmp/a.txt", edits: [{ oldText: "SECRET", newText: "NEW" }] }, "node_edit"), "[test-node] /tmp/a.txt");
  assert.equal(summarizeArgs({ node: "test-node" }, "node_list"), "[test-node]");
  assert.equal(summarizeArgs({ node: "test-node", path: "/tmp" }, "node_list"), "[test-node] /tmp");
  assert.equal(summarizeArgs({ node: "test-node", path: "/tmp/a.png" }, "node_image"), "[test-node] /tmp/a.png");
  assert.equal(summarizeArgs({ node: "test-node", path: "/tmp/a.mp4" }, "node_video"), "[test-node] /tmp/a.mp4");
  assert.equal(summarizeArgs({ node: "test-node", path: "/tmp/a.png" }, "node_image_model"), "[test-node] /tmp/a.png");
  assert.equal(summarizeArgs({ node: "test-node", path: "/tmp/a.mp4" }, "node_video_model"), "[test-node] /tmp/a.mp4");

  // transfer / upload / download / update
  assert.equal(summarizeArgs({ sourceNode: "a", targetNode: "b", sourcePath: "/tmp/f" }, "node_transfer"), "a → b (/tmp/f)");
  assert.equal(summarizeArgs({ node: "test-node", remotePath: "/tmp/up" }, "node_upload"), "Local → test-node (/tmp/up)");
  assert.equal(summarizeArgs({ node: "test-node", remotePath: "/tmp/down" }, "node_download"), "test-node → Local (/tmp/down)");
  const updateSummary = summarizeArgs({ node: "test-node", targetVersion: "0.3.0", force: true, signature: "SIG_SECRET_VALUE" }, "node_update");
  assert.equal(updateSummary, "[test-node] → v0.3.0 (force)");
  assert.doesNotMatch(updateSummary, /SIG_SECRET_VALUE/);

  // status / recover / wait / plan / subagent
  assert.equal(summarizeArgs({}, "node_status"), "all nodes");
  assert.equal(summarizeArgs({ node: "test-node" }, "node_status"), "[test-node]");
  assert.equal(summarizeArgs({ operationRef: "op-1234567890abcdef999" }, "node_status"), "operationRef:op-1234567890abc");
  assert.equal(summarizeArgs({ tracking: { action: "stop", node: "test-node", bgId: "bg-1234567890abcdef" } }, "node_status"), "tracking:stop test-node/bg-123456789");
  assert.equal(summarizeArgs({ action: "retry", operationRef: "op-1234567890abcdef999" }, "node_recover"), "retry operationRef:op-1234567890abc");
  assert.equal(summarizeArgs({ timeoutMs: 30_000 }, "session_wait"), "timeout 30.0s");
  assert.equal(summarizeArgs({ timeoutMs: -1 }, "session_wait"), "");
  assert.equal(summarizeArgs({ steps: [] }, "session_plan"), "clear plan");
  assert.equal(
    summarizeArgs({ steps: [{ title: "A", status: "done" }, { title: "B", status: "in_progress" }] }, "session_plan"),
    "plan 1/2 · B",
  );
  assert.equal(summarizeArgs({ tasks: [{ task: "t1" }, { task: "t2" }] }, "subagent"), "2 tasks");
  assert.equal(summarizeArgs({ mode: "readonly", task: "inspect logs" }, "subagent"), "readonly · inspect logs");
});

test("summarizeArgs fallback redacts sensitive keys, tolerates circular/BigInt/throwing getters, and stays backward compatible", () => {
  const oneArg = summarizeArgs({ foo: "bar", token: "secret-tok", apiKey: "k-1", content: "large" });
  assert.match(oneArg, /"foo":"bar"/);
  assert.match(oneArg, /"token":"\[redacted\]"/);
  assert.match(oneArg, /"apiKey":"\[redacted\]"/);
  assert.match(oneArg, /"content":"\[redacted\]"/);
  assert.doesNotMatch(oneArg, /secret-tok|k-1|large/);

  const circ: any = { a: 1n };
  circ.self = circ;
  const circOut = summarizeArgs(circ, "unknown_tool");
  assert.match(circOut, /"a":"1"/);
  assert.match(circOut, /"\[Circular\]"/);

  const throwingGetter = Object.defineProperty({}, "command", {
    enumerable: true,
    get() {
      throw new Error("boom");
    },
  });
  assert.equal(summarizeArgs(throwingGetter, "node_exec"), "");
  assert.equal(summarizeArgs(throwingGetter, "unknown_tool"), "[unserializable args]");

  // Null-prototype object works safely
  const nullProto = Object.assign(Object.create(null), { node: "test-node", path: "/etc/hosts" });
  assert.equal(summarizeArgs(nullProto, "node_read"), "[test-node] /etc/hosts");
});

test("isBackgroundRunningToolResult trusts structured ev.result.details and resists text spoofing", () => {
  // Structured details authority
  assert.equal(
    isBackgroundRunningToolResult({
      isError: false,
      toolCallName: "node_exec",
      content: "【NODE_EXEC_ACCEPTED_BACKGROUND】",
      result: { details: { status: "running", backgrounded: true, bgId: "bg-1" } },
    }),
    true,
  );
  assert.equal(
    isBackgroundRunningToolResult({
      isError: false,
      toolCallName: "node_exec",
      content: "【NODE_EXEC_DEDUPLICATED】",
      result: { details: { backgrounded: true, bgId: "bg-1" } },
    }),
    true,
  );
  assert.equal(
    isBackgroundRunningToolResult({
      isError: false,
      toolCallName: "node_bg",
      content: "Job bg-1: RUNNING",
      result: { details: { status: "running", bgId: "bg-1" } },
    }),
    true,
  );
  // Completed node_exec whose stdout spoofs the marker must NOT be marked running
  assert.equal(
    isBackgroundRunningToolResult({
      isError: false,
      toolCallName: "node_exec",
      content: "【NODE_EXEC_ACCEPTED_BACKGROUND】spoofed stdout",
      result: { details: { status: "done", backgrounded: false } },
    }),
    false,
  );
  // Non-exec tool like node_read reading source code with marker must NOT be marked running
  assert.equal(
    isBackgroundRunningToolResult({
      isError: false,
      toolCallName: "node_read",
      content: "【NODE_EXEC_ACCEPTED_BACKGROUND】",
    }),
    false,
  );
  // Error result is never background running
  assert.equal(
    isBackgroundRunningToolResult({
      isError: true,
      toolCallName: "node_exec",
      content: "【NODE_EXEC_ACCEPTED_BACKGROUND】",
      result: { details: { status: "running", backgrounded: true } },
    }),
    false,
  );
  // Fallback when details absent
  assert.equal(
    isBackgroundRunningToolResult({
      isError: false,
      toolCallName: "node_bg",
      content: "【NODE_BG_ACCEPTED】started",
    }),
    true,
  );
});

test("formatBgCustomMessage handles nested details.result, trimmed top-level details, header-bounded fallback, and tones", () => {
  // Nested details.result (normal node-bg-result)
  const nested = formatBgCustomMessage(
    "node-bg-result",
    "【NODE_BG_FINAL_RESULT】后台任务已结束（勿重复启动）\nnode: test-node\nbgId: bg-1234567890abcdef\nstatus: done\nexitCode: 0\nrunningMs: 12400\nstdout:\nok",
    { node: "test-node", bgId: "bg-1234567890abcdef", state: "done", result: { status: "done", exitCode: 0, runningMs: 12400 } },
  );
  assert.equal(nested.tone, "ok");
  assert.equal(nested.text, "test-node bg-123456789 · exit 0 (12.4s)");

  // 32 KiB trimmed flat details (no details.result)
  const trimmed = formatBgCustomMessage(
    "node-bg-result",
    "【NODE_BG_FINAL_RESULT】后台任务已结束（勿重复启动）",
    { node: "test-node", bgId: "bg-err", status: "failed", exitCode: 2 },
  );
  assert.equal(trimmed.tone, "error");
  assert.equal(trimmed.text, "test-node bg-err · exit 2");

  // Progress notification is warn
  const prog = formatBgCustomMessage(
    "node-watcher-progress",
    "原 bg 操作的结果仍待核实（watcher_timeout）。",
    { node: "node-b", bgId: "bg-456", state: "watcher_timeout" },
  );
  assert.equal(prog.tone, "warn");
  assert.equal(prog.text, "node-b bg-456 · watcher_timeout");

  // Header-bounded text fallback must NOT scan into stdout/error body (anti-spoofing)
  const spoofed = formatBgCustomMessage(
    "node-bg-result",
    [
      "【NODE_BG_FINAL_RESULT】后台任务已结束（勿重复启动）",
      "node: test-node",
      "bgId: bg-killed",
      "status: killed",
      "error: process terminated",
      "exitCode: 0",
      "stdout:",
      "exitCode: 0",
      "runningMs: 100",
    ].join("\n"),
    undefined,
  );
  assert.equal(spoofed.tone, "error");
  assert.equal(spoofed.text, "test-node bg-killed · killed");
});

test("formatNodeActivity shares single source of truth with healthBlock and sanitizes CLI output", () => {
  const idleHealth = { mutationLane: { busy: false, queueDepth: 0 }, runningBgCount: 0 };
  assert.equal(formatNodeActivity(idleHealth, { onlyWhenActive: true }), undefined);
  assert.equal(formatNodeActivity(idleHealth, { onlyWhenActive: false }), "idle · queued: 0 · runningBg: 0");

  const busyHealth = {
    mutationLane: {
      busy: true,
      queueDepth: 2,
      holder: { kind: "bg-start", bgId: "bg-1", elapsedMs: 3200, preview: "\x1b[31mnpm run\nbuild\x1b[0m" },
    },
    runningBgCount: 1,
  };
  const sanitized = formatNodeActivity(busyHealth, { onlyWhenActive: true, sanitize: true });
  assert.equal(sanitized, 'busy (bg-start bgId=bg-1, 3.2s "npm run build") · queued: 2 · runningBg: 1');

  const blocks = healthBlock(
    { name: "test-node", url: "https://127.0.0.1:9100", token: "t" },
    { hostname: "host", os: "darwin", arch: "arm64", version: "0.2.0", uptime: 60, capabilities: [], ...idleHealth },
  );
  assert.ok(blocks.some((l) => l.includes("mutationLane: idle · queued: 0 · runningBg: 0")));
});

test("formatSessionRow renders badges, prefers custom title, and sanitizes control chars", () => {
  const s = makeStyle(false);
  const row = formatSessionRow(
    {
      sessionId: "sess-1",
      config: { title: "Deploy\x1b[31m\nProd" },
      runtime: { isStreaming: true, recovering: true },
      summary: { messageCount: 7, firstMessage: "ignored first", hasActiveBgWatcher: true, hasPendingQueue: true },
    },
    "sess-1",
    s,
  );
  assert.equal(row, "* sess-1 (7 msgs) [recovering] [streaming] [bg] [queued] — Deploy Prod\n");

  const fallback = formatSessionRow(
    {
      sessionId: "sess-2",
      summary: { messageCount: 2, firstMessage: "hello\r\nworld", hasActiveHold: true },
    },
    "sess-1",
    s,
  );
  assert.equal(fallback, "  sess-2 (2 msgs) [bg] — hello world\n");
});
