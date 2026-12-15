import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAssistantMessageEventStream, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import {
  createPiAiLlmProvider,
  createStubLlmProvider,
  decryptCredentialRecord,
  encryptCredentialRecord,
  FileCredentialStore,
  loadCredentialsMasterKey,
  parseCredentialsMasterKey,
  RaftCredentialStore,
  ReadOnlyClusterFallbackCredentialStore,
} from "./llm-provider.ts";
import { ManagedBrainHost } from "./host.ts";
import { MemoryBrainStageStore } from "./memory-brain-store.ts";
import { StageCommitUnavailableError, StageConflictError } from "./stage-store.ts";
import { acquireOsLock } from "../gateway/os-lock.ts";


test("loadCredentialsMasterKey validates hex/base64, file permissions (0600/0400 vs 0644), and Windows bypass", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hecatos-cred-key-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const raw32 = randomBytes(32);
  const hexKey = raw32.toString("hex");
  const b64Key = raw32.toString("base64");

  assert.equal(loadCredentialsMasterKey({}), undefined);
  const kHex = loadCredentialsMasterKey({ HECATOS_CREDENTIALS_KEY: hexKey })!;
  const kB64 = loadCredentialsMasterKey({ HECATOS_CREDENTIALS_KEY: b64Key })!;
  assert.equal(kHex.key.length, 32);
  assert.equal(kHex.keyId, kB64.keyId);

  assert.throws(() => parseCredentialsMasterKey("short"), /32-byte/);
  assert.throws(
    () => loadCredentialsMasterKey({ HECATOS_CREDENTIALS_KEY: hexKey, HECATOS_CREDENTIALS_KEY_FILE: "/tmp/x" }),
    /not both/,
  );

  const keyFile = join(dir, "master.key");
  await writeFile(keyFile, hexKey + "\n", { mode: 0o600 });
  await chmod(keyFile, 0o600);
  assert.equal(loadCredentialsMasterKey({ HECATOS_CREDENTIALS_KEY_FILE: keyFile }, "darwin")?.keyId, kHex.keyId);

  await chmod(keyFile, 0o400);
  assert.equal(loadCredentialsMasterKey({ HECATOS_CREDENTIALS_KEY_FILE: keyFile }, "linux")?.keyId, kHex.keyId);

  await chmod(keyFile, 0o644);
  assert.throws(
    () => loadCredentialsMasterKey({ HECATOS_CREDENTIALS_KEY_FILE: keyFile }, "linux"),
    /must not be group\/world accessible/,
  );
  // Group-readable 0640 and directories MUST also be rejected!
  await chmod(keyFile, 0o640);
  assert.throws(
    () => loadCredentialsMasterKey({ HECATOS_CREDENTIALS_KEY_FILE: keyFile }, "darwin"),
    /must not be group\/world accessible/,
  );
  assert.throws(
    () => loadCredentialsMasterKey({ HECATOS_CREDENTIALS_KEY_FILE: dir }, "linux"),
    /not a regular file/,
  );
  // Non-canonical base64 (double padding, mixed base64/base64url alphabets, non-zero trailing padding bits) MUST fail!
  const canonicalB64 = Buffer.alloc(32, 0).toString("base64"); // "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="
  assert.throws(() => parseCredentialsMasterKey(canonicalB64 + "="), /canonical/);
  assert.throws(() => parseCredentialsMasterKey("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB="), /canonical/);
  assert.throws(() => parseCredentialsMasterKey("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA+" + "_"), /canonical/);
  // Windows does not enforce POSIX mode bits.
  assert.equal(loadCredentialsMasterKey({ HECATOS_CREDENTIALS_KEY_FILE: keyFile }, "win32")?.keyId, kHex.keyId);
});

test("AES-256-GCM encryptCredentialRecord/decryptCredentialRecord binds AAD to clusterId+providerId and uses fresh random nonces", () => {
  const masterKey = parseCredentialsMasterKey(randomBytes(32).toString("hex"));
  const secret = { type: "oauth" as const, access: "acc-super-secret", refresh: "ref-super-secret", expires: 9999999999999 };
  const rec1 = encryptCredentialRecord("anthropic", secret, masterKey, "cluster-A", 12345);
  const rec2 = encryptCredentialRecord("anthropic", secret, masterKey, "cluster-A", 12345);
  assert.notEqual(rec1.nonceB64, rec2.nonceB64, "every encryption MUST use a fresh 12-byte random nonce");
  assert.equal(JSON.stringify(rec1).includes("acc-super-secret"), false, "ciphertext must never contain plaintext");
  assert.equal(JSON.stringify(rec1).includes("ref-super-secret"), false, "ciphertext must never contain plaintext");

  const dec = decryptCredentialRecord(rec1, masterKey, "cluster-A");
  assert.deepEqual(dec, secret);

  // AAD tampering: wrong clusterId, wrong providerId, wrong key, or flipped ciphertext byte MUST fail!
  assert.throws(() => decryptCredentialRecord(rec1, masterKey, "cluster-B"));
  assert.throws(() => decryptCredentialRecord({ ...rec1, providerId: "openai" }, masterKey, "cluster-A"));
  const otherKey = parseCredentialsMasterKey(randomBytes(32).toString("hex"));
  assert.throws(() => decryptCredentialRecord(rec1, otherKey, "cluster-A"));
  const tamperedBuf = Buffer.from(rec1.cipherB64, "base64");
  tamperedBuf[0] ^= 0xff;
  assert.throws(() => decryptCredentialRecord({ ...rec1, cipherB64: tamperedBuf.toString("base64") }, masterKey, "cluster-A"));
});

