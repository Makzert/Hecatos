import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { createHecatosToolContext } from "../runtime/tool-contract.ts";
import { MemoryStageStore } from "../brain/stage-store.ts";
import { StageCoordinator } from "../brain/stage-coordinator.ts";

let gateway: typeof import("../node-gateway.ts");
let root: string;
const oldNodesConfig = process.env.PI_NODES_CONFIG;

before(async () => {
  root = await mkdtemp(join(tmpdir(), "hecatos-gateway-lifecycle-"));
  process.env.PI_NODES_CONFIG = join(root, "nodes.json");
  await writeFile(process.env.PI_NODES_CONFIG, JSON.stringify({ nodes: [{ name: "test", url: "http://localhost:1", token: "test" }] }));
  gateway = await import("../node-gateway.ts");
});

after(async () => {
  if (oldNodesConfig === undefined) delete process.env.PI_NODES_CONFIG;
  else process.env.PI_NODES_CONFIG = oldNodesConfig;
  await rm(root, { recursive: true, force: true });
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

test("deactivating a child session preserves its parent's live node lane and watcher attachments", async (t) => {
  const services = gateway.getSharedGatewayServices();
  t.after(() => {
    gateway.purgeSettledGatewaySession("parent");
    gateway.purgeSettledGatewaySession("child");
    gateway.clearWatcherRuntimeForTest();
  });

  const detachParent = gateway.attachManagedGatewaySession("parent", { postEvent: async () => ({ accepted: true }) });
  const detachChild = gateway.attachManagedGatewaySession("child", { postEvent: async () => ({ accepted: true }) });
  t.after(() => { detachChild(); detachParent(); });

  const node = { name: "test", url: "http://localhost:1", token: "test" };
  const gate = deferred();
  const calls: string[] = [];
  t.after(() => gate.resolve());

  const running = services.commands.enqueueNode(node, async () => {
    calls.push("parent-running");
    await gate.promise;
    calls.push("parent-done");
  });
  await new Promise<void>((resolve) => setImmediate(resolve));

  const queued = services.commands.enqueueNode(node, async () => { calls.push("queued"); });
  gateway.deactivateManagedGatewaySession("child");
  detachChild();

  const later = services.commands.enqueueNode(node, async () => { calls.push("later"); });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ["parent-running"]);

  gate.resolve();
  await Promise.all([running, queued, later]);
  assert.deepEqual(calls, ["parent-running", "parent-done", "queued", "later"]);
});

test("managed session deactivation with preserveReservations=true leaves confirmed reservations for its Host to reconcile", async (t) => {
  const services = gateway.getSharedGatewayServices();
  const sessionId = "managed-reserved";
  t.after(() => {
    gateway.purgeSettledGatewaySession(sessionId);
    gateway.clearWatcherRuntimeForTest();
  });

  const store = new MemoryStageStore();
  store.setOwner(sessionId, "leader");
  const coordinator = new StageCoordinator(store, "leader");
  await coordinator.commit(sessionId, "main", "node_request", {
    node: "test",
    toolCallId: "original",
    pathname: "/write",
    serializedBody: JSON.stringify({ commandId: "original", streamId: `node:test:session:${sessionId}`, commandSeq: 1 }),
  });

  gateway.restoreManagedGatewayReservations(sessionId, await store.readStages(sessionId, "main"));
  gateway.deactivateManagedGatewaySession(sessionId, true);

  const ctx = createHecatosToolContext({ sessionId, getBranch: () => [] });
  t.mock.method(globalThis, "fetch", async () => Response.json({ nextSeq: 1 }));
  await assert.rejects(
    services.commands.enqueueNodeCommand(
      { name: "test", url: "http://localhost:1", token: "test" },
      ctx,
      "new",
      async () => assert.fail("reserved slot reused"),
    ),
    /operation original/,
  );

  gateway.purgeSettledGatewaySession(sessionId);
});
