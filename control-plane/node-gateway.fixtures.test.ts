// node-gateway.fixtures.test.ts — 两端互认契约 fixture 机制的 TS（消费端）半边，
// 规范见 ../contracts/README.md。producer = go 单向权威：fixture payload 由
// node-agent 构造函数生成；本文件把快照喂给 Gateway 的真实消费函数
// （bgStatusToExecResult / formatBgWatcherMessage），并用与 Go 侧 checkDotPath 同构的 walker 校验
// expectedParsedKeys。所有路径经由 import.meta.dirname 拼接。
//
// 平台注记：fixture 自带 payload.os 字段，两平台 health 能力串镜像断言在任意
// 主机上都能完整执行，因此本文件不注册额外的 test 级 skip（保持既有
// npm test 的 2 skipped 计数不变）。

import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { bgStatusToExecResult, formatBgWatcherMessage } from "./node-gateway.ts";
import { CURRENT_NODE_CAPABILITIES } from "./gateway/agent-release.ts";
import {
  requireFileMetadataCapabilities,
  requireTransferCapabilities,
  TRANSFER_REQUIRED_BASE_CAPABILITIES,
} from "./gateway/capabilities.ts";
import { isDeterministicQueueReject, NodeHttpError, nodeFailureKind } from "./gateway/node-client.ts";
import { resultMetadata, unwrapNodeReplay } from "./gateway/result-envelope.ts";

const FIXTURES_DIR = join(import.meta.dirname, "..", "contracts", "fixtures");

type FixtureIndex = {
  schemaVersion: number;
  producer: string;
  cases: Array<{ id: string; file: string; kind: string; endpoint: string; httpStatus: number }>;
};

type ContractFixture = {
  meta: {
    schemaVersion: number;
    kind: string;
    endpoint: string;
    httpStatus: number;
    id: string;
    description: string;
    producer: string;
    consumers: string[];
    generatedFrom: { file: string; symbol: string; commit: string };
    volatileNote: string;
  };
  request?: unknown;
  expectedParsedKeys: Record<string, string>;
  assert?: { goProbe?: string; tsAssert?: string };
  payload: Record<string, any>;
};

async function loadJson(rel: string): Promise<any> {
  return JSON.parse(await readFile(join(FIXTURES_DIR, rel), "utf8"));
}

async function loadIndexAndFixtures(): Promise<{ index: FixtureIndex; fixtures: Map<string, ContractFixture> }> {
  const index: FixtureIndex = await loadJson("index.json");
  const fixtures = new Map<string, ContractFixture>();
  for (const entry of index.cases) fixtures.set(entry.file, await loadJson(entry.file));
  return { index, fixtures };
}

async function fixturesOnDisk(): Promise<string[]> {
  const files: string[] = [];
  async function walk(dir: string): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.name.endsWith(".json")) files.push(path);
    }
  }
  await walk(FIXTURES_DIR);
  return files
    .map((path) => path.replaceAll("\\", "/").slice(FIXTURES_DIR.replaceAll("\\", "/").length + 1))
    .filter((rel) => rel !== "index.json");
}

// ---- dot-path walker（与 node-agent/contract_fixtures_test.go 同构）----

function lookupDotPath(doc: any, path: string): { found: boolean; value?: any } {
  let cur: any = doc;
  for (const seg of path.split(".")) {
    if (Array.isArray(cur)) {
      // Isomorphic with the Go walker's strconv.Atoi semantics: only plain
      // decimal digits are indices. Number("") is 0 and Number("1e2") is an
      // integer, so without this guard bogus segments could index arrays.
      if (!/^\d+$/.test(seg)) return { found: false };
      const idx = Number(seg);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return { found: false };
      cur = cur[idx];
    } else if (cur !== null && typeof cur === "object") {
      // hasOwnProperty instead of `in`: `in` also matches Object.prototype
      // keys ("toString"), which are never fixture keys.
      if (!Object.prototype.hasOwnProperty.call(cur, seg)) return { found: false };
      cur = cur[seg];
    } else {
      return { found: false };
    }
  }
  return { found: true, value: cur };
}