test("RaftCredentialStore enforces Red Line 1 (encrypted one-shot migration) & Red Line 2 (single-leader barrier + per-provider CAS without double OAuth refresh)", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hecatos-raft-creds-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const localAuth = join(dir, "auth.json");
  await writeFile(
    localAuth,
    JSON.stringify({
      anthropic: { type: "oauth", access: "old-acc", refresh: "ref-1", expires: 100 },
      deepseek: { type: "api_key", key: "sk-deep-secret" },
    }),
    { mode: 0o600 },
  );

  const bStore = new MemoryBrainStageStore({ clusterId: "c-raft" });
  const lead = await bStore.leadership();
  const act = await bStore.bindHost({
    clusterId: lead.clusterId,
    replicaId: lead.replicaId,
    hostInstanceId: "h-1",
    leadershipIndex: lead.index,
    term: lead.term,
    bindNonce: "n".repeat(32),
  });

  const masterKey = parseCredentialsMasterKey(randomBytes(32).toString("hex"));
  let executable = true;
  let ownerToken: string | undefined = act.ownerToken;
  const credStore = new RaftCredentialStore({
    store: bStore,
    masterKey,
    getClusterId: () => lead.clusterId,
    getOwnerToken: () => ownerToken,
    isExecutable: () => executable,
    assertDispatchReady: async () => {
      if (!executable || !ownerToken) throw new Error("not majority leader");
    },
    localFallbackPath: localAuth,
  });

  // 1) One-shot migration encrypts auth.json into Raft with zero plaintext.
  await credStore.hydrate();
  const rawReg = await bStore.getCredentialsRegistry();
  assert.equal(rawReg.credentialsMigrated, true);
  assert.equal(rawReg.credentials.length, 2);
  assert.equal(JSON.stringify(rawReg).includes("sk-deep-secret"), false);
  assert.equal(JSON.stringify(rawReg).includes("ref-1"), false);
  assert.equal((await credStore.read("deepseek"))?.type, "api_key");

  // Delete deepseek -> re-hydrate MUST NOT resurrect it!
  await credStore.delete("deepseek");
  await credStore.hydrate();
  assert.equal(await credStore.read("deepseek"), undefined);

  // 2) Red Line 2: Non-leader / demoted node MUST fail BEFORE calling fn(current) (oauth.refresh)!
  executable = false;
  let refreshCalledWhileFollower = false;
  await assert.rejects(
    () =>
      credStore.modify("anthropic", async () => {
        refreshCalledWhileFollower = true;
        return { type: "oauth", access: "bad", refresh: "bad", expires: 999 };
      }),
    /not majority leader/,
  );
  assert.equal(refreshCalledWhileFollower, false, "follower must NEVER invoke oauth.refresh()");
  executable = true;

  // 3) Red Line 2: On 409 version conflict for same providerId, re-reads fresh record BEFORE calling fn(fresh)
  // so pi-ai's `!expiresSoon(fresh)` returns undefined WITHOUT invoking oauth.refresh() a second time!
  const origUpsert = bStore.upsertCredential.bind(bStore);
  let injectConcurrentRefresh = true;
  let refreshCalls = 0;
  bStore.upsertCredential = async (req, tok) => {
    if (injectConcurrentRefresh && req.record.providerId === "anthropic") {
      injectConcurrentRefresh = false;
      // Simulate another refresh already committed version 2!
      const alreadyFresh = encryptCredentialRecord(
        "anthropic",
        { type: "oauth", access: "already-fresh-acc", refresh: "ref-2", expires: Date.now() + 3_600_000 },
        masterKey,
        lead.clusterId,
      );
      await origUpsert({ expectedRecordVersion: req.expectedRecordVersion, record: alreadyFresh }, tok);
    }
    return origUpsert(req, tok);
  };

  const result = await credStore.modify("anthropic", async (cur) => {
    if (cur?.type === "oauth" && cur.expires > Date.now() + 60_000) {
      // Already fresh! Return undefined without refreshing again!
      return undefined;
    }
    refreshCalls++;
    return { type: "oauth", access: "local-acc", refresh: "ref-local", expires: Date.now() + 3_600_000 };
  });
  assert.equal(refreshCalls, 1, "oauth.refresh() must NOT be called a second time after CAS conflict sees fresh token");
  assert.equal(result?.type === "oauth" ? result.access : "", "already-fresh-acc");
  bStore.upsertCredential = origUpsert;

  // 4) ReadOnlyClusterFallbackCredentialStore allows read/list but rejects modify/delete!
  const ro = new ReadOnlyClusterFallbackCredentialStore(new FileCredentialStore(localAuth));
  assert.equal((await ro.read("deepseek"))?.type, "api_key");
  assert.equal((await ro.list()).length, 2);
  await assert.rejects(() => ro.modify("anthropic", async () => undefined), /HECATOS_CREDENTIALS_KEY/);
  await assert.rejects(() => ro.delete("deepseek"), /HECATOS_CREDENTIALS_KEY/);

  // 5) P1-1: Singleflight coalescing on concurrent read() fan-out (e.g. 40 providers in listAvailableModels).
  let getRegCalls = 0;
  const origGetReg = bStore.getCredentialsRegistry.bind(bStore);
  bStore.getCredentialsRegistry = async () => {
    getRegCalls++;
    await new Promise((r) => setTimeout(r, 15));
    return origGetReg();
  };
  await Promise.all(Array.from({ length: 40 }, (_, i) => credStore.read(i === 0 ? "anthropic" : `prov-${i}`)));
  assert.equal(getRegCalls, 1, "40 concurrent read() calls MUST coalesce into 1 Raft barrier RPC");
  bStore.getCredentialsRegistry = origGetReg;

  // 6) P1-2: Multi-node ManagedBrainHost fails closed to readonly-cluster both when key is unset AND when credentials-registry-v1 is missing.
  const multiStore = new MemoryBrainStageStore({ clusterId: "c-multi" });
  const origLead = multiStore.leadership.bind(multiStore);
  multiStore.leadership = async () => ({ ...(await origLead()), clusterSize: 3 });
  const hostNoKey = new ManagedBrainHost({
    store: multiStore,
    agentDir: dir,
    compactionIntervalMs: 0,
    mcpReconcileIntervalMs: 0,
    credentialsEnv: {},
  });
  await hostNoKey.start();
  assert.equal(hostNoKey.getCredentialMode(), "readonly-cluster");
  await hostNoKey.stop();

  const legacyMultiStore = new MemoryBrainStageStore({ clusterId: "c-legacy-multi" });
  const origLegacyLead = legacyMultiStore.leadership.bind(legacyMultiStore);
  legacyMultiStore.leadership = async () => {
    const l = await origLegacyLead();
    return { ...l, clusterSize: 3, capabilities: (l.capabilities ?? []).filter((c) => c !== "credentials-registry-v1") };
  };
  const hostLegacyMulti = new ManagedBrainHost({
    store: legacyMultiStore,
    agentDir: dir,
    compactionIntervalMs: 0,
    mcpReconcileIntervalMs: 0,
    credentialsEnv: { HECATOS_CREDENTIALS_KEY: randomBytes(32).toString("hex") },
  });
  await hostLegacyMulti.start();
  assert.equal(hostLegacyMulti.getCredentialMode(), "readonly-cluster");
  await hostLegacyMulti.stop();

  // 7) P2-9: RaftCredentialStore.list() tolerates a single corrupted/undecryptable record while returning all healthy providers.
  const corruptStore = new MemoryBrainStageStore({ clusterId: "c-corrupt-list" });
  const cLead = await corruptStore.leadership();
  const cBind = await corruptStore.bindHost({
    clusterId: cLead.clusterId,
    replicaId: cLead.replicaId,
    hostInstanceId: "host-corrupt",
    leadershipIndex: cLead.index,
    term: cLead.term,
    bindNonce: "nonce-corrupt",
  });
  const goodRec = encryptCredentialRecord("openai", { type: "api_key", key: "sk-good" }, masterKey, cLead.clusterId);
  const wrongKey = { key: randomBytes(32), keyId: "wrong-key" };
  const badRec = encryptCredentialRecord("broken-prov", { type: "api_key", key: "sk-bad" }, wrongKey, cLead.clusterId);
  await corruptStore.upsertCredential({ expectedRecordVersion: 0, record: goodRec }, cBind.ownerToken!);
  await corruptStore.upsertCredential({ expectedRecordVersion: 0, record: badRec }, cBind.ownerToken!);
  const resilientCredStore = new RaftCredentialStore({
    store: corruptStore,
    masterKey,
    getClusterId: () => cLead.clusterId,
    getOwnerToken: () => cBind.ownerToken,
    isExecutable: () => true,
    assertDispatchReady: async () => {},
  });
  const listed = await resilientCredStore.list();
  assert.deepEqual(listed, [{ providerId: "openai", type: "api_key" }], "list() must skip corrupted record without breaking healthy providers");
});

async function setupBoundClusterStore(clusterId = "c-raft-durability") {
  const bStore = new MemoryBrainStageStore({ clusterId });
  const lead = await bStore.leadership();
  const act = await bStore.bindHost({
    clusterId: lead.clusterId,
    replicaId: lead.replicaId,
    hostInstanceId: "h-1",
    leadershipIndex: lead.index,
    term: lead.term,
    bindNonce: "n".repeat(32),
  });
  const masterKey = parseCredentialsMasterKey(randomBytes(32).toString("hex"));
  return { bStore, lead, ownerToken: act.ownerToken!, masterKey };
}

test("RaftCredentialStore conditional API-key deletion handles pending credentials by type", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hecatos-raft-delete-api-key-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { bStore, lead, ownerToken, masterKey } = await setupBoundClusterStore("c-delete-api-key-pending");
  const store = new RaftCredentialStore({
    store: bStore,
    masterKey,
    getClusterId: () => lead.clusterId,
    getOwnerToken: () => ownerToken,
    isExecutable: () => true,
    assertDispatchReady: async () => {},
    maxCommitAttempts: 1,
  });
  t.after(() => store.stop());

  const upsert = bStore.upsertCredential.bind(bStore);
  bStore.upsertCredential = async () => { throw new Error("simulated temporary registry outage"); };
  await assert.rejects(store.modify("openai", async () => ({ type: "api_key", key: "test-key" })));
  assert.equal(await store.deleteApiKey("openai"), "deleted");
  assert.equal(await store.read("openai"), undefined);

  await assert.rejects(store.modify("anthropic", async () => ({
    type: "oauth",
    access: "test-access",
    refresh: "test-refresh",
    expires: Date.now() + 60_000,
  })));
  assert.equal(await store.deleteApiKey("anthropic"), "wrong_type");
  assert.equal((await store.read("anthropic"))?.type, "oauth");

  bStore.upsertCredential = upsert;
  await store.modify("openai", async () => ({ type: "api_key", key: "committed-api-key" }));
  bStore.upsertCredential = async () => { throw new Error("simulated temporary registry outage"); };
  await assert.rejects(store.modify("openai", async () => ({
    type: "oauth",
    access: "pending-oauth-access",
    refresh: "pending-oauth-refresh",
    expires: Date.now() + 60_000,
  })));
  assert.equal(await store.deleteApiKey("openai"), "wrong_type");
  assert.equal((await store.read("openai"))?.type, "oauth", "deleting a committed API key must preserve a same-version pending OAuth credential");

  // If Raft already deleted the record remotely, a stale baseRecordVersion > 0 pending entry must be cleared and reported as missing.
  bStore.upsertCredential = upsert;
  const regBeforeDelete = await bStore.getCredentialsRegistry();
  const openaiRec = regBeforeDelete.credentials.find((r) => r.providerId === "openai")!;
  await bStore.deleteCredential({ providerId: "openai", expectedRecordVersion: openaiRec.recordVersion }, ownerToken);
  assert.equal(await store.deleteApiKey("openai"), "missing");
  assert.equal(await store.read("openai"), undefined);

  await store.modify("google", async () => ({ type: "api_key", key: "committed-google" }));
  bStore.upsertCredential = async () => { throw new Error("simulated temporary registry outage"); };
  await assert.rejects(store.modify("google", async () => ({ type: "api_key", key: "pending-google" })));
  bStore.upsertCredential = upsert;
  const googleRec = (await bStore.getCredentialsRegistry()).credentials.find((r) => r.providerId === "google")!;
  await bStore.deleteCredential({ providerId: "google", expectedRecordVersion: googleRec.recordVersion }, ownerToken);
  assert.equal(await store.deleteApiKey("google"), "missing");
  assert.equal(await store.read("google"), undefined);
});

