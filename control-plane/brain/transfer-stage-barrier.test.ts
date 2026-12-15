import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createCommandLanes } from "../gateway/command-lanes.ts";
import { createTransferTools } from "../gateway/tools/transfer.ts";
import { StageCoordinator } from "./stage-coordinator.ts";
import { setTestStageCoordinator, withToolStageContext } from "./managed-runtime.ts";
import { MemoryStageStore, StageCommitUnavailableError, type StageStore } from "./stage-store.ts";

async function nodes(t: TestContext): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "hecatos-stage-gateway-"));
  const path = join(root, "nodes.json");
  await writeFile(path, JSON.stringify({ nodes: [
    { name: "source", url: "http://localhost:31001", token: "test" },
    { name: "target", url: "http://localhost:31002", token: "test" },
  ] }));
  const original = process.env.PI_NODES_CONFIG;
  process.env.PI_NODES_CONFIG = path;
  t.after(async () => {
    if (original === undefined) delete process.env.PI_NODES_CONFIG;
    else process.env.PI_NODES_CONFIG = original;
    setTestStageCoordinator(undefined);
    await rm(root, { recursive: true, force: true });
  });
}

const piContext = { sessionId: "session-1", getBranch: () => [] } as any;

test("directory transfer commits each source, destination and child ID before starting a file", async (t) => {
  await nodes(t);
  const backend = new MemoryStageStore();
  backend.setOwner("session-1", "owner-1");
  let attemptedFileStage: unknown;
  const store: StageStore = {
    commit: async (stage, head, owner) => {
      if (stage.kind === "transfer_file") {
        attemptedFileStage = stage;
        throw new Error("stage backend unavailable");
      }
      return backend.commit(stage, head, owner);
    },
    get: (id, owner) => backend.get(id, owner),
    readHistory: (session, branch) => backend.readHistory(session, branch),
    readStages: (session, branch) => backend.readStages(session, branch),
    readQueue: (session, branch) => backend.readQueue(session, branch),
  };
  setTestStageCoordinator(new StageCoordinator(store, "owner-1"));
  const paths: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: any, init: any) => {
    const path = new URL(String(url)).pathname;
    const requestBody = JSON.parse(init.body);
    paths.push(path);
    const body = path === "/health" ? { os: "linux", capabilities: [
      "command-journal-v1", "acl-preserve-v1", "xattr-preserve-v1", "fs-stat-hash-v1",
      "transfer-v2", "transfer-random-read-v1", "transfer-random-write-v1", "transfer-resume-v1", "transfer-expiry-v1",
    ] } : path === "/fs/stat" && requestBody.path === "/from" ? { exists: true, type: "dir" }
      : path === "/list" ? { entries: [{ name: "a.txt", type: "file" }] }
      : path === "/command/head" ? { nextSeq: 1 }
      : path === "/fs/stat" && requestBody.path === "/to" ? { exists: true, type: "dir" }
      : path === "/fs/stat" ? { exists: false, type: "missing" } : {};
    return new Response(JSON.stringify(body), { status: 200 });
  });
  const tool = createTransferTools(createCommandLanes()).node_transfer;
  await assert.rejects(withToolStageContext("session-1", "call-1", () =>
    tool.execute("call-1", { sourceNode: "source", sourcePath: "/from", targetNode: "target", targetPath: "/to", recursive: true }, undefined, undefined, piContext)), StageCommitUnavailableError);
  assert.ok(paths.includes("/list"));
  assert.ok(paths.includes("/command/head"));
  assert.equal(paths.some((path) => path.startsWith("/transfer/")), false);
  assert.equal((attemptedFileStage as any).stageId, "session-1:transfer:call-1:file:1");
  assert.deepEqual((attemptedFileStage as any).payload, {
    toolCallId: "call-1", sourceNode: "source", sourcePath: "/from/a.txt",
    targetNode: "target", targetPath: "/to/a.txt",
    commandMeta: { commandId: "call-1:file:1", commandSessionId: "session-1", executionStreamId: "node:target:session:session-1", commandSeq: 1 },
  });
});