function checkDotPath(file: string, doc: any, path: string, rule: string): void {
  const { found, value } = lookupDotPath(doc, path);
  assert.ok(found, `${file}: dot path ${path} missing`);
  if (rule === "exists") return;
  if (rule.startsWith("=")) {
    assert.deepStrictEqual(value, JSON.parse(rule.slice(1)), `${file}: ${path} != literal ${rule}`);
    return;
  }
  const badType = () => assert.fail(`${file}: ${path} = ${JSON.stringify(value)}, want ${rule}`);
  switch (rule) {
    case "string":
      if (typeof value !== "string") badType();
      break;
    case "number":
      if (typeof value !== "number") badType();
      break;
    case "integer":
      if (!Number.isInteger(value)) badType();
      break;
    case "boolean":
      if (typeof value !== "boolean") badType();
      break;
    case "array":
      if (!Array.isArray(value)) badType();
      break;
    case "object":
      if (value === null || typeof value !== "object" || Array.isArray(value)) badType();
      break;
    case "null":
      if (value !== null) badType();
      break;
    default:
      assert.fail(`${file}: ${path}: unknown rule ${rule}`);
  }
}

// ------------------------------------------------------------------ tests

test("fixture manifest matches disk in both directions", async () => {
  const index: FixtureIndex = await loadJson("index.json");
  assert.equal(index.schemaVersion, 1);
  assert.equal(index.producer, "go");
  assert.ok(index.cases.length > 0);
  const listed = index.cases.map((c) => c.file);
  const disk = await fixturesOnDisk();
  for (const file of listed) assert.ok(disk.includes(file), `index lists missing file ${file}`);
  for (const file of disk) assert.ok(listed.includes(file), `orphan fixture on disk: ${file}`);
  const commitRe = /^[0-9a-f]{7,40}$/;
  for (const c of index.cases) {
    const fixture: ContractFixture = await loadJson(c.file);
    assert.equal(fixture.meta.id, c.id, c.file);
    assert.equal(fixture.meta.kind, c.kind, c.file);
    assert.equal(fixture.meta.endpoint, c.endpoint, c.file);
    assert.equal(fixture.meta.httpStatus, c.httpStatus, c.file);
    assert.equal(fixture.meta.producer, "go", c.file);
    assert.equal(fixture.meta.schemaVersion, 1, c.file);
    assert.ok(fixture.meta.description.length > 0 && fixture.meta.volatileNote.length > 0, c.file);
    assert.ok(fixture.meta.consumers.length > 0, c.file);
    assert.ok(fixture.meta.generatedFrom.file.length > 0 && fixture.meta.generatedFrom.symbol.length > 0, c.file);
    assert.match(fixture.meta.generatedFrom.commit, commitRe, c.file);
  }
});

test("fixture payloads satisfy expectedParsedKeys dot-path rules", async () => {
  const { index, fixtures } = await loadIndexAndFixtures();
  for (const c of index.cases) {
    const fixture = fixtures.get(c.file)!;
    assert.ok(typeof fixture.payload === "object" && Object.keys(fixture.payload).length > 0, `${c.file}: payload`);
    const rules = Object.entries(fixture.expectedParsedKeys ?? {});
    assert.ok(rules.length > 0, `${c.file}: expectedParsedKeys must not be empty`);
    for (const [path, rule] of rules) checkDotPath(c.file, fixture, path, rule);
  }
});