test("FileCredentialStore.deleteApiKey handles missing, api_key, and preserves oauth credentials", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hecatos-file-delete-api-key-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new FileCredentialStore(join(dir, "auth.json"));

  assert.equal(await store.deleteApiKey("openai"), "missing");
  await store.modify("openai", async () => ({ type: "api_key", key: "sk-file-test" }));
  assert.equal(await store.deleteApiKey("openai"), "deleted");
  assert.equal(await store.read("openai"), undefined);

  const oauthCred = { type: "oauth" as const, access: "acc", refresh: "ref", expires: Date.now() + 60_000 };
  await store.modify("anthropic", async () => oauthCred);
  assert.equal(await store.deleteApiKey("anthropic"), "wrong_type");
  assert.deepEqual(await store.read("anthropic"), oauthCred);
});

test("RaftCredentialStore.deleteApiKey handles committed credentials, CAS type race, and transient outages", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hecatos-raft-delete-committed-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { bStore, lead, ownerToken, masterKey } = await setupBoundClusterStore("c-delete-committed");
  const store = new RaftCredentialStore({
    store: bStore,
    masterKey,
    getClusterId: () => lead.clusterId,
    getOwnerToken: () => ownerToken,
    isExecutable: () => true,
    assertDispatchReady: async () => {},
    maxCommitAttempts: 3,
  });
  t.after(() => store.stop());

  // Committed api_key -> deleted; committed oauth -> wrong_type
  await store.modify("openai", async () => ({ type: "api_key", key: "sk-committed" }));
  assert.equal(await store.deleteApiKey("openai"), "deleted");
  assert.equal(await store.read("openai"), undefined);

  await store.modify("anthropic", async () => ({
    type: "oauth",
    access: "acc-1",
    refresh: "ref-1",
    expires: Date.now() + 60_000,
  }));
  assert.equal(await store.deleteApiKey("anthropic"), "wrong_type");
  assert.equal((await store.read("anthropic"))?.type, "oauth");

  // Real CAS version-conflict race: api_key concurrently transitions to oauth before delete commits
  await store.modify("openai", async () => ({ type: "api_key", key: "sk-race" }));
  const realDelete = bStore.deleteCredential.bind(bStore);
  let racedOnce = false;
  bStore.deleteCredential = async (input, token) => {
    if (!racedOnce && input.providerId === "openai") {
      racedOnce = true;
      await bStore.upsertCredential(
        {
          expectedRecordVersion: input.expectedRecordVersion,
          record: encryptCredentialRecord(
            "openai",
            { type: "oauth", access: "race-acc", refresh: "race-ref", expires: Date.now() + 60_000 },
            masterKey,
            lead.clusterId,
          ),
        },
        ownerToken,
      );
      throw new StageConflictError("credential record version conflict");
    }
    return realDelete(input, token);
  };
  assert.equal(await store.deleteApiKey("openai"), "wrong_type");
  assert.equal((await store.read("openai"))?.type, "oauth");
  bStore.deleteCredential = realDelete;

  // Transient outage in fetchFreshRegistry() or deleteCredential() wraps as StageCommitUnavailableError
  await store.modify("google", async () => ({ type: "api_key", key: "sk-outage" }));
  const realGetReg = bStore.getCredentialsRegistry.bind(bStore);
  bStore.getCredentialsRegistry = async () => { throw new Error("stage service HTTP 503: quorum lost"); };
  await assert.rejects(store.deleteApiKey("google"), StageCommitUnavailableError);
  bStore.getCredentialsRegistry = realGetReg;

  bStore.deleteCredential = async () => { throw new Error("stage service HTTP 503: leader stepped down"); };
  await assert.rejects(store.deleteApiKey("google"), StageCommitUnavailableError);
  bStore.deleteCredential = realDelete;
});

test("#11 RaftCredentialStore: transient retry (503/timeout/ECONNRESET), lost-ACK confirmation, and post-refresh AbortSignal durability", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hecatos-raft-retry-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { bStore, lead, ownerToken, masterKey } = await setupBoundClusterStore("c-retry");
  const journalPath = join(dir, "auth.json.refresh-journal.json");

  await bStore.upsertCredential(
    {
      expectedRecordVersion: 0,
      record: encryptCredentialRecord(
        "anthropic",
        { type: "oauth", access: "acc-1", refresh: "ref-1", expires: 100 },
        masterKey,
        lead.clusterId,
      ),
    },
    ownerToken,
  );

  const credStore = new RaftCredentialStore({
    store: bStore,
    masterKey,
    getClusterId: () => lead.clusterId,
    getOwnerToken: () => ownerToken,
    isExecutable: () => true,
    assertDispatchReady: async () => {},
    recoveryJournalPath: journalPath,
    maxCommitAttempts: 4,
    commitRetryBaseMs: 5,
    commitRetryMaxMs: 20,
  });
  t.after(() => credStore.stop());

  // 1) Transient 503, timeout, ECONNRESET across 3 attempts -> succeeds on 4th with fn called ONCE!
  const origUpsert = bStore.upsertCredential.bind(bStore);
  let attemptIdx = 0;
  bStore.upsertCredential = async (req, tok) => {
    attemptIdx++;
    if (attemptIdx === 1) throw new Error("stage service HTTP 503: unavailable");
    if (attemptIdx === 2) throw new Error("ETIMEDOUT");
    if (attemptIdx === 3) throw new Error("read ECONNRESET");
    return origUpsert(req, tok);
  };
  let refreshCalls = 0;
  const res1 = await credStore.modify("anthropic", async (cur) => {
    refreshCalls++;
    assert.equal(cur?.type === "oauth" ? cur.refresh : "", "ref-1");
    return { type: "oauth", access: "acc-2", refresh: "ref-2", expires: Date.now() + 3_600_000 };
  });
  assert.equal(refreshCalls, 1, "transient commit failures must NOT re-invoke fn()");
  assert.equal(attemptIdx, 4);
  assert.equal(res1?.type === "oauth" ? res1.refresh : "", "ref-2");
  assert.equal(existsSync(journalPath), false, "journal must be unlinked once commit succeeds");
  assert.equal((await credStore.read("anthropic"))?.type === "oauth" ? (await credStore.read("anthropic") as any).refresh : "", "ref-2");

  // 2) Lost-ACK confirmation via V+1 decrypt match -> zero duplicate fn() AND zero duplicate upsert!
  let upsertCalls = 0;
  bStore.upsertCredential = async (req, tok) => {
    upsertCalls++;
    await origUpsert(req, tok);
    throw new Error("ECONNRESET after Raft commit (lost ACK)");
  };
  let lostAckFnCalls = 0;
  const res2 = await credStore.modify("anthropic", async (cur) => {
    lostAckFnCalls++;
    assert.equal(cur?.type === "oauth" ? cur.refresh : "", "ref-2");
    return { type: "oauth", access: "acc-3", refresh: "ref-3", expires: Date.now() + 3_600_000 };
  });
  assert.equal(lostAckFnCalls, 1);
  assert.equal(upsertCalls, 1, "lost-ACK confirmation must not re-send upsertCredential");
  assert.equal(res2?.type === "oauth" ? res2.refresh : "", "ref-3");
  assert.equal(existsSync(journalPath), false);
  const regAfterLostAck = await bStore.getCredentialsRegistry();
  assert.equal(regAfterLostAck.credentials[0]?.recordVersion, 3);

  // 3) Post-refresh AbortSignal still commits next; pre-refresh AbortSignal still aborts before fn()!
  bStore.upsertCredential = origUpsert;
  const preAbort = new AbortController();
  preAbort.abort(new Error("pre-abort"));
  let preCalled = false;
  await assert.rejects(
    () =>
      credStore.modify(
        "anthropic",
        async () => {
          preCalled = true;
          return { type: "oauth", access: "bad", refresh: "bad", expires: 1 };
        },
        { signal: preAbort.signal },
      ),
    /pre-abort/,
  );
  assert.equal(preCalled, false);

  const postAbort = new AbortController();
  const res3 = await credStore.modify(
    "anthropic",
    async () => {
      postAbort.abort(new Error("aborted after oauth.refresh()"));
      return { type: "oauth", access: "acc-4", refresh: "ref-4", expires: Date.now() + 3_600_000 };
    },
    { signal: postAbort.signal },
  );
  assert.equal(res3?.type === "oauth" ? res3.refresh : "", "ref-4");
  assert.equal((await bStore.getCredentialsRegistry()).credentials[0]?.recordVersion, 4);
  assert.equal(existsSync(journalPath), false);
});

