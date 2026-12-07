import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { HttpStageStore, type BrainLeadership, type HostActivation, type HostActivationRequest } from "./http-stage-store.ts";
import { StageConflictError, StageCommitUnavailableError } from "./stage-store.ts";
import { registerSessionExecution, assertSessionExecution, setSessionRecovering, sessionIsRecovering } from "./managed-runtime.ts";
import { setOriginalRecoveryCalls, getOriginalRecoveryCalls, clearOriginalRecoveryCalls } from "./recovery-actions.ts";
import { ReplicaRuntime } from "./replica-runtime.ts";

class ActivationStore extends HttpStageStore {
  info: BrainLeadership = { clusterId: randomUUID(), replicaId: "r1", role: "leader", ready: true, index: 1, term: 1, appliedIndex: 1, protocolVersion: 2, capabilities: ["host-activation-v1"] };
  token?: string;
  constructor() { super({ baseUrl: "https://invalid.local" }); }
  override async leadership() { return structuredClone(this.info); }
  override async bindHost(request: HostActivationRequest): Promise<HostActivation> {
    const a=this.info.activation;
    if (a && !a.retired && a.term===request.term && a.hostInstanceId!==request.hostInstanceId && request.expectedActivationIndex!==a.activationIndex) throw new StageConflictError("duplicate Host");
    const {bindNonce:_bindNonce,...binding}=request;
    this.info.activation={...binding,activationIndex:(a?.activationIndex??0)+1};
    this.token=randomUUID(); return {...this.info.activation,ownerToken:this.token};
  }
  override async retireHost(token: string) { if (token===this.token && this.info.activation) this.info.activation.retired=true; }
}