test("bg/status terminal snapshot projects through bgStatusToExecResult and renders via formatBgWatcherMessage", async () => {
  const bg = (await loadJson("bg-status/terminal-done-truncated-tail.json")).payload as Record<string, any>;
  const projection = bgStatusToExecResult(bg);
  assert.equal(projection.exitCode, 0);
  assert.equal(projection.timedOut, false);
  assert.equal(projection.reason, "done");
  assert.equal(projection.stdout, bg.stdout);
  assert.equal(projection.stderr, bg.stderr);
  // stdoutBytes(20000) > byteLength(stdout tail) → the tail-truncation contract.
  assert.equal(projection.tailTruncated, true);
  assert.equal(projection.truncated, true);

  const message = formatBgWatcherMessage({
    key: "fixture",
    node: "fixture-node",
    bgId: bg.bgId,
    commandId: bg.commandId,
    commandSessionId: bg.commandSessionId,
    executionStreamId: "pi-stream-hecatos",
    commandSeq: 1,
    command: bg.command,
    startedAt: 0,
    deadlineAt: 0,
    state: "done",
    notified: false,
    unchangedPolls: 0,
    failureCount: 0,
    nextDelayMs: 0,
    result: {
      status: bg.status,
      exitCode: bg.exitCode,
      runningMs: bg.runningMs,
      stdout: bg.stdout,
      stdoutHead: bg.stdoutHead,
      stderr: bg.stderr,
      stdoutBytes: bg.stdoutBytes,
      stderrBytes: bg.stderrBytes,
      stdoutTextBytes: bg.stdoutTextBytes,
      stderrTextBytes: bg.stderrTextBytes,
      outputTruncated: true,
      tailTruncated: true,
    },
  } as any);
  assert.match(message, /【NODE_BG_FINAL_RESULT】后台任务已结束（勿重复启动）/);
  assert.ok(message.includes(`bgId: ${bg.bgId}`));
  assert.ok(message.includes("status: done"));
  assert.ok(message.includes("exitCode: 0"));
  assert.ok(message.includes("outputTruncated: true (head+tail preview)"));
  assert.ok(message.includes(bg.stdoutHead.trim()));
  assert.ok(message.includes(bg.stdout.trim()));
});

test("health capability strings mirror the require*Capabilities requirements", async () => {
  const linux = (await loadJson("health/capabilities-linux-full.json")).payload as Record<string, any>;
  const windows = (await loadJson("health/capabilities-windows-ads.json")).payload as Record<string, any>;
  for (const fixture of [linux, windows]) {
    const caps: string[] = fixture.capabilities;
    // Mirror the exact requirement assembly in requireFileMetadataCapabilities /
    // requireTransferCapabilities: the xattr-vs-ads choice keys off health.os.
    const metadataCap = fixture.os === "windows" ? "ads-preserve-v1" : "xattr-preserve-v1";
    const fileMetadataRequired = ["acl-preserve-v1", metadataCap];
    const transferRequired = [...TRANSFER_REQUIRED_BASE_CAPABILITIES, metadataCap];
    const extraNodeCapabilities = ["mutation-queue-v1", "exec-argv-v1"];
    for (const required of [...fileMetadataRequired, ...transferRequired, ...extraNodeCapabilities]) {
      assert.ok(caps.includes(required), `${fixture.os} fixture missing ${required}`);
    }
    assert.equal(typeof fixture.journalEpoch, "string", `${fixture.os} fixture missing journalEpoch`);
    assert.equal(typeof fixture.mutationLane, "object", `${fixture.os} fixture missing mutationLane`);
    assert.equal(typeof fixture.runningBgCount, "number", `${fixture.os} fixture missing runningBgCount`);
    assert.ok(Array.isArray(fixture.runningBgJobs), `${fixture.os} fixture missing runningBgJobs`);
  }
  assert.ok(linux.capabilities.includes("xattr-preserve-v1"));
  assert.ok(!linux.capabilities.includes("ads-preserve-v1"));
  assert.ok(windows.capabilities.includes("ads-preserve-v1"));
  assert.ok(!windows.capabilities.includes("xattr-preserve-v1"));
});