test("#11 RaftCredentialStore: non-version StageConflictError, fresh non-existent agentDir, encrypted journal overlay, pre-open hydrate flush, and reusable stop()", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hecatos-raft-journal-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { bStore, lead, ownerToken, masterKey } = await setupBoundClusterStore("c-journal");

  // 1) Non-existent nested agentDir: loadJournalOnce()/read() must NOT throw or needlessly create dir,
  //    and modify() outage MUST create parent dir before acquireOsLock!
  const missingAgentDir = join(dir, "fresh-nonexistent-agent", "nested");
  const localAuthPath = join(missingAgentDir, "auth.json");
  const expectedJournalPath = `${localAuthPath}.refresh-journal.json`;
  const origUpsert = bStore.upsertCredential.bind(bStore);

  let executable = true;
  let token: string | undefined = ownerToken;
  const store1 = new RaftCredentialStore({
    store: bStore,
    masterKey,
    getClusterId: () => lead.clusterId,
    getOwnerToken: () => token,
    isExecutable: () => executable,
    assertDispatchReady: async () => {
      if (!executable || !token) throw new Error("not leader");
    },
    localFallbackPath: localAuthPath,
    maxCommitAttempts: 2,
    commitRetryBaseMs: 5,
    commitRetryMaxMs: 10,
    pendingFlushDelayMs: 25,
  });
  t.after(() => store1.stop());

  await store1.hydrate();
  assert.equal(await store1.read("anthropic"), undefined);
  assert.equal(existsSync(join(dir, "fresh-nonexistent-agent")), false, "loadJournalOnce must not create directories when journal is absent");

  // Non-version StageConflictError ("stale owner token" / "host activation lease has expired") MUST fail immediately (1 call) & keep encrypted journal!
  let conflictCalls = 0;
  bStore.upsertCredential = async () => {
    conflictCalls++;
    throw new StageConflictError("stale owner token");
  };
  await assert.rejects(
    () =>
      store1.modify("anthropic", async () => ({
        type: "oauth",
        access: "ACCESS-SUPER-V1",
        refresh: "REFRESH-SUPER-V1",
        expires: Date.now() + 3_600_000,
      })),
    StageCommitUnavailableError,
  );
  assert.equal(conflictCalls, 1, "non-version StageConflictError must immediately treat as leadership loss without CAS retries");
  assert.equal(existsSync(expectedJournalPath), true, "encrypted journal must exist after non-version StageConflictError");

  // Also check "host activation lease has expired" non-version conflict!
  store1.stop();
  let leaseCalls = 0;
  bStore.upsertCredential = async () => {
    leaseCalls++;
    throw new StageConflictError("host activation lease has expired");
  };
  await assert.rejects(
    () =>
      store1.modify("openai", async () => ({
        type: "api_key",
        key: "SK-LEASE-TEST",
      })),
    StageCommitUnavailableError,
  );
  assert.equal(leaseCalls, 1);

  // Verify 0o600 permissions + ZERO plaintext in recovery journal!
  if (process.platform !== "win32") {
    const st = await stat(expectedJournalPath);
    assert.equal(st.mode & 0o777, 0o600, "recovery journal must have 0600 permissions");
  }
  const journalRaw = await readFile(expectedJournalPath, "utf8");
  for (const secret of ["ACCESS-SUPER-V1", "REFRESH-SUPER-V1", "SK-LEASE-TEST"]) {
    assert.equal(journalRaw.includes(secret), false, `recovery journal leaked plaintext secret ${secret}`);
  }

  // list() must include baseRecordVersion=0 pending entries, and read() must overlay pending even during outage!
  const listedPending = await store1.list();
  assert.deepEqual(
    listedPending.map((c) => c.providerId).sort(),
    ["anthropic", "openai"],
  );
  const overlaid = await store1.read("anthropic");
  assert.equal(overlaid?.type === "oauth" ? overlaid.refresh : "", "REFRESH-SUPER-V1");

  // 2) Crash/restart: new RaftCredentialStore with isExecutable() === false (pre-runtime.open) flushes journal on hydrate()!
  store1.stop();
  bStore.upsertCredential = origUpsert;
  // Also test follower hydrate (getOwnerToken === undefined) still calls loadJournalOnce() cleanly without flushing yet.
  let followerToken: string | undefined = undefined;
  const followerStore = new RaftCredentialStore({
    store: bStore,
    masterKey,
    getClusterId: () => lead.clusterId,
    getOwnerToken: () => followerToken,
    isExecutable: () => false,
    assertDispatchReady: async () => {
      throw new Error("must not call assertDispatchReady in hydrate()");
    },
    localFallbackPath: localAuthPath,
  });
  t.after(() => followerStore.stop());
  await followerStore.hydrate();
  assert.equal((await bStore.getCredentialsRegistry()).credentials.length, 0, "follower hydrate loads journal without writing to Raft");
  assert.equal((await followerStore.read("anthropic"))?.type === "oauth" ? (await followerStore.read("anthropic") as any).refresh : "", "REFRESH-SUPER-V1");

  // Promote (ownerToken set, executable STILL false pre-open) -> hydrate() flushes to Raft BEFORE open!
  followerToken = ownerToken;
  await followerStore.hydrate();
  const afterHydrateReg = await bStore.getCredentialsRegistry();
  assert.equal(afterHydrateReg.credentials.length, 2);
  assert.equal(existsSync(expectedJournalPath), false, "journal must be unlinked after pre-open hydrate flush");

  // 2b) Follower/pre-open read() & list() overlay for baseRecordVersion >= 1 when cache is empty OR lagging!
  bStore.upsertCredential = async () => {
    throw new Error("stage service HTTP 503: temporary outage during V1->V2 refresh");
  };
  await assert.rejects(
    () =>
      store1.modify("anthropic", async () => ({
        type: "oauth",
        access: "ACCESS-SUPER-V2",
        refresh: "REFRESH-SUPER-V2",
        expires: Date.now() + 7_200_000,
      })),
    (err: unknown) => err instanceof StageCommitUnavailableError,
  );
  store1.stop();
  assert.equal(existsSync(expectedJournalPath), true, "V1->V2 refresh failure must persist encrypted journal");

  // Empty-cache follower store (getOwnerToken=undefined, isExecutable=false) must still overlay pending V2 (baseRecordVersion=1)!
  const emptyFollowerV2 = new RaftCredentialStore({
    store: bStore,
    masterKey,
    getClusterId: () => lead.clusterId,
    getOwnerToken: () => undefined,
    isExecutable: () => false,
    assertDispatchReady: async () => {
      throw new Error("must not call assertDispatchReady");
    },
    localFallbackPath: localAuthPath,
  });
  t.after(() => emptyFollowerV2.stop());
  await emptyFollowerV2.hydrate();
  const emptyFollowerRead = await emptyFollowerV2.read("anthropic");
  assert.equal(
    emptyFollowerRead?.type === "oauth" ? emptyFollowerRead.refresh : "",
    "REFRESH-SUPER-V2",
    "empty-cache follower read() must return journaled pending credential for baseRecordVersion >= 1",
  );
  const emptyFollowerList = await emptyFollowerV2.list();
  assert.equal(emptyFollowerList.some((c) => c.providerId === "anthropic"), true);

  // Restore Raft upsert and flush V1->V2 cleanly before proceeding to step 3.
  bStore.upsertCredential = origUpsert;
  await followerStore.hydrate();
  const afterV2Flush = await followerStore.read("anthropic");
  assert.equal(afterV2Flush?.type === "oauth" ? afterV2Flush.refresh : "", "REFRESH-SUPER-V2");
  assert.equal(existsSync(expectedJournalPath), false, "journal unlinked after V1->V2 hydrate flush");
  followerStore.stop();

  // 3) Background schedulePendingFlush() + reusable stop() across leader->follower->leader failover!
  let outage = true;
  bStore.upsertCredential = async (req, tok) => {
    if (outage) throw new Error("stage service HTTP 503: outage");
    return origUpsert(req, tok);
  };
  const bgStore = new RaftCredentialStore({
    store: bStore,
    masterKey,
    getClusterId: () => lead.clusterId,
    getOwnerToken: () => token,
    isExecutable: () => executable,
    assertDispatchReady: async () => {
      if (!executable || !token) throw new Error("not leader");
    },
    localFallbackPath: localAuthPath,
    maxCommitAttempts: 2,
    commitRetryBaseMs: 5,
    commitRetryMaxMs: 10,
    pendingFlushDelayMs: 20,
  });
  t.after(() => bgStore.stop());

  // Outage #1 -> stop() cancels timer cleanly while demoted (must NOT flush while stopped!)
  await assert.rejects(
    () =>
      bgStore.modify("anthropic", async () => ({
        type: "oauth",
        access: "ACCESS-BG-1",
        refresh: "REFRESH-BG-1",
        expires: Date.now() + 3_600_000,
      })),
    StageCommitUnavailableError,
  );
  bgStore.stop();
  outage = false;
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(existsSync(expectedJournalPath), true, "stop() must cancel scheduled flush timer");

  // Re-promote (hydrate flushes pending #1), then outage #2 -> schedulePendingFlush() STILL works after stop()!
  await bgStore.hydrate();
  assert.equal(existsSync(expectedJournalPath), false);

  outage = true;
  await assert.rejects(
    () =>
      bgStore.modify("anthropic", async () => ({
        type: "oauth",
        access: "ACCESS-BG-2",
        refresh: "REFRESH-BG-2",
        expires: Date.now() + 3_600_000,
      })),
    StageCommitUnavailableError,
  );
  outage = false;
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline && existsSync(expectedJournalPath)) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(existsSync(expectedJournalPath), false, "reusable stop() must allow schedulePendingFlush() after re-promotion");
  assert.equal((await bgStore.read("anthropic"))?.type === "oauth" ? (await bgStore.read("anthropic") as any).refresh : "", "REFRESH-BG-2");
});