test("confirmed CAS replacement ignores a legacy lock abandoned by a killed process", { timeout: 10000 }, async () => {
  const store = new ActivationStore();
  store.info.activation = { clusterId: store.info.clusterId, replicaId: store.info.replicaId,
    hostInstanceId: "crashed-host", leadershipIndex: 1, term: 1, activationIndex: 8 };
  const path = join(tmpdir(), `hecatos-brain-host-${createHash("sha256").update(`${store.info.clusterId}/${store.info.replicaId}`).digest("hex")}.lock`);
  // Legacy writers created the marker before writing its owner. Kill at that
  // boundary; a confirmed activation must remain the authority after restart.
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { openSync } from "node:fs";
    openSync(process.argv[1], "wx", 0o600);
    process.send("created");
    setInterval(() => {}, 1000);
  `, path], { stdio: ["ignore", "ignore", "pipe", "ipc"] });
  const runtime = new ReplicaRuntime(store, 3000, { replaceActivationIndex: 8 });
  try {
    await once(child, "message");
    const exited = once(child, "exit");
    child.kill("SIGKILL"); await exited;
    assert.equal(await readFile(path, "utf8"), "");
    await runtime.start(60000);
    await runtime.check(true);
    runtime.open(runtime.ownerToken!);
    assert.equal(runtime.executable, true);
    assert.equal(store.info.activation?.hostInstanceId, runtime.hostInstanceId);
    assert.equal(await readFile(path, "utf8"), "", "obsolete markers need no takeover or deletion");
  } finally {
    child.kill("SIGKILL");
    await runtime.stop();
    await unlink(path).catch(() => {});
  }
});

test("duplicate Host binding fails and explicit CAS replacement retires the old runtime",async()=>{
 const store=new ActivationStore();const first=new ReplicaRuntime(store);
 await first.start();first.open(first.ownerToken!);
 const second=new ReplicaRuntime(store);await assert.rejects(second.start(),/duplicate/);
 const replace=new ReplicaRuntime(store,3000,{replaceActivationIndex:store.info.activation!.activationIndex});
 try {
  await replace.start();replace.open(replace.ownerToken!);await first.check();
  assert.throws(first.assertExecution);assert.equal(replace.executable,true);
  await first.check();assert.equal(first.executable,false,"old runtime must not rebind and fight replacement");
  assert.equal(store.info.ownerToken,undefined,"public leadership cannot expose execution credentials");
 }finally{await first.stop();await replace.stop();}
});

test("leader may return twice using new incarnations while old captured tokens stay retired",async()=>{
 const store=new ActivationStore();const runtime=new ReplicaRuntime(store);
 await runtime.start();runtime.open(runtime.ownerToken!);
 const identities=new Set([runtime.hostInstanceId]);const tokens=new Set([runtime.ownerToken]);
 try{
  for(let i=0;i<2;i++){
   const old=runtime.ownerToken;store.info.role="follower";await runtime.check();assert.equal(runtime.executable,false);
   store.info.role="leader";store.info.term++;store.info.index+=10;await runtime.check();runtime.open(runtime.ownerToken!);
   assert.notEqual(runtime.ownerToken,old);assert.ok(!identities.has(runtime.hostInstanceId));assert.ok(!tokens.has(runtime.ownerToken));
   identities.add(runtime.hostInstanceId);tokens.add(runtime.ownerToken);assert.equal(runtime.executable,true);
  }
 }finally{await runtime.stop();}
});

test("replica and capability mismatch fail before Host binding",async()=>{
 const store=new ActivationStore();const wrong=new ReplicaRuntime(store,3000,{expectedReplicaId:"other"});
 await assert.rejects(wrong.start(),/unexpected/);assert.equal(store.info.activation,undefined);
 store.info.protocolVersion=1;const old=new ReplicaRuntime(store);await assert.rejects(old.start(),/capability/);
});

test("pending leader removal closes execution and cancellation rebuilds under the same activation",async()=>{
 const store=new ActivationStore();const runtime=new ReplicaRuntime(store);let transitions=0;runtime.onChange(()=>transitions++);
 await runtime.start();runtime.open(runtime.ownerToken!);const token=runtime.ownerToken;
 try{
  store.info.retiring=true;await runtime.check();assert.equal(runtime.executable,false);assert.equal(runtime.ownerToken,token);
  await assert.rejects(runtime.assertBackendReady,StageCommitUnavailableError);
  const before=transitions;store.info.retiring=false;await runtime.check();assert.ok(transitions>before);
  runtime.open(token!);assert.equal(runtime.executable,true);
 }finally{await runtime.stop();}
});


test("lost activation ACK retains the original incarnation until the same binding is reconciled",async()=>{
 const store=new ActivationStore();const original=store.bindHost.bind(store);let lost=true;let firstId:string|undefined;
 store.bindHost=async(request)=>{firstId??=request.hostInstanceId;assert.equal(request.hostInstanceId,firstId);const result=await original(request);if(lost){lost=false;throw new Error("ACK transport lost");}return result;};
 const runtime=new ReplicaRuntime(store);await runtime.start(60000);
 try{assert.equal(runtime.executable,false);const id=runtime.hostInstanceId;await runtime.check();assert.equal(runtime.hostInstanceId,id);runtime.open(runtime.ownerToken!);assert.equal(runtime.executable,true);}finally{await runtime.stop();}
});


test("late cleanup from an old session registration cannot delete or alter its replacement",()=>{
 const id=randomUUID();const old={assertReady(){throw new Error("old");},recovering:true};const current={assertReady(){},recovering:true};
 const disposeOld=registerSessionExecution(id,old);const oldCalls=setOriginalRecoveryCalls(id,["old"]);
 const disposeNew=registerSessionExecution(id,current);const newCalls=setOriginalRecoveryCalls(id,["new"]);
 disposeOld();clearOriginalRecoveryCalls(id,oldCalls);setSessionRecovering(id,false,old);
 assert.doesNotThrow(()=>assertSessionExecution(id));assert.equal(sessionIsRecovering(id),true);assert.deepEqual([...getOriginalRecoveryCalls(id)],["new"]);
 disposeNew();clearOriginalRecoveryCalls(id,newCalls);
});


for (const replacing of [false,true]) test(`an unknown bind retires its old-period identity and replacement CAS on reelection (replacement=${replacing})`,async()=>{
 const store=new ActivationStore();
 if(replacing)store.info.activation={clusterId:store.info.clusterId,replicaId:store.info.replicaId,hostInstanceId:"previous-host",leadershipIndex:1,term:1,activationIndex:8};
 const original=store.bindHost.bind(store);const requests:HostActivationRequest[]=[];const retired=new Set<string>();let dropped=0;
 store.bindHost=async(request)=>{
  requests.push(structuredClone(request));
  if(retired.has(request.hostInstanceId))throw new StageConflictError("host instance is permanently retired");
  const result=await original(request);
  if(dropped++<2)throw new Error("bind ACK transport lost");
  return result;
 };
 const runtime=new ReplicaRuntime(store,3000,replacing?{replaceActivationIndex:8}:{});
 await runtime.start(60000);
 try{
  assert.equal(runtime.ownerToken,undefined);await runtime.check();
  assert.equal(runtime.ownerToken,undefined);assert.deepEqual(requests[0],requests[1],"same-period retries must preserve the entire original bind request");
  const old=requests[0];retired.add(old.hostInstanceId);
  store.info.role="follower";store.info.term++;store.info.index=0;await runtime.check();assert.equal(runtime.executable,false);
  store.info.role="leader";store.info.index=25;store.info.activation!.retired=true;
  await runtime.check(true);runtime.open(runtime.ownerToken!);
  const fresh=requests.at(-1)!;
  assert.notEqual(fresh.hostInstanceId,old.hostInstanceId);assert.notEqual(fresh.bindNonce,old.bindNonce);
  assert.equal(fresh.term,2);assert.equal(fresh.leadershipIndex,25);
  assert.equal(fresh.expectedActivationIndex,undefined,"the old period's replacement CAS must not leak into a new binding");
  assert.equal(runtime.executable,true);
 }finally{await runtime.stop();}
});

test("ReplicaRuntime tolerates 1-2 transient poll failures, enforces assertBackendReady barrier, and resets counter on recovery", async () => {
  const store = new ActivationStore();
  let failLead = false;
  const origLead = store.leadership.bind(store);
  store.leadership = async () => {
    if (failLead) throw new Error("transient network blip");
    return origLead();
  };
  const runtime = new ReplicaRuntime(store, 3_000, { transientPollFailureLimit: 3 });
  const changes: Array<BrainLeadership | undefined> = [];
  runtime.onChange((l) => changes.push(l));

  try {
    await runtime.start(60_000);
    runtime.open(runtime.ownerToken!);
    changes.length = 0;

    // 1st transient failure: stays executable, 0 onChange notifications.
    failLead = true;
    await assert.rejects(() => runtime.check(true), /transient network blip/);
    assert.equal(runtime.executable, true);
    assert.equal(changes.length, 0);

    // Explicit assertBackendReady() triggers failure #2 (< 3): MUST still throw StageCommitUnavailableError
    // while keeping execution gate / warm sessions intact!
    await assert.rejects(() => runtime.assertBackendReady(), StageCommitUnavailableError);
    assert.equal(runtime.executable, true, "failure #2 (< 3) must keep hot sessions warm");
    assert.equal(changes.length, 0, "failure #2 (< 3) must not fire onChange");

    // Recovery resets consecutivePollFailures to 0.
    failLead = false;
    await runtime.assertBackendReady();
    assert.equal(runtime.executable, true);
    assert.equal(changes.length, 0);

    // Another 2 transient failures still tolerated after counter reset, then 3rd fails closed.
    failLead = true;
    await runtime.check();
    await runtime.check();
    assert.equal(runtime.executable, true);
    assert.equal(changes.length, 0);

    await runtime.check();
    assert.equal(runtime.executable, false, "3rd consecutive transient failure must fail closed");
    assert.equal(changes.length, 1);
    assert.equal(changes[0], undefined);
  } finally {
    await runtime.stop();
  }
});

test("ReplicaRuntime restores prevLeadership on transient renewHost failure so onCapabilitiesChanged is not swallowed", async () => {
  const store = new ActivationStore();
  store.info.capabilities = ["host-activation-v1", "host-lease-v1"];
  store.info.hostLeaseRemainingMs = 15_000;
  let renewAttempts = 0;
  let failNextRenew = false;
  store.renewHost = async () => {
    renewAttempts++;
    if (failNextRenew) {
      failNextRenew = false;
      throw new Error("temporary renewHost ECONNRESET");
    }
    return {
      ...store.info.activation!,
      leaseExpiresUnixMs: Date.now() + 15_000,
    };
  };

  const runtime = new ReplicaRuntime(store, 3_000, {
    leaseRenewIntervalMs: 50,
    transientPollFailureLimit: 3,
  });
  const changes: Array<BrainLeadership | undefined> = [];
  const capChanges: BrainLeadership[] = [];
  runtime.onChange((l) => changes.push(l));
  runtime.onCapabilitiesChanged((l) => capChanges.push(l));

  try {
    await runtime.start(60_000);
    runtime.open(runtime.ownerToken!);
    changes.length = 0;

    await new Promise((r) => setTimeout(r, 65));

    // Capabilities upgrade arrives in the SAME tick that renewHost() transiently fails.
    store.info.capabilities = ["host-activation-v1", "host-lease-v1", "credentials-registry-v1"];
    failNextRenew = true;
    await assert.rejects(() => runtime.check(true), /temporary renewHost ECONNRESET/);
    assert.equal(renewAttempts, 1);
    assert.equal(runtime.executable, true, "transient renewHost error within grace must stay executable");
    assert.equal(changes.length, 0, "transient renewHost error within grace must not fire onChange");
    assert.equal(capChanges.length, 0, "failed tick must not emit onCapabilitiesChanged yet");
    assert.deepEqual(
      runtime.leadership?.capabilities,
      ["host-activation-v1", "host-lease-v1"],
      "prevLeadership must be restored on transient renewHost failure",
    );

    // Next tick retries renewHost immediately (lastRenewedAt was not advanced) and delivers onCapabilitiesChanged!
    // Also simulate a low pre-renew hostLeaseRemainingMs (500ms < 1000ms grace margin) so we strictly falsify
    // leaseUpdatedFromActivation=true (pre-renew remaining TTL must NOT overwrite the freshly renewed 15s lease).
    store.info.hostLeaseRemainingMs = 500;
    await runtime.check(true);
    assert.equal(renewAttempts, 2, "next tick must immediately retry renewHost");
    assert.equal(capChanges.length, 1, "onCapabilitiesChanged must be delivered once renewHost succeeds");

    const origLeadership = store.leadership.bind(store);
    store.leadership = async () => {
      throw new Error("post-renew single transient blip");
    };
    await runtime.check();
    assert.equal(runtime.executable, true, "freshly renewed 15s lease must not be overwritten by stale pre-renew 500ms remaining TTL");
    assert.equal(changes.length, 0, "post-renew transient blip must stay within grace");
    store.leadership = origLeadership;
    assert.ok(capChanges[0].capabilities?.includes("credentials-registry-v1"));
  } finally {
    await runtime.stop();
  }
});

test("ReplicaRuntime immediately fails closed on StageConflictError, validityMs expiry, or leaseDeadlineMonoMs near-expiry", async () => {
  // (a) StageConflictError fails closed on failure #1
  {
    const store = new ActivationStore();
    let throwConflict = false;
    const origLead = store.leadership.bind(store);
    store.leadership = async () => {
      if (throwConflict) throw new StageConflictError("leader stepped down");
      return origLead();
    };
    const runtime = new ReplicaRuntime(store, 3_000, { transientPollFailureLimit: 3 });
    let onChangeCount = 0;
    runtime.onChange(() => { onChangeCount++; });
    try {
      await runtime.start(60_000);
      runtime.open(runtime.ownerToken!);
      onChangeCount = 0;
      throwConflict = true;
      await assert.rejects(() => runtime.check(true), StageConflictError);
      assert.equal(runtime.executable, false, "StageConflictError must fail closed immediately");
      assert.equal(onChangeCount, 1);
    } finally {
      await runtime.stop();
    }
  }

  // (b) validityMs expiry fails closed on failure #1
  {
    const store = new ActivationStore();
    let failTransient = false;
    const origLead = store.leadership.bind(store);
    store.leadership = async () => {
      if (failTransient) throw new Error("transient after validityMs");
      return origLead();
    };
    const runtime = new ReplicaRuntime(store, 40, { transientPollFailureLimit: 3 });
    let onChangeCount = 0;
    runtime.onChange(() => { onChangeCount++; });
    try {
      await runtime.start(60_000);
      runtime.open(runtime.ownerToken!);
      onChangeCount = 0;
      await new Promise((r) => setTimeout(r, 55));
      failTransient = true;
      await assert.rejects(() => runtime.check(true), /transient after validityMs/);
      assert.equal(runtime.executable, false, "validityMs expiry must disable transient grace");
      assert.equal(onChangeCount, 1);
    } finally {
      await runtime.stop();
    }
  }

  // (c) leaseDeadlineMonoMs within 1_000ms safety margin fails closed on failure #1
  {
    const store = new ActivationStore();
    store.info.hostLeaseRemainingMs = 500;
    let failTransient = false;
    const origLead = store.leadership.bind(store);
    store.leadership = async () => {
      if (failTransient) throw new Error("transient near lease expiry");
      return origLead();
    };
    const runtime = new ReplicaRuntime(store, 3_000, { transientPollFailureLimit: 3 });
    let onChangeCount = 0;
    runtime.onChange(() => { onChangeCount++; });
    try {
      await runtime.start(60_000);
      runtime.open(runtime.ownerToken!);
      // One non-renewing leader tick populates leaseDeadlineMonoMs from hostLeaseRemainingMs (500ms < 1000ms safety margin).
      await runtime.check(true);
      onChangeCount = 0;
      failTransient = true;
      await assert.rejects(() => runtime.check(true), /transient near lease expiry/);
      assert.equal(runtime.executable, false, "leaseDeadlineMonoMs near-expiry must fail closed immediately");
      assert.equal(onChangeCount, 1);
    } finally {
      await runtime.stop();
    }
  }
});

for (const withLeaseRemainingMs of [true, false]) {
  test(`expired-lease takeover with small monotonic server clock survives 1-2 transient poll failures (withLeaseRemainingMs=${withLeaseRemainingMs})`, async () => {
    const store = new ActivationStore();
    store.info.capabilities = ["host-activation-v1", "host-lease-v1"];
    store.info.serverNowUnixMs = 10_000;
    store.info.hostLeaseRemainingMs = 0;
    store.info.activation = {
      clusterId: store.info.clusterId,
      replicaId: store.info.replicaId,
      hostInstanceId: "crashed-incumbent",
      leadershipIndex: 1,
      term: 1,
      activationIndex: 1,
      leaseExpiresUnixMs: 9_000,
    };

    let failLeadership = false;
    const origLeadership = store.leadership.bind(store);
    store.leadership = async () => {
      if (failLeadership) throw new Error("transient network blip after takeover");
      return origLeadership();
    };
    store.bindHost = async (request: HostActivationRequest): Promise<HostActivation> => {
      if (!request.allowExpiredTakeover) {
        throw new StageConflictError("another host is bound; explicit replacement required");
      }
      assert.equal(request.expectedActivationIndex, 1);
      const nextActivation: HostActivation = {
        clusterId: request.clusterId,
        replicaId: request.replicaId,
        hostInstanceId: request.hostInstanceId,
        leadershipIndex: request.leadershipIndex,
        term: request.term,
        activationIndex: 2,
        leaseExpiresUnixMs: 15_000,
      };
      store.info.activation = { ...nextActivation };
      store.token = randomUUID();
      return {
        ...nextActivation,
        ownerToken: store.token,
        ...(withLeaseRemainingMs ? { leaseRemainingMs: 5_000 } : {}),
      };
    };

    const runtime = new ReplicaRuntime(store, 5_000, {
      leaseTtlMs: 5_000,
      takeoverPollIntervalMs: 20,
      transientPollFailureLimit: 3,
    });
    const changes: Array<BrainLeadership | undefined> = [];
    runtime.onChange((l) => changes.push(l));

    try {
      await runtime.start(60_000);
      runtime.open(runtime.ownerToken!);
      assert.equal(runtime.executable, true);
      assert.equal(store.info.activation?.activationIndex, 2);
      changes.length = 0;

      // Immediately inject transient poll failures before any steady-state leadership() refresh.
      // Previously, takeover mixed small monotonic leaseExpiresUnixMs (15_000) with Date.now(),
      // clamping leaseDeadlineMonoMs to 0 remaining and closing on failure #1.
      failLeadership = true;
      await assert.rejects(() => runtime.check(true), /transient network blip after takeover/);
      assert.equal(runtime.executable, true, "1st transient poll failure after takeover must stay within grace");
      assert.equal(changes.length, 0);

      await assert.rejects(() => runtime.check(true), /transient network blip after takeover/);
      assert.equal(runtime.executable, true, "2nd transient poll failure after takeover must stay within grace");
      assert.equal(changes.length, 0);

      await assert.rejects(() => runtime.check(true), /transient network blip after takeover/);
      assert.equal(runtime.executable, false, "3rd consecutive transient failure must fail closed");
      assert.equal(changes.length, 1);
    } finally {
      failLeadership = false;
      await runtime.stop();
    }
  });
}

for (const withLeaseRemainingMs of [true, false]) {
  test(`slow renewHost RTT anchors leaseDeadlineMonoMs to renewStartedMono without overestimating (withLeaseRemainingMs=${withLeaseRemainingMs})`, async () => {
    const store = new ActivationStore();
    store.info.capabilities = ["host-activation-v1", "host-lease-v1"];
    store.info.serverNowUnixMs = 10_000;
    store.bindHost = async (request: HostActivationRequest): Promise<HostActivation> => {
      const nextActivation: HostActivation = {
        clusterId: request.clusterId,
        replicaId: request.replicaId,
        hostInstanceId: request.hostInstanceId,
        leadershipIndex: request.leadershipIndex,
        term: request.term,
        activationIndex: 1,
        leaseExpiresUnixMs: 11_500,
      };
      store.info.activation = { ...nextActivation };
      store.token = randomUUID();
      return {
        ...nextActivation,
        ownerToken: store.token,
        ...(withLeaseRemainingMs ? { leaseRemainingMs: 1_500 } : {}),
      };
    };
    store.renewHost = async (): Promise<HostActivation> => {
      // Simulate 650ms renewHost RTT on a 1500ms lease: by response arrival only ~850ms remain
      // (< 1000ms LEASE_SAFETY_MARGIN_MS). Anchoring to renewStartedMono prevents overestimation.
      await new Promise((r) => setTimeout(r, 650));
      const renewed: HostActivation = {
        ...store.info.activation!,
        leaseExpiresUnixMs: 11_500,
        ...(withLeaseRemainingMs ? { leaseRemainingMs: 1_500 } : {}),
      };
      return renewed;
    };

    const runtime = new ReplicaRuntime(store, 5_000, {
      leaseTtlMs: 1_500,
      leaseRenewIntervalMs: 50,
      transientPollFailureLimit: 3,
    });
    let failLeadership = false;
    const origLeadership = store.leadership.bind(store);
    store.leadership = async () => {
      if (failLeadership) throw new Error("transient poll blip after slow renew");
      return origLeadership();
    };

    try {
      await runtime.start(60_000);
      runtime.open(runtime.ownerToken!);
      await new Promise((r) => setTimeout(r, 65));

      // Triggers slow renewHost (650ms RTT); succeeds and sets leaseDeadlineMonoMs = renewStartedMono + 1500.
      await runtime.check(true);
      assert.equal(runtime.executable, true);

      // Because renewStartedMono + 1500 - 1000 (safety margin) is already in the past,
      // the very next transient poll failure MUST fail closed rather than overestimating the lease.
      failLeadership = true;
      await assert.rejects(() => runtime.check(true), /transient poll blip after slow renew/);
      assert.equal(runtime.executable, false, "slow renewHost must not overestimate remaining lease past safety margin");
    } finally {
      failLeadership = false;
      await runtime.stop();
    }
  });
}