test("command-status records satisfy the gateway-facing interface shape", async () => {
  const files = [
    "command-status/succeeded-exec-at-most-once.json",
    "command-status/unknown-idempotent-mutation-after-crash.json",
  ];
  for (const file of files) {
    const payload = (await loadJson(file)).payload as Record<string, any>;
    for (const key of ["streamId", "commandId", "kind", "status", "requestHash", "preview"]) {
      assert.equal(typeof payload[key], "string", `${file}: ${key}`);
    }
    assert.equal(typeof payload.commandSeq, "number", `${file}: commandSeq`);
    const retry = payload.retry as Record<string, any>;
    // retryPolicyMap emits exactly these five keys.
    assert.deepEqual(Object.keys(retry).sort(), ["autoRetry", "note", "queryRecover", "reconcileAllowed", "reconcileOnly"], file);
    for (const key of ["autoRetry", "queryRecover", "reconcileAllowed", "reconcileOnly"]) {
      assert.equal(typeof retry[key], "boolean", `${file}: retry.${key}`);
    }
    assert.equal(typeof retry.note, "string", `${file}: retry.note`);
    if (typeof payload.result === "string") {
      // The gateway JSON.parses the result string (journalResult recovery path).
      assert.doesNotThrow(() => JSON.parse(payload.result), `${file}: result`);
    }
  }
  const succeeded = (await loadJson(files[0]!)).payload as Record<string, any>;
  assert.equal(succeeded.status, "succeeded");
  assert.equal(succeeded.effectiveClass, "at-most-once");
  assert.equal(succeeded.exitCode, 0);
  assert.equal(succeeded.retry.autoRetry, false);
  assert.equal(succeeded.retry.reconcileOnly, true);
  const unknown = (await loadJson(files[1]!)).payload as Record<string, any>;
  assert.equal(unknown.status, "unknown");
  assert.equal(unknown.effectiveClass, "unknown-after-crash");
  assert.equal(unknown.retry.reconcileOnly, true);
  assert.ok(!("exitCode" in unknown), "unknown record must not carry exitCode");
  assert.ok(!("result" in unknown), "unknown record must not carry result");
});

test("journal conflict 409 body carries the gateway reconciliation fields", async () => {
  const payload = (await loadJson("journal-conflict/request-hash-mismatch-409.json")).payload as Record<string, any>;
  // enqueueNodeCommand reads exactly these three fields off a 409 body.
  assert.equal(typeof payload.streamId, "string");
  for (const key of ["expectedSeq", "receivedSeq", "headSeq"]) {
    assert.ok(Number.isInteger(payload[key]), `${key} must be an integer`);
  }
  // expectedSeq is head+1. Diagnostics query a bounded window ending at
  // headSeq; expectedSeq must never be used as the historical lower bound.
  assert.equal(payload.headSeq, payload.expectedSeq - 1);
  assert.ok(!(payload.expectedSeq <= payload.headSeq));
  assert.equal(payload.requestHashMismatch, true);
  assert.equal(payload.reason, "request_hash_mismatch");
  assert.equal(typeof payload.existing.retry.note, "string");
  assert.equal(payload.existing.retry.reconcileOnly, true);
  assert.match(payload.expectedRequestHash, /^[0-9a-f]{64}$/);
  assert.match(payload.receivedRequestHash, /^[0-9a-f]{64}$/);
  assert.notEqual(payload.expectedRequestHash, payload.receivedRequestHash);
});

test("transfer resume and upload reconcile recovery bodies anchor their offsets", async () => {
  const resume = (await loadJson("transfer-resume/resumed-upload-with-ranges.json")).payload as Record<string, any>;
  assert.equal(resume.resumed, true);
  assert.equal(resume.nextOffset, resume.ranges[0].end);
  assert.equal(resume.ranges[0].start, 0);
  assert.ok(Number.isInteger(resume.receivedTotal) && Number.isInteger(resume.totalBytes));

  const lost = (await loadJson("upload-reconcile/in-flight-session-lost-409.json")).payload as Record<string, any>;
  assert.equal(lost.conflict, true);
  assert.equal(lost.reason, "in_flight_session_lost");
  assert.equal(typeof lost.message, "string");
  assert.equal(typeof lost.recover, "string");
});