test("#11 RaftCredentialStore: 10-way concurrent read()+modify() singleflight, reentrancy, abort cleanup, stale journal protection, undecryptable skip, and delete() purge", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hecatos-raft-singleflight-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { bStore, lead, ownerToken, masterKey } = await setupBoundClusterStore("c-singleflight");
  const journalPath = join(dir, "auth.json.refresh-journal.json");

  await bStore.upsertCredential(
    {
      expectedRecordVersion: 0,
      record: encryptCredentialRecord(
        "anthropic",
        { type: "oauth", access: "expired-acc", refresh: "ref-expired", expires: 100 },
        masterKey,
        lead.clusterId,
      ),
    },
    ownerToken,
  );

  const credStore = new RaftCredentialStore({
    store: bStore,
    masterKey,
    getClusterId: () => lead.clusterId,
    getOwnerToken: () => ownerToken,
    isExecutable: () => true,
    assertDispatchReady: async () => {},
    recoveryJournalPath: journalPath,
    maxCommitAttempts: 4,
    commitRetryBaseMs: 5,
    commitRetryMaxMs: 20,
  });
  t.after(() => credStore.stop());

  // 1) 10-way concurrent read() + modify() singleflight -> refresh runs ONCE and NO reader sees dead expired-acc!
  let refreshCount = 0;
  const refreshModifies = Array.from({ length: 10 }, () =>
    credStore.modify("anthropic", async (cur) => {
      if (cur?.type === "oauth" && cur.expires > Date.now() + 60_000) {
        return undefined;
      }
      refreshCount++;
      await new Promise((r) => setTimeout(r, 35));
      return { type: "oauth", access: "fresh-acc", refresh: "ref-fresh", expires: Date.now() + 3_600_000 };
    }),
  );
  // Concurrent reads launched while modify #1 is actively refreshing!
  const concurrentReads = Array.from({ length: 10 }, () => credStore.read("anthropic"));
  const [modResults, readResults] = await Promise.all([Promise.all(refreshModifies), Promise.all(concurrentReads)]);
  assert.equal(refreshCount, 1, "10-way concurrent modify() must only refresh once");
  for (const r of [...modResults, ...readResults]) {
    assert.equal(r?.type === "oauth" ? r.access : "", "fresh-acc", "every concurrent caller must observe fresh-acc, never dead token");
  }

  // 2) Reentrant read() inside modify() fn MUST NOT self-deadlock, AND aborted + completed read() remove their abort listener!
  const acWait = new AbortController();
  let addedAbortListeners = 0;
  let removedAbortListeners = 0;
  const origAdd = acWait.signal.addEventListener.bind(acWait.signal);
  const origRemove = acWait.signal.removeEventListener.bind(acWait.signal);
  acWait.signal.addEventListener = ((type: string, listener: any, opts?: any) => {
    if (type === "abort") addedAbortListeners++;
    return origAdd(type, listener, opts);
  }) as any;
  acWait.signal.removeEventListener = ((type: string, listener: any, opts?: any) => {
    if (type === "abort") removedAbortListeners++;
    return origRemove(type, listener, opts);
  }) as any;

  let enteredFn!: () => void;
  const fnEntered = new Promise<void>((r) => { enteredFn = r; });
  let releaseFn!: () => void;
  const fnGate = new Promise<void>((r) => { releaseFn = r; });

  const blockingModify = credStore.modify("anthropic", async () => {
    enteredFn();
    const insideRead = await credStore.read("anthropic");
    assert.equal(insideRead?.type === "oauth" ? insideRead.access : "", "fresh-acc");
    await fnGate;
    return undefined;
  });
  await fnEntered;
  const completedReadAc = new AbortController();
  let completedAdded = 0;
  let completedRemoved = 0;
  const origCompAdd = completedReadAc.signal.addEventListener.bind(completedReadAc.signal);
  const origCompRemove = completedReadAc.signal.removeEventListener.bind(completedReadAc.signal);
  completedReadAc.signal.addEventListener = ((type: string, l: any, o?: any) => {
    if (type === "abort") completedAdded++;
    return origCompAdd(type, l, o);
  }) as any;
  completedReadAc.signal.removeEventListener = ((type: string, l: any, o?: any) => {
    if (type === "abort") completedRemoved++;
    return origCompRemove(type, l, o);
  }) as any;

  const abortedRead = credStore.read("anthropic", { signal: acWait.signal });
  const completedRead = credStore.read("anthropic", { signal: completedReadAc.signal });
  await new Promise((r) => setTimeout(r, 5));
  acWait.abort(new Error("reader cancelled"));
  await assert.rejects(() => abortedRead, /reader cancelled/);
  assert.ok(addedAbortListeners >= 1 && removedAbortListeners === addedAbortListeners, "aborted read() must remove abort listener in finally");
  releaseFn();
  await blockingModify;
  await completedRead;
  assert.ok(completedAdded >= 1 && completedRemoved === completedAdded, "completed read() must remove abort listener in finally");

  // 3) Pre-fn reconciliation: unflushed pending entry from outage is reconciled BEFORE fn(current) runs!
  const origUpsert = bStore.upsertCredential.bind(bStore);
  let failWrites = true;
  bStore.upsertCredential = async (req, tok) => {
    if (failWrites) throw new Error("transient outage");
    return origUpsert(req, tok);
  };
  await assert.rejects(
    () =>
      credStore.modify("anthropic", async () => ({
        type: "oauth",
        access: "pending-v2-acc",
        refresh: "pending-v2-ref",
        expires: Date.now() + 3_600_000,
      })),
    StageCommitUnavailableError,
  );
  failWrites = false;
  let seenByFn: string | undefined;
  let postOutageRefreshes = 0;
  const reconciledMod = await credStore.modify("anthropic", async (cur) => {
    seenByFn = cur?.type === "oauth" ? cur.refresh : undefined;
    if (cur?.type === "oauth" && cur.expires > Date.now() + 60_000) return undefined;
    postOutageRefreshes++;
    return cur;
  });
  assert.equal(seenByFn, "pending-v2-ref", "pre-fn reconciliation must pass pending token, not dead Raft token");
  assert.equal(postOutageRefreshes, 0);
  assert.equal(reconciledMod?.type === "oauth" ? reconciledMod.refresh : "", "pending-v2-ref");

  // 4) Stale journal (baseRecordVersion=currentVer) MUST NOT clobber newer Raft V+1 and unlinks journal when empty,
  //    AND undecryptable entry warns & skips without breaking healthy entry!
  const currentReg = await bStore.getCredentialsRegistry();
  const currentVer = currentReg.credentials[0]!.recordVersion; // 2
  const newerRec = encryptCredentialRecord(
    "anthropic",
    { type: "oauth", access: "raft-newer-acc", refresh: "raft-newer-ref", expires: Date.now() + 7_200_000 },
    masterKey,
    lead.clusterId,
  );
  await origUpsert({ expectedRecordVersion: currentVer, record: newerRec }, ownerToken);

  await writeFile(
    journalPath,
    JSON.stringify({
      version: 1,
      entries: [
        {
          clusterId: lead.clusterId,
          providerId: "anthropic",
          baseRecordVersion: currentVer, // stale! Raft is already currentVer + 1
          record: encryptCredentialRecord(
            "anthropic",
            { type: "oauth", access: "stale-journal-acc", refresh: "stale-journal-ref", expires: 1 },
            masterKey,
            lead.clusterId,
          ),
        },
      ],
    }),
    { mode: 0o600 },
  );
  const staleTester = new RaftCredentialStore({
    store: bStore,
    masterKey,
    getClusterId: () => lead.clusterId,
    getOwnerToken: () => ownerToken,
    isExecutable: () => true,
    assertDispatchReady: async () => {},
    recoveryJournalPath: journalPath,
  });
  t.after(() => staleTester.stop());
  await staleTester.hydrate();
  const afterStale = await staleTester.read("anthropic");
  assert.equal(afterStale?.type === "oauth" ? afterStale.refresh : "", "raft-newer-ref", "stale journal must NOT clobber newer Raft record");
  assert.equal(existsSync(journalPath), false, "stale journal entry must be unlinked once Raft supersedes it");

  // Undecryptable journal entry logs console.warn and skips without breaking healthy entries in the same journal.
  const warnJournalPath = join(dir, "warn-journal.json");
  const wrongKey = parseCredentialsMasterKey(randomBytes(32).toString("hex"));
  await writeFile(
    warnJournalPath,
    JSON.stringify({
      version: 1,
      entries: [
        {
          clusterId: lead.clusterId,
          providerId: "anthropic",
          baseRecordVersion: currentVer + 1,
          record: encryptCredentialRecord(
            "anthropic",
            { type: "oauth", access: "healthy-after-warn-acc", refresh: "healthy-after-warn-ref", expires: Date.now() + 7_200_000 },
            masterKey,
            lead.clusterId,
          ),
        },
        {
          clusterId: lead.clusterId,
          providerId: "broken-journal-prov",
          baseRecordVersion: 0,
          record: encryptCredentialRecord("broken-journal-prov", { type: "api_key", key: "bad" }, wrongKey, lead.clusterId),
        },
      ],
    }),
    { mode: 0o600 },
  );

  const warned: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: any[]) => {
    warned.push(args.map(String).join(" "));
  };
  try {
    const warnTester = new RaftCredentialStore({
      store: bStore,
      masterKey,
      getClusterId: () => lead.clusterId,
      getOwnerToken: () => ownerToken,
      isExecutable: () => true,
      assertDispatchReady: async () => {},
      recoveryJournalPath: warnJournalPath,
    });
    t.after(() => warnTester.stop());
    await warnTester.hydrate();
    const recovered = await warnTester.read("anthropic");
    assert.equal(recovered?.type === "oauth" ? recovered.refresh : "", "healthy-after-warn-ref");
    assert.ok(warned.some((w) => w.includes("broken-journal-prov")), "undecryptable journal entry must log console.warn");
    const remainingJournal = await readFile(warnJournalPath, "utf8");
    assert.equal(remainingJournal.includes("anthropic"), false, "flushed anthropic entry must be removed from journal");
  } finally {
    console.warn = origWarn;
  }

  // 5) delete() purges pending recovery journal!
  failWrites = true;
  bStore.upsertCredential = async (req, tok) => {
    if (failWrites) throw new Error("outage before delete");
    return origUpsert(req, tok);
  };
  await assert.rejects(
    () =>
      credStore.modify("anthropic", async () => ({
        type: "oauth",
        access: "to-be-deleted",
        refresh: "ref-del",
        expires: Date.now() + 3_600_000,
      })),
    StageCommitUnavailableError,
  );
  assert.equal(existsSync(journalPath), true);
  failWrites = false;
  await credStore.delete("anthropic");
  assert.equal(existsSync(journalPath), false, "delete() must purge pending recovery journal");
  assert.equal(await credStore.read("anthropic"), undefined);

  // 6) End-to-end pi-ai createPiAiLlmProvider getAuth() 10-way concurrent OAuth refresh + ModelsError wrapping StageCommitUnavailableError!
  const oauthModel: Model<any> = {
    id: "pi-ai-oauth-test",
    name: "PiAi OAuth Test",
    api: "openai-completions",
    provider: "custom-oauth",
    baseUrl: "https://invalid.local",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 32000,
    maxTokens: 1000,
  };
  const piAiJournal = join(dir, "pi-ai-oauth.refresh-journal.json");
  let piAiOutage = false;
  bStore.upsertCredential = async (req, tok) => {
    if (piAiOutage) throw new Error("stage service HTTP 503: pi-ai outage");
    return origUpsert(req, tok);
  };
  const piAiCredStore = new RaftCredentialStore({
    store: bStore,
    masterKey,
    getClusterId: () => lead.clusterId,
    getOwnerToken: () => ownerToken,
    isExecutable: () => true,
    assertDispatchReady: async () => {},
    recoveryJournalPath: piAiJournal,
    maxCommitAttempts: 2,
    commitRetryBaseMs: 5,
    commitRetryMaxMs: 10,
  });
  t.after(() => piAiCredStore.stop());
  await piAiCredStore.modify("custom-oauth", async () => ({
    type: "oauth",
    access: "pi-exp-acc",
    refresh: "pi-exp-ref",
    expires: 100,
  }));
  const piAiProvider = await createPiAiLlmProvider({
    agentDir: dir,
    credentials: piAiCredStore,
    modelsPath: null,
  });
  let providerOAuthCalls = 0;
  piAiProvider.models.setProvider({
    id: "custom-oauth",
    name: "Custom OAuth",
    baseUrl: "https://invalid.local",
    auth: {
      oauth: {
        name: "Custom OAuth",
        login: async () => ({ type: "oauth", access: "a", refresh: "r", expires: Date.now() + 3_600_000 }),
        refresh: async (cred) => {
          providerOAuthCalls++;
          await new Promise((r) => setTimeout(r, 25));
          return {
            type: "oauth",
            access: `pi-rot-acc-${providerOAuthCalls}`,
            refresh: `pi-rot-ref-${providerOAuthCalls}`,
            expires: cred.refresh === "pi-exp-ref" ? 200 : Date.now() + 3_600_000,
          };
        },
        toAuth: async (cred) => ({ apiKey: cred.access }),
      },
    },
    getModels: () => [oauthModel],
    stream: (() => { throw new Error("unused"); }) as any,
    streamSimple: (() => { throw new Error("unused"); }) as any,
  });
  // First 10-way concurrent getAuth() hits outage on commit -> refreshes ONCE, durably journals pi-rot-ref-1, throws ModelsError("auth", { cause: StageCommitUnavailableError })!
  piAiOutage = true;
  const results = await Promise.allSettled(Array.from({ length: 10 }, () => piAiProvider.getAuth(oauthModel)));
  assert.ok(results.some((r) => r.status === "rejected"), "outage commit failure must propagate ModelsError");
  const rejectedReasons = results.filter((r): r is PromiseRejectedResult => r.status === "rejected").map((r) => r.reason);
  assert.ok(
    rejectedReasons.some((err) => err?.code === "auth" && err?.cause instanceof StageCommitUnavailableError),
    "pi-ai must wrap StageCommitUnavailableError inside ModelsError(auth)",
  );
  assert.equal(providerOAuthCalls, 1, "10-way concurrent getAuth() during outage must only call oauth.refresh once");
  assert.equal(existsSync(piAiJournal), true);
  // Outage heals -> next getAuth() flushes pi-rot-ref-1 to Raft & derives rotated token without re-calling oauth.refresh() with old pi-exp-ref!
  piAiOutage = false;
  const finalAuth = await piAiProvider.getAuth(oauthModel);
  assert.equal(finalAuth?.auth.apiKey, "pi-rot-acc-2");
  assert.equal(existsSync(piAiJournal), false);
});

test("N2 RaftCredentialStore ABA divergence: v=3 -> delete -> v=1, v=1 nonceA -> delete -> v=1 nonceB, and corrupt foreign Raft state on hydrate()", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hecatos-raft-aba-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { bStore, lead, ownerToken, masterKey } = await setupBoundClusterStore("c-aba");
  const origUpsert = bStore.upsertCredential.bind(bStore);

  // 1) v=3 -> delete -> v=1: hydrate(), read(), list(), and modify() all discard stale journal and preserve new v=1!
  for (let ver = 0; ver < 3; ver++) {
    await bStore.upsertCredential(
      {
        expectedRecordVersion: ver,
        record: encryptCredentialRecord(
          "anthropic",
          { type: "oauth", access: `acc-v${ver + 1}`, refresh: `ref-v${ver + 1}`, expires: 100 },
          masterKey,
          lead.clusterId,
        ),
      },
      ownerToken,
    );
  }
  const regV3 = await bStore.getCredentialsRegistry();
  const v3Nonce = regV3.credentials.find((r) => r.providerId === "anthropic")!.nonceB64;

  const journalV3 = join(dir, "aba-v3.refresh-journal.json");
  let failWrites = true;
  bStore.upsertCredential = async (req, tok) => {
    if (failWrites) throw new Error("stage service HTTP 503: outage at v=3");
    return origUpsert(req, tok);
  };
  const storeV3 = new RaftCredentialStore({
    store: bStore,
    masterKey,
    getClusterId: () => lead.clusterId,
    getOwnerToken: () => ownerToken,
    isExecutable: () => true,
    assertDispatchReady: async () => {},
    recoveryJournalPath: journalV3,
    maxCommitAttempts: 2,
    commitRetryBaseMs: 5,
    commitRetryMaxMs: 10,
  });
  t.after(() => storeV3.stop());
  await assert.rejects(
    () =>
      storeV3.modify("anthropic", async () => ({
        type: "oauth",
        access: "stale-pending-v3-acc",
        refresh: "stale-pending-v3-ref",
        expires: Date.now() + 3_600_000,
      })),
    StageCommitUnavailableError,
  );
  storeV3.stop();

  const diskV3 = JSON.parse(await readFile(journalV3, "utf8"));
  assert.equal(diskV3.entries[0]?.baseRecordVersion, 3);
  assert.equal(diskV3.entries[0]?.baseNonceB64, v3Nonce);

  // Delete v=3 and re-login with a brand new credential at v=1 (type: api_key to verify list/read provenance).
  bStore.upsertCredential = origUpsert;
  await bStore.deleteCredential({ providerId: "anthropic", expectedRecordVersion: 3 }, ownerToken);
  await bStore.upsertCredential(
    {
      expectedRecordVersion: 0,
      record: encryptCredentialRecord("anthropic", { type: "api_key", key: "sk-relogin-v1" }, masterKey, lead.clusterId),
    },
    ownerToken,
  );

  // Fresh store hydrate() must NOT throw/retry against mismatched v=1 and must discard obsolete v=3 journal!
  const hydrateV1 = new RaftCredentialStore({
    store: bStore,
    masterKey,
    getClusterId: () => lead.clusterId,
    getOwnerToken: () => ownerToken,
    isExecutable: () => true,
    assertDispatchReady: async () => {},
    recoveryJournalPath: journalV3,
  });
  t.after(() => hydrateV1.stop());
  await hydrateV1.hydrate();
  assert.equal(existsSync(journalV3), false, "hydrate() must discard obsolete v=3 journal after delete + re-login");
  assert.deepEqual(await hydrateV1.read("anthropic"), { type: "api_key", key: "sk-relogin-v1" });

  // Also check live in-memory storeV3 (before hydrate) across list(), read(), and modify()!
  assert.deepEqual(await storeV3.list(), [{ providerId: "anthropic", type: "api_key" }]);
  assert.deepEqual(await storeV3.read("anthropic"), { type: "api_key", key: "sk-relogin-v1" });
  let seenByModifyV1: unknown;
  await storeV3.modify("anthropic", async (cur) => {
    seenByModifyV1 = cur;
    return undefined;
  });
  assert.deepEqual(seenByModifyV1, { type: "api_key", key: "sk-relogin-v1" });

  // 2) Same-version ABA: v=1 nonceA -> delete -> v=1 nonceB!
  await bStore.upsertCredential(
    {
      expectedRecordVersion: 0,
      record: encryptCredentialRecord(
        "openai",
        { type: "oauth", access: "oa-v1-a", refresh: "oa-ref-a", expires: 100 },
        masterKey,
        lead.clusterId,
      ),
    },
    ownerToken,
  );
  const nonceARec = (await bStore.getCredentialsRegistry()).credentials.find((r) => r.providerId === "openai")!;
  assert.equal(nonceARec.recordVersion, 1);

  const journalNonce = join(dir, "aba-nonce.refresh-journal.json");
  failWrites = true;
  bStore.upsertCredential = async (req, tok) => {
    if (failWrites) throw new Error("stage service HTTP 503: outage at v=1 nonceA");
    return origUpsert(req, tok);
  };
  const storeNonceA = new RaftCredentialStore({
    store: bStore,
    masterKey,
    getClusterId: () => lead.clusterId,
    getOwnerToken: () => ownerToken,
    isExecutable: () => true,
    assertDispatchReady: async () => {},
    recoveryJournalPath: journalNonce,
    maxCommitAttempts: 2,
    commitRetryBaseMs: 5,
    commitRetryMaxMs: 10,
  });
  t.after(() => storeNonceA.stop());
  await assert.rejects(
    () =>
      storeNonceA.modify("openai", async () => ({
        type: "oauth",
        access: "stale-refresh-nonceA",
        refresh: "stale-ref-nonceA",
        expires: Date.now() + 3_600_000,
      })),
    StageCommitUnavailableError,
  );
  storeNonceA.stop();

  const diskNonceA = JSON.parse(await readFile(journalNonce, "utf8"));
  assert.equal(diskNonceA.entries[0]?.baseRecordVersion, 1);
  assert.equal(diskNonceA.entries[0]?.baseNonceB64, nonceARec.nonceB64);

  // Delete openai v=1 and re-login at v=1 with nonceB!
  bStore.upsertCredential = origUpsert;
  await bStore.deleteCredential({ providerId: "openai", expectedRecordVersion: 1 }, ownerToken);
  await bStore.upsertCredential(
    {
      expectedRecordVersion: 0,
      record: encryptCredentialRecord("openai", { type: "api_key", key: "sk-relogin-nonceB" }, masterKey, lead.clusterId),
    },
    ownerToken,
  );
  const nonceBRec = (await bStore.getCredentialsRegistry()).credentials.find((r) => r.providerId === "openai")!;
  assert.equal(nonceBRec.recordVersion, 1);
  assert.notEqual(nonceBRec.nonceB64, nonceARec.nonceB64);

  // list() on fresh reader with stale journal must see Raft nonceB (api_key), not stale pending oauth!
  const storeNonceList = new RaftCredentialStore({
    store: bStore,
    masterKey,
    getClusterId: () => lead.clusterId,
    getOwnerToken: () => ownerToken,
    isExecutable: () => true,
    assertDispatchReady: async () => {},
    recoveryJournalPath: journalNonce,
  });
  t.after(() => storeNonceList.stop());
  const listedNonce = await storeNonceList.list();
  assert.deepEqual(
    listedNonce.find((c) => c.providerId === "openai"),
    { providerId: "openai", type: "api_key" },
  );

  // hydrate() must discard obsolete nonceA journal and NEVER overwrite nonceB in Raft!
  let upsertCallsDuringHydrate = 0;
  bStore.upsertCredential = async (req, tok) => {
    upsertCallsDuringHydrate++;
    return origUpsert(req, tok);
  };
  await storeNonceList.hydrate();
  bStore.upsertCredential = origUpsert;
  assert.equal(upsertCallsDuringHydrate, 0, "hydrate() must never call upsertCredential when baseNonceB64 diverged");
  assert.equal(existsSync(journalNonce), false, "hydrate() must discard obsolete nonceA journal");
  assert.deepEqual(await storeNonceList.read("openai"), { type: "api_key", key: "sk-relogin-nonceB" });

  // Also test mid-commitModifyPendingLoop ABA: v=1 nonceB replaces v=1 nonceC right before attempt 0 upsert fails!
  let injectMidModifyAba = true;
  bStore.upsertCredential = async (req, tok) => {
    if (injectMidModifyAba && req.record.providerId === "openai") {
      injectMidModifyAba = false;
      await bStore.deleteCredential({ providerId: "openai", expectedRecordVersion: 1 }, tok);
      await origUpsert(
        {
          expectedRecordVersion: 0,
          record: encryptCredentialRecord("openai", { type: "api_key", key: "sk-concurrent-relogin-nonceC" }, masterKey, lead.clusterId),
        },
        tok,
      );
      throw new StageConflictError(`credential "openai" version conflict: simulated ABA`);
    }
    return origUpsert(req, tok);
  };
  const midModifyStore = new RaftCredentialStore({
    store: bStore,
    masterKey,
    getClusterId: () => lead.clusterId,
    getOwnerToken: () => ownerToken,
    isExecutable: () => true,
    assertDispatchReady: async () => {},
    recoveryJournalPath: journalNonce,
    maxCommitAttempts: 3,
    commitRetryBaseMs: 5,
    commitRetryMaxMs: 10,
  });
  t.after(() => midModifyStore.stop());
  let seenMidModify: unknown[] = [];
  const midRes = await midModifyStore.modify("openai", async (cur) => {
    seenMidModify.push(cur);
    if (cur?.type === "api_key" && cur.key === "sk-concurrent-relogin-nonceC") {
      return undefined;
    }
    return { type: "api_key", key: "sk-stale-attempt-0" };
  });
  bStore.upsertCredential = origUpsert;
  assert.equal(seenMidModify.length, 2);
  assert.deepEqual(midRes, { type: "api_key", key: "sk-concurrent-relogin-nonceC" });
  assert.deepEqual(await midModifyStore.read("openai"), { type: "api_key", key: "sk-concurrent-relogin-nonceC" });

  // 3) Undecryptable foreign Raft state on divergence must NOT brick hydrate()!
  const wrongKey = parseCredentialsMasterKey(randomBytes(32).toString("hex"));
  const foreignJournal = join(dir, "foreign-corrupt.refresh-journal.json");
  await writeFile(
    foreignJournal,
    JSON.stringify({
      version: 1,
      entries: [
        {
          clusterId: lead.clusterId,
          providerId: "foreign-prov",
          baseRecordVersion: 3,
          baseNonceB64: "deadbeef",
          record: encryptCredentialRecord("foreign-prov", { type: "api_key", key: "sk-pending" }, masterKey, lead.clusterId),
        },
      ],
    }),
    { mode: 0o600 },
  );
  await origUpsert(
    {
      expectedRecordVersion: 0,
      record: encryptCredentialRecord("foreign-prov", { type: "api_key", key: "sk-foreign" }, wrongKey, lead.clusterId),
    },
    ownerToken,
  );
  const foreignStore = new RaftCredentialStore({
    store: bStore,
    masterKey,
    getClusterId: () => lead.clusterId,
    getOwnerToken: () => ownerToken,
    isExecutable: () => true,
    assertDispatchReady: async () => {},
    recoveryJournalPath: foreignJournal,
  });
  t.after(() => foreignStore.stop());
  await foreignStore.hydrate();
  assert.equal(existsSync(foreignJournal), false, "hydrate() must discard obsolete journal even if diverged Raft record is undecryptable");
});