test("command head and transfer upload status snapshots satisfy the gateway consumption shapes", async () => {
  // /command/head: nextNodeCommandSeq reads nextSeq + blockedBy.status and
  // reconcileStaleUpload reads blockedBy.kind/status/preview/commandId/updatedAt.
  const head = (await loadJson("command-head/blocked-by-upload.json")).payload as Record<string, any>;
  assert.ok(Number.isInteger(head.headSeq) && Number.isInteger(head.nextSeq));
  assert.equal(head.nextSeq, head.headSeq + 1, "producer allocates nextSeq = headSeq + 1");
  const blocked = head.blockedBy as Record<string, any>;
  assert.equal(blocked.kind, "upload");
  assert.equal(blocked.status, "running");
  // nextNodeCommandSeq refuses to advance exactly on these statuses.
  assert.ok(["running", "accepted", "unknown"].includes(blocked.status));
  assert.equal(typeof blocked.commandId, "string");
  assert.equal(typeof blocked.preview, "string");
  // reconcileStaleUpload's freshness gate Date.parses blocked.updatedAt.
  assert.ok(!Number.isNaN(Date.parse(blocked.updatedAt)), "blockedBy.updatedAt must parse as a date");
  // A running row is produced by markRunning(nil): no pid/finishedAt/result keys.
  for (const key of ["pid", "finishedAt", "result"]) {
    assert.ok(!(key in blocked), `blockedBy must not carry ${key}`);
  }
  assert.equal(typeof blocked.retry.note, "string");

  // /transfer/upload/status: transferParts(totalBytes, ranges) dedups the
  // received ranges, which requires sorted non-overlapping ranges and
  // nextOffset anchoring the contiguous received prefix from 0.
  const mid = (await loadJson("transfer-upload-status/mid-upload-ranges.json")).payload as Record<string, any>;
  assert.ok(Number.isInteger(mid.receivedTotal) && Number.isInteger(mid.nextOffset) && Number.isInteger(mid.totalBytes));
  const ranges = mid.ranges as Array<{ start: number; end: number }>;
  assert.ok(Array.isArray(ranges) && ranges.length >= 2, "mid-upload fixture must carry at least two ranges");
  let received = 0;
  for (let i = 0; i < ranges.length; i++) {
    assert.ok(Number.isInteger(ranges[i].start) && Number.isInteger(ranges[i].end));
    assert.ok(ranges[i].end > ranges[i].start, `ranges[${i}] must be a non-empty interval`);
    if (i > 0) assert.ok(ranges[i].start >= ranges[i - 1].end, `ranges[${i}] must not overlap its predecessor`);
    received += ranges[i].end - ranges[i].start;
  }
  assert.equal(ranges[0].start, 0);
  assert.equal(mid.nextOffset, ranges[0].end);
  assert.equal(mid.receivedTotal, received);
});

test("ordinary mutation fixtures distinguish observation and publication uncertainty", async () => {
  const observe = await loadJson("journal-observe/inflight-write-409.json");
  assert.equal(observe.meta.httpStatus, 409);
  assert.equal(observe.payload.resumed, false);
  assert.equal(observe.payload.errorCode, "command_observation_required");
  const published = await loadJson("file-publication/directory-sync-failure-500.json");
  assert.equal(published.meta.httpStatus, 500);
  assert.equal(published.payload.published, true);
  assert.equal(published.payload.status, "unknown");
});