test("N4 RaftCredentialStore: schedulePendingFlush exits ALS so timer serializes behind active modify()", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hecatos-raft-als-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { bStore, lead, ownerToken, masterKey } = await setupBoundClusterStore("c-als");
  const journalPath = join(dir, "als.refresh-journal.json");

  await bStore.upsertCredential(
    {
      expectedRecordVersion: 0,
      record: encryptCredentialRecord(
        "anthropic",
        { type: "oauth", access: "acc-init", refresh: "ref-init", expires: 100 },
        masterKey,
        lead.clusterId,
      ),
    },
    ownerToken,
  );

  const origUpsert = bStore.upsertCredential.bind(bStore);
  const origGetReg = bStore.getCredentialsRegistry.bind(bStore);
  let upsertCall = 0;
  let inActiveModifyUpsert = false;
  let concurrentRegFetchDuringModify = false;

  bStore.getCredentialsRegistry = async () => {
    if (inActiveModifyUpsert) {
      concurrentRegFetchDuringModify = true;
    }
    return origGetReg();
  };
  bStore.upsertCredential = async (req, tok) => {
    upsertCall++;
    if (upsertCall === 1) {
      throw new Error("stage service HTTP 503: outage scheduling timer");
    }
    if (upsertCall === 2) {
      inActiveModifyUpsert = true;
      await new Promise((r) => setTimeout(r, 70));
      inActiveModifyUpsert = false;
    }
    return origUpsert(req, tok);
  };

  const credStore = new RaftCredentialStore({
    store: bStore,
    masterKey,
    getClusterId: () => lead.clusterId,
    getOwnerToken: () => ownerToken,
    isExecutable: () => true,
    assertDispatchReady: async () => {},
    recoveryJournalPath: journalPath,
    maxCommitAttempts: 1,
    commitRetryBaseMs: 5,
    commitRetryMaxMs: 10,
    pendingFlushDelayMs: 15,
  });
  t.after(() => credStore.stop());

  // 1) modify #1 fails inside activeProviderContext -> schedules timer for 15ms via schedulePendingFlush().
  await assert.rejects(
    () =>
      credStore.modify("anthropic", async () => ({
        type: "oauth",
        access: "acc-pending-1",
        refresh: "ref-pending-1",
        expires: Date.now() + 3_600_000,
      })),
    StageCommitUnavailableError,
  );

  // 2) Immediately start modify #2, whose pre-fn flush holds enqueueProvider("anthropic") for 70ms (> 15ms timer).
  //    Because schedulePendingFlush exited ALS, the 15ms background flush MUST serialize behind modify #2!
  const res2 = await credStore.modify("anthropic", async (cur) => {
    assert.equal(cur?.type === "oauth" ? cur.refresh : "", "ref-pending-1");
    return {
      type: "oauth",
      access: "acc-mod-2",
      refresh: "ref-mod-2",
      expires: Date.now() + 7_200_000,
    };
  });
  await new Promise((r) => setTimeout(r, 40));

  assert.equal(
    concurrentRegFetchDuringModify,
    false,
    "background schedulePendingFlush timer MUST NOT bypass enqueueProvider via leaked AsyncLocalStorage context",
  );
  assert.equal(res2?.type === "oauth" ? res2.refresh : "", "ref-mod-2");
  assert.equal(existsSync(journalPath), false);
});

test("N4 RaftCredentialStore: nonce-CAS clearPendingEntry refuses to delete a newer pending entry with a different nonceB64", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hecatos-raft-nonce-cas-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { bStore, lead, ownerToken, masterKey } = await setupBoundClusterStore("c-nonce-cas");
  const journalPath = join(dir, "nonce-cas.refresh-journal.json");

  const origUpsert = bStore.upsertCredential.bind(bStore);
  let failWrites = true;
  bStore.upsertCredential = async (req, tok) => {
    if (failWrites) throw new Error("stage service HTTP 503: outage");
    return origUpsert(req, tok);
  };

  const credStore = new RaftCredentialStore({
    store: bStore,
    masterKey,
    getClusterId: () => lead.clusterId,
    getOwnerToken: () => ownerToken,
    isExecutable: () => true,
    assertDispatchReady: async () => {},
    recoveryJournalPath: journalPath,
    maxCommitAttempts: 1,
    commitRetryBaseMs: 5,
    commitRetryMaxMs: 10,
  });
  t.after(() => credStore.stop());

  await assert.rejects(
    () =>
      credStore.modify("anthropic", async () => ({
        type: "oauth",
        access: "old-pending-acc",
        refresh: "old-pending-ref",
        expires: Date.now() + 3_600_000,
      })),
    StageCommitUnavailableError,
  );
  credStore.stop();
  const firstNonce = JSON.parse(await readFile(journalPath, "utf8")).entries[0]!.record.nonceB64 as string;

  // Advance Raft to v=1 so the next failed modify records a new pending entry with a fresh nonceB64.
  await origUpsert(
    {
      expectedRecordVersion: 0,
      record: encryptCredentialRecord(
        "anthropic",
        { type: "oauth", access: "raft-v1-acc", refresh: "raft-v1-ref", expires: 100 },
        masterKey,
        lead.clusterId,
      ),
    },
    ownerToken,
  );
  await assert.rejects(
    () =>
      credStore.modify("anthropic", async () => ({
        type: "oauth",
        access: "new-pending-acc",
        refresh: "new-pending-ref",
        expires: Date.now() + 7_200_000,
      })),
    StageCommitUnavailableError,
  );
  credStore.stop();
  const secondNonce = JSON.parse(await readFile(journalPath, "utf8")).entries[0]!.record.nonceB64 as string;
  assert.notEqual(secondNonce, firstNonce);

  // Calling clearPendingEntry with the stale firstNonce MUST NOT remove the newer pending entry in memory or on disk!
  await (credStore as any).clearPendingEntry(lead.clusterId, "anthropic", firstNonce);
  assert.equal(existsSync(journalPath), true, "stale nonce must NOT unlink newer journal");
  assert.equal(JSON.parse(await readFile(journalPath, "utf8")).entries[0]!.record.nonceB64, secondNonce);

  const followerCheck = new RaftCredentialStore({
    store: bStore,
    masterKey,
    getClusterId: () => lead.clusterId,
    getOwnerToken: () => undefined,
    isExecutable: () => false,
    assertDispatchReady: async () => {},
    recoveryJournalPath: journalPath,
  });
  t.after(() => followerCheck.stop());
  await followerCheck.hydrate();
  const readAfterStaleClear = await followerCheck.read("anthropic");
  assert.equal(readAfterStaleClear?.type === "oauth" ? readAfterStaleClear.refresh : "", "new-pending-ref");

  // Calling clearPendingEntry with the matching secondNonce succeeds cleanly.
  await (credStore as any).clearPendingEntry(lead.clusterId, "anthropic", secondNonce);
  assert.equal(existsSync(journalPath), false);
});