test("fixtures exercise real gateway consumers: capabilities, unwrapNodeReplay, resultMetadata, and nodeFailureKind", async (t) => {
  // 1. Health fixtures -> real requireFileMetadataCapabilities & requireTransferCapabilities
  const linuxHealth = (await loadJson("health/capabilities-linux-full.json")).payload;
  const winHealth = (await loadJson("health/capabilities-windows-ads.json")).payload;
  for (const healthPayload of [linuxHealth, winHealth]) {
    t.mock.method(globalThis, "fetch", async () =>
      new Response(JSON.stringify(healthPayload), { status: 200, headers: { "content-type": "application/json" } }));
    const cfg = { name: `fixture-${healthPayload.os}`, url: "http://127.0.0.1:19999", token: "fixture-tok" };
    await requireFileMetadataCapabilities(cfg);
    await requireTransferCapabilities(cfg);
  }
  // Bidirectional sorted-set lock between Go health fixtures and TS CURRENT_NODE_CAPABILITIES
  // (excluding platform/config-conditional xattr/ads/pwsh/update-signature capabilities).
  const PLATFORM_CONDITIONAL_CAPS = new Set(["xattr-preserve-v1", "ads-preserve-v1", "pwsh-v1", "update-signature-v3"]);
  const expectedSorted = [...CURRENT_NODE_CAPABILITIES].sort();
  for (const healthPayload of [linuxHealth, winHealth]) {
    const fixtureCrossPlatform = (healthPayload.capabilities as string[])
      .filter((c) => !PLATFORM_CONDITIONAL_CAPS.has(c))
      .sort();
    assert.deepEqual(
      fixtureCrossPlatform,
      expectedSorted,
      `CURRENT_NODE_CAPABILITIES drifted from ${healthPayload.os} health fixture`,
    );
  }

  // 2. Journal replay fixture -> real unwrapNodeReplay & resultMetadata
  const replay = (await loadJson("journal-replay/write-finished-idempotent-200.json")).payload;
  const unwrapped = unwrapNodeReplay(replay);
  assert.equal(unwrapped.replayed, true);
  assert.equal(unwrapped.path, "/data/hand/out/fixture-replay.txt");
  assert.equal(unwrapped.bytes, 5);
  assert.equal(unwrapped.commandId, replay.commandId);
  assert.equal(unwrapped.status, "succeeded");

  // 3. Command status & bg-status fixtures -> real resultMetadata
  const cmdOk = (await loadJson("command-status/succeeded-exec-at-most-once.json")).payload;
  const cmdOkMeta = resultMetadata(cmdOk, "fixture-node");
  assert.equal(cmdOkMeta.commandId, cmdOk.commandId);
  assert.equal(cmdOkMeta.status, "succeeded");
  assert.equal(cmdOkMeta.exitCode, 0);

  const cmdUnknown = (await loadJson("command-status/unknown-idempotent-mutation-after-crash.json")).payload;
  const cmdUnknownMeta = resultMetadata(cmdUnknown, "fixture-node");
  assert.equal(cmdUnknownMeta.commandId, cmdUnknown.commandId);
  assert.equal(cmdUnknownMeta.status, "unknown");
  assert.equal("exitCode" in cmdUnknownMeta, false);

  const bg = (await loadJson("bg-status/terminal-done-truncated-tail.json")).payload;
  const bgMeta = resultMetadata(bg, "fixture-node");
  assert.equal(bgMeta.bgId, bg.bgId);
  assert.equal(bgMeta.status, "done");
  assert.equal(bgMeta.exitCode, 0);

  // 4. Error / conflict fixtures -> real NodeHttpError + nodeFailureKind + resultMetadata
  const conflict409 = await loadJson("journal-conflict/request-hash-mismatch-409.json");
  assert.equal(nodeFailureKind(new NodeHttpError("n", conflict409.meta.httpStatus, conflict409.payload)), "protocol_error");

  const lost409 = await loadJson("upload-reconcile/in-flight-session-lost-409.json");
  assert.equal(nodeFailureKind(new NodeHttpError("n", lost409.meta.httpStatus, lost409.payload)), "protocol_error");

  const observe409 = await loadJson("journal-observe/inflight-write-409.json");
  assert.equal(nodeFailureKind(new NodeHttpError("n", observe409.meta.httpStatus, observe409.payload)), "protocol_error");
  assert.equal(resultMetadata(observe409.payload, "n").errorCode, "command_observation_required");

  const pub500 = await loadJson("file-publication/directory-sync-failure-500.json");
  assert.equal(nodeFailureKind(new NodeHttpError("n", pub500.meta.httpStatus, pub500.payload)), "degraded");
  assert.equal(resultMetadata(pub500.payload, "n").status, "unknown");

  // 5. Mutation-queue 409/429 fixtures -> real NodeHttpError + isDeterministicQueueReject + nodeFailureKind
  for (const rel of [
    "mutation-queue/busy-409.json",
    "mutation-queue/draining-409.json",
    "mutation-queue/queue-full-429.json",
  ]) {
    const fx = await loadJson(rel);
    const err = new NodeHttpError("n", fx.meta.httpStatus, fx.payload);
    assert.equal(isDeterministicQueueReject(err), true, `${rel} must be deterministic queue reject`);
    assert.equal(nodeFailureKind(err), "busy", `${rel} must map to busy`);
    assert.equal(resultMetadata(fx.payload, "n").errorCode, fx.payload.errorCode, `${rel} errorCode`);
    if (typeof fx.payload.hint === "string") {
      assert.ok(!fx.payload.hint.includes("node_wait({"), `${rel} hint must stay client-agnostic`);
    }
  }
});
