package brainservice

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/hashicorp/raft"
)

func openSingleNodeActivated(t *testing.T) (*Service, HostActivation) {
	t.Helper()
	svc, err := Open(Config{
		ClusterID:       "single-wave1",
		ReplicaID:       "r1",
		DataDir:         t.TempDir(),
		RaftAddress:     "127.0.0.1:0",
		Peers:           []Peer{{ID: "r1", RaftAddress: "127.0.0.1:0", HTTPURL: "http://127.0.0.1:0"}},
		BearerToken:     "wave1-tok",
		StartupMode:     "bootstrap",
		Bootstrap:       true,
		AllowSingleNode: true,
		ApplyTimeout:    3 * time.Second,
	})
	if err != nil {
		t.Fatalf("Open single node: %v", err)
	}
	t.Cleanup(func() { _ = svc.Close() })
	var lv LeadershipView
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		v, err := svc.Leadership(context.Background())
		if err == nil && v.Ready {
			lv = v
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if !lv.Ready {
		t.Fatal("single node did not become ready")
	}
	act, err := svc.BindHost(context.Background(), ActivationRequest{
		ClusterID: lv.ClusterID, ReplicaID: lv.ReplicaID, HostInstanceID: "host-1",
		LeadershipIndex: lv.Index, Term: lv.Term, BindNonce: strings.Repeat("a", 36), LeaseTTLMs: 30_000,
	})
	if err != nil {
		t.Fatalf("BindHost: %v", err)
	}
	return svc, act
}

func hasCapability(caps []string, want string) bool {
	for _, c := range caps {
		if c == want {
			return true
		}
	}
	return false
}

func TestSessionIDRejectsWhitespaceAndControlChars(t *testing.T) {
	svc, act := openSingleNodeActivated(t)
	ctx := context.Background()

	badIDs := []string{
		"",
		" leading",
		"trailing ",
		" both ",
		"\tleading-tab",
		"mid\nnewline",
		"mid\rcr",
		"mid\x00nul",
		"mid\x1fctrl",
		"mid\x7fdel",
	}
	for _, bad := range badIDs {
		if _, err := svc.CreateSession(ctx, Session{SessionID: bad, BranchID: "main", Config: json.RawMessage(`{}`)}, act.OwnerToken); err == nil {
			t.Fatalf("CreateSession(%q) unexpectedly succeeded", bad)
		} else {
			var pe *ProtocolError
			if !errors.As(err, &pe) || pe.Code != "STAGE_COMMIT_CONFLICT" {
				t.Fatalf("CreateSession(%q) err = %v, want STAGE_COMMIT_CONFLICT", bad, err)
			}
		}

		stage := makeStageForTest(t, "bad-sid-stage-"+fmt.Sprintf("%x", bad), bad, "main", "user_message", map[string]any{"role": "user", "content": "hi"})
		if _, err := svc.Commit(ctx, stage, 0, act.OwnerToken); err == nil {
			t.Fatalf("Commit(sessionId=%q) unexpectedly succeeded", bad)
		} else {
			var pe *ProtocolError
			if !errors.As(err, &pe) || pe.Code != "STAGE_COMMIT_CONFLICT" {
				t.Fatalf("Commit(sessionId=%q) err = %v, want STAGE_COMMIT_CONFLICT", bad, err)
			}
		}
	}

	// Valid sessionId succeeds.
	if _, err := svc.CreateSession(ctx, Session{SessionID: "valid-session-1", BranchID: "main", Config: json.RawMessage(`{}`)}, act.OwnerToken); err != nil {
		t.Fatalf("CreateSession(valid) failed: %v", err)
	}
}

func TestSessionCreatedIndexPersistsAcrossRecoveryAndDeleteRecreate(t *testing.T) {
	svc, act := openSingleNodeActivated(t)
	ctx := context.Background()

	const sid = "recreate-created-index-session"
	if _, err := svc.CreateSession(ctx, Session{SessionID: sid, BranchID: "main", Config: json.RawMessage(`{}`)}, act.OwnerToken); err != nil {
		t.Fatalf("CreateSession #1: %v", err)
	}
	rv1, err := svc.Recovery(ctx, sid, "main")
	if err != nil {
		t.Fatalf("Recovery #1: %v", err)
	}
	if rv1.CreatedIndex == 0 {
		t.Fatalf("expected RecoveryView.CreatedIndex > 0 after CreateSession, got 0")
	}

	s1 := makeStageForTest(t, "st-created-1", sid, "main", "user_message", map[string]any{"role": "user", "content": "first"})
	rc1, err := svc.Commit(ctx, s1, 0, act.OwnerToken)
	if err != nil {
		t.Fatalf("Commit s1: %v", err)
	}
	if rc1.Index <= rv1.CreatedIndex {
		t.Fatalf("expected stage index %d > createdIndex %d", rc1.Index, rv1.CreatedIndex)
	}

	// Snapshot + Restore must preserve CreatedIndex.
	snap, err := svc.fsm.Snapshot()
	if err != nil {
		t.Fatalf("Snapshot: %v", err)
	}
	var sink memSnapshotSink
	if err := snap.Persist(&sink); err != nil {
		t.Fatalf("Persist: %v", err)
	}
	restored := NewFSM(svc.cfg.ClusterID)
	if err := restored.Restore(io.NopCloser(bytes.NewReader(sink.buf.Bytes()))); err != nil {
		t.Fatalf("Restore: %v", err)
	}
	restored.mu.RLock()
	restoredView := restored.recoveryLocked(restored.data.Sessions[branchKey(sid, "main")])
	restored.mu.RUnlock()
	if restoredView.CreatedIndex != rv1.CreatedIndex {
		t.Fatalf("restored CreatedIndex = %d, want %d", restoredView.CreatedIndex, rv1.CreatedIndex)
	}

	// Delete and recreate with the exact same sessionId -> CreatedIndex advances strictly past rc1.Index.
	delRes, err := svc.DeleteSession(ctx, DeleteSessionRequest{SessionID: sid, BranchID: "main"}, act.OwnerToken)
	if err != nil || !delRes.Deleted {
		t.Fatalf("DeleteSession: %+v (%v)", delRes, err)
	}
	if _, err := svc.CreateSession(ctx, Session{SessionID: sid, BranchID: "main", Config: json.RawMessage(`{}`)}, act.OwnerToken); err != nil {
		t.Fatalf("CreateSession #2: %v", err)
	}
	rv2, err := svc.Recovery(ctx, sid, "main")
	if err != nil {
		t.Fatalf("Recovery #2: %v", err)
	}
	if rv2.CreatedIndex <= rc1.Index {
		t.Fatalf("recreated CreatedIndex = %d, want > prior stage index %d", rv2.CreatedIndex, rc1.Index)
	}
}

func TestMixedVersionThreeNodeVoterCapabilityIntersectionAndFailover(t *testing.T) {
	ctx := context.Background()
	nodes := make([]*Service, 3)
	cfgs := make([]Config, 3)
	servers := make([]*http.Server, 3)
	listeners := make([]net.Listener, 3)
	peers := make([]Peer, 3)

	var legacyMode atomic.Bool
	legacyMode.Store(true)

	for i := 0; i < 3; i++ {
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		listeners[i] = ln
		peers[i] = Peer{
			ID:          fmt.Sprintf("mv-%d", i),
			RaftAddress: freeAddress(t),
			HTTPURL:     "http://" + ln.Addr().String(),
		}
	}

	startNode := func(i int) {
		mode := "join"
		if i == 0 {
			mode = "bootstrap"
		}
		cfgs[i] = Config{
			ClusterID:          "mixed-version-cluster",
			ReplicaID:          peers[i].ID,
			DataDir:            t.TempDir(),
			RaftAddress:        peers[i].RaftAddress,
			Peers:              peers,
			BearerToken:        "mv-token",
			StartupMode:        mode,
			Bootstrap:          i == 0,
			HeartbeatTimeout:   250 * time.Millisecond,
			ElectionTimeout:    250 * time.Millisecond,
			LeaderLeaseTimeout: 180 * time.Millisecond,
			ApplyTimeout:       3 * time.Second,
		}
		svc, err := Open(cfgs[i])
		if err != nil {
			t.Fatalf("Open node %d: %v", i, err)
		}
		nodes[i] = svc
		h := svc.Handler()
		if i == 2 {
			// Simulate node mv-2 running an older version lacking credentials-registry-v1,
			// context-compaction-v1, and mcp-ctrl-compaction-v1 while legacyMode is true.
			inner := h
			h = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if legacyMode.Load() && r.URL.Path == "/v1/replica/status" && r.Method == http.MethodGet {
					if r.Header.Get("Authorization") != "Bearer mv-token" {
						writeJSON(w, 401, &ProtocolError{"UNAUTHORIZED", "bearer authentication required"})
						return
					}
					view := svc.ReplicaStatus()
					view.Capabilities = baselineClusterCapabilities()
					writeJSON(w, 200, view)
					return
				}
				inner.ServeHTTP(w, r)
			})
		}
		srv := &http.Server{Handler: h}
		servers[i] = srv
		go func() { _ = srv.Serve(listeners[i]) }()
	}
	stopNode := func(i int) {
		if servers[i] != nil {
			_ = servers[i].Close()
			servers[i] = nil
		}
		if nodes[i] != nil {
			_ = nodes[i].Close()
			nodes[i] = nil
		}
	}
	t.Cleanup(func() {
		for i := range nodes {
			stopNode(i)
		}
	})
	for i := 0; i < 3; i++ {
		startNode(i)
	}

	findLeader := func() (int, LeadershipView) {
		t.Helper()
		deadline := time.Now().Add(10 * time.Second)
		for time.Now().Before(deadline) {
			for i, svc := range nodes {
				if svc == nil {
					continue
				}
				lv, err := svc.Leadership(ctx)
				if err == nil && lv.Ready {
					return i, lv
				}
			}
			time.Sleep(40 * time.Millisecond)
		}
		t.Fatal("timed out waiting for ready leader in mixed-version cluster")
		return -1, LeadershipView{}
	}

	leaderIdx, lv := findLeader()
	// Make sure leader is NOT mv-2 (or if mv-2 became leader, mv-2 still returns baseline on HTTP,
	// while mv-0/mv-1 observe mv-2's stripped caps; either way let's verify against an upgraded leader).
	if leaderIdx == 2 {
		transferDeadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(transferDeadline) && leaderIdx == 2 {
			_ = nodes[2].raft.LeadershipTransferToServer(raft.ServerID(peers[0].ID), raft.ServerAddress(peers[0].RaftAddress)).Error()
			time.Sleep(100 * time.Millisecond)
			leaderIdx, lv = findLeader()
		}
		if leaderIdx == 2 {
			t.Fatalf("failed to transfer leadership away from legacy voter mv-2 within 5s")
		}
	}
	leader := nodes[leaderIdx]

	// 1. Local ReplicaStatus still advertises full local capabilities, while LeadershipView strips
	//    capabilities absent on voter mv-2.
	localStatus := leader.ReplicaStatus()
	if !hasCapability(localStatus.Capabilities, CredentialsRegistryCapability) ||
		!hasCapability(localStatus.Capabilities, ContextCompactionCapability) ||
		!hasCapability(localStatus.Capabilities, McpCtrlCompactionCapability) ||
		!hasCapability(localStatus.Capabilities, UndispatchedReleaseCapability) {
		t.Fatalf("local ReplicaStatus missing full capabilities: %v", localStatus.Capabilities)
	}
	if hasCapability(lv.Capabilities, CredentialsRegistryCapability) ||
		hasCapability(lv.Capabilities, ContextCompactionCapability) ||
		hasCapability(lv.Capabilities, McpCtrlCompactionCapability) ||
		hasCapability(lv.Capabilities, UndispatchedReleaseCapability) {
		t.Fatalf("LeadershipView did not strip missing voter capabilities: %v", lv.Capabilities)
	}
	if !hasCapability(lv.Capabilities, NodesRegistryCapability) {
		t.Fatalf("LeadershipView wrongly stripped baseline capability: %v", lv.Capabilities)
	}

	act, err := leader.BindHost(ctx, ActivationRequest{
		ClusterID: lv.ClusterID, ReplicaID: lv.ReplicaID, HostInstanceID: "mv-host-1",
		LeadershipIndex: lv.Index, Term: lv.Term, BindNonce: strings.Repeat("m", 36), LeaseTTLMs: 30_000,
	})
	if err != nil {
		t.Fatalf("BindHost: %v", err)
	}

	// 2. All 3 credential write methods MUST be rejected with CAPABILITY_NOT_CLUSTER_WIDE (HTTP 503).
	assertCapBlocked := func(name string, err error) {
		t.Helper()
		var pe *ProtocolError
		if !errors.As(err, &pe) || pe.Code != "CAPABILITY_NOT_CLUSTER_WIDE" {
			t.Fatalf("%s err = %v, want CAPABILITY_NOT_CLUSTER_WIDE", name, err)
		}
	}
	_, err = leader.ImportCredentialsIfEmpty(ctx, CredentialsImportRequest{
		Credentials: []EncryptedCredentialRecord{{ProviderID: "openai", NonceB64: "n1", CipherB64: "c1"}},
	}, act.OwnerToken)
	assertCapBlocked("ImportCredentialsIfEmpty", err)

	_, err = leader.UpsertCredential(ctx, CredentialUpsertRequest{
		ExpectedRecordVersion: 0,
		Record:                EncryptedCredentialRecord{ProviderID: "openai", NonceB64: "n1", CipherB64: "c1"},
	}, act.OwnerToken)
	assertCapBlocked("UpsertCredential", err)

	_, err = leader.DeleteCredential(ctx, CredentialDeleteRequest{
		ProviderID:            "openai",
		ExpectedRecordVersion: 0,
	}, act.OwnerToken)
	assertCapBlocked("DeleteCredential", err)

	// Verify HTTP status code is 503 for CAPABILITY_NOT_CLUSTER_WIDE.
	reqBodyBytes, _ := json.Marshal(map[string]any{
		"expectedRecordVersion": 0,
		"record":                EncryptedCredentialRecord{ProviderID: "openai", NonceB64: "n1", CipherB64: "c1"},
		"ownerToken":            act.OwnerToken,
	})
	httpReq, _ := http.NewRequest(http.MethodPost, peers[leaderIdx].HTTPURL+"/v1/credentials-registry/upsert", strings.NewReader(string(reqBodyBytes)))
	httpReq.Header.Set("Authorization", "Bearer mv-token")
	httpReq.Header.Set("Content-Type", "application/json")
	httpResp, err := http.DefaultClient.Do(httpReq)
	if err != nil {
		t.Fatalf("HTTP upsert credential: %v", err)
	}
	httpResp.Body.Close()
	if httpResp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("HTTP upsert credential under mixed version got %d, want 503", httpResp.StatusCode)
	}

	// 3. DeleteSession and CompactContext MUST be rejected with CAPABILITY_NOT_CLUSTER_WIDE.
	_, err = leader.DeleteSession(ctx, DeleteSessionRequest{SessionID: "user-sess", BranchID: "main"}, act.OwnerToken)
	assertCapBlocked("DeleteSession", err)

	summaryStage := makeStageForTest(t, "cp-blocked-1", "user-sess", "main", "compaction_checkpoint", map[string]any{
		"pruneUpToIndex": 1,
		"summaryMessage": map[string]any{"role": "user", "content": "sum"},
	})
	_, err = leader.CompactContext(ctx, CompactContextRequest{
		SessionID: "user-sess", BranchID: "main", ExpectedHead: 2, PruneUpToIndex: 1, SummaryStage: summaryStage,
	}, act.OwnerToken)
	assertCapBlocked("CompactContext", err)

	// 4. CompactHistory MUST filter out runtime:mcp-ctrl:* BEFORE s.apply() when mcp-ctrl-compaction-v1 is absent!
	const mcpCtrlSid = "runtime:mcp-ctrl:node-a"
	const retiredSubSid = "subagent-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	if _, err := leader.CreateSession(ctx, Session{SessionID: mcpCtrlSid, BranchID: "main", Config: json.RawMessage(`{}`)}, act.OwnerToken); err != nil {
		t.Fatalf("CreateSession mcpCtrl: %v", err)
	}
	mcpSt := makeStageForTest(t, "mcp-st-1", mcpCtrlSid, "main", "user_message", map[string]any{"role": "user", "content": "ctrl"})
	if _, err := leader.Commit(ctx, mcpSt, 0, act.OwnerToken); err != nil {
		t.Fatalf("Commit mcpSt: %v", err)
	}
	if _, err := leader.CreateSession(ctx, Session{
		SessionID: retiredSubSid,
		BranchID:  "main",
		Config:    json.RawMessage(`{"subagent":{"state":"retired","parentSessionId":"missing-parent"}}`),
	}, act.OwnerToken); err != nil {
		t.Fatalf("CreateSession retiredSub: %v", err)
	}
	subSt := makeStageForTest(t, "sub-st-1", retiredSubSid, "main", "user_message", map[string]any{"role": "user", "content": "sub"})
	if _, err := leader.Commit(ctx, subSt, 0, act.OwnerToken); err != nil {
		t.Fatalf("Commit subSt: %v", err)
	}

	// Only runtime:mcp-ctrl:* with MinRetainedTerm=0 -> empty CompactResult without Raft apply.
	leader.fsm.mu.RLock()
	idxBefore := leader.fsm.data.Index
	leader.fsm.mu.RUnlock()
	onlyCtrlRes, err := leader.CompactHistory(ctx, CompactRequest{SessionIDs: []string{mcpCtrlSid}}, act.OwnerToken)
	if err != nil || len(onlyCtrlRes.CompactedSessionIDs) != 0 || onlyCtrlRes.RemovedStages != 0 {
		t.Fatalf("CompactHistory(only mcp-ctrl) under mixed version = %+v (%v), want empty no-op", onlyCtrlRes, err)
	}
	leader.fsm.mu.RLock()
	idxAfter := leader.fsm.data.Index
	leader.fsm.mu.RUnlock()
	if idxAfter != idxBefore {
		t.Fatalf("CompactHistory(only mcp-ctrl) unexpectedly committed a Raft log entry (%d -> %d)", idxBefore, idxAfter)
	}

	// Stale ownerToken on filtered-empty CompactHistory MUST fail with STAGE_COMMIT_CONFLICT (never 200 OK).
	if _, err := leader.CompactHistory(ctx, CompactRequest{SessionIDs: []string{mcpCtrlSid}}, "stale-token"); err == nil {
		t.Fatalf("CompactHistory with stale ownerToken unexpectedly succeeded")
	} else {
		var pe *ProtocolError
		if !errors.As(err, &pe) || pe.Code != "STAGE_COMMIT_CONFLICT" {
			t.Fatalf("CompactHistory with stale token err = %v, want STAGE_COMMIT_CONFLICT", err)
		}
	}

	// Follower receiving capability-gated writes or filtered CompactHistory MUST fail with leadership error (NOT CAPABILITY_NOT_CLUSTER_WIDE or 200 OK).
	followerIdx := (leaderIdx + 1) % 3
	follower := nodes[followerIdx]
	for name, callErr := range map[string]error{
		"follower.UpsertCredential": func() error {
			_, e := follower.UpsertCredential(ctx, CredentialUpsertRequest{
				ExpectedRecordVersion: 0,
				Record:                EncryptedCredentialRecord{ProviderID: "openai", NonceB64: "n1", CipherB64: "c1"},
			}, act.OwnerToken)
			return e
		}(),
		"follower.CompactHistory": func() error {
			_, e := follower.CompactHistory(ctx, CompactRequest{SessionIDs: []string{mcpCtrlSid}}, act.OwnerToken)
			return e
		}(),
		"follower.Commit(undispatched)": func() error {
			rel := makeStageForTest(t, "rel-blocked-follower", "user-sess", "main", "context_change", map[string]any{
				"action":       "node_request_not_dispatched",
				"operationRef": "req-missing",
			})
			_, e := follower.Commit(ctx, rel, 2, act.OwnerToken)
			return e
		}(),
	} {
		var pe *ProtocolError
		if callErr == nil || (errors.As(callErr, &pe) && pe.Code == "CAPABILITY_NOT_CLUSTER_WIDE") {
			t.Fatalf("%s returned %v, want leader barrier error (NOT_LEADER / LEADERSHIP_NOT_READY)", name, callErr)
		}
	}

	// Leader receiving node_request_not_dispatched under mixed version MUST reject with CAPABILITY_NOT_CLUSTER_WIDE (HTTP 503) before Raft Apply.
	relBlocked := makeStageForTest(t, "rel-blocked-leader", "user-sess", "main", "context_change", map[string]any{
		"action":       "node_request_not_dispatched",
		"operationRef": "req-missing",
	})
	_, err = leader.Commit(ctx, relBlocked, 2, act.OwnerToken)
	assertCapBlocked("Commit(node_request_not_dispatched)", err)

	// Mixed list [runtime:mcp-ctrl:*, subagent-*] -> compacts ONLY subagent-*, preserves runtime:mcp-ctrl:*!
	mixedRes, err := leader.CompactHistory(ctx, CompactRequest{SessionIDs: []string{mcpCtrlSid, retiredSubSid}}, act.OwnerToken)
	if err != nil {
		t.Fatalf("CompactHistory(mixed): %v", err)
	}
	if len(mixedRes.CompactedSessionIDs) != 1 || mixedRes.CompactedSessionIDs[0] != retiredSubSid {
		t.Fatalf("CompactHistory(mixed) compacted = %v, want [%s]", mixedRes.CompactedSessionIDs, retiredSubSid)
	}
	if _, err := leader.Recovery(ctx, mcpCtrlSid, "main"); err != nil {
		t.Fatalf("runtime:mcp-ctrl session was wrongly compacted under mixed version: %v", err)
	}

	// 5. Upgrade mv-2 (legacyMode=false), wait for ALL replicas' caches to warm with full caps,
	//    then stop the current leader and prove the surviving follower-turned-leader keeps full
	//    capabilities without false downgrade!
	legacyMode.Store(false)
	// Expire cache TTL slightly or wait for background 2s refresher across all replicas.
	warmDeadline := time.Now().Add(6 * time.Second)
	allWarm := false
	for time.Now().Before(warmDeadline) {
		okCount := 0
		for _, svc := range nodes {
			if svc == nil {
				continue
			}
			svc.peerCapsMu.Lock()
			cachedPeers := 0
			for pid, entry := range svc.peerCaps {
				if pid != svc.cfg.ReplicaID && hasCapability(entry.caps, CredentialsRegistryCapability) && hasCapability(entry.caps, McpCtrlCompactionCapability) {
					cachedPeers++
				}
			}
			svc.peerCapsMu.Unlock()
			if cachedPeers == 2 {
				okCount++
			}
		}
		if okCount == 3 {
			allWarm = true
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	if !allWarm {
		t.Fatal("timed out waiting for background capability refresher to warm all 3 replicas")
	}

	// Stop the current leader (1 of 3 voters down). A follower with a warm cache takes over!
	stoppedLeader := leaderIdx
	stopNode(stoppedLeader)

	newLeaderIdx, newLV := findLeader()
	if newLeaderIdx == stoppedLeader {
		t.Fatalf("stopped leader unexpectedly remained leader")
	}
	newLeader := nodes[newLeaderIdx]
	if !hasCapability(newLV.Capabilities, CredentialsRegistryCapability) ||
		!hasCapability(newLV.Capabilities, ContextCompactionCapability) ||
		!hasCapability(newLV.Capabilities, McpCtrlCompactionCapability) {
		t.Fatalf("new leader after 1-node stop falsely downgraded capabilities despite warm cache: %v", newLV.Capabilities)
	}

	newAct, err := newLeader.BindHost(ctx, ActivationRequest{
		ClusterID: newLV.ClusterID, ReplicaID: newLV.ReplicaID, HostInstanceID: "mv-host-2",
		LeadershipIndex: newLV.Index, Term: newLV.Term, BindNonce: strings.Repeat("n", 36), LeaseTTLMs: 30_000,
	})
	if err != nil {
		t.Fatalf("newLeader BindHost: %v", err)
	}
	if _, err := newLeader.UpsertCredential(ctx, CredentialUpsertRequest{
		ExpectedRecordVersion: 0,
		Record:                EncryptedCredentialRecord{ProviderID: "openai", NonceB64: "n1", CipherB64: "c1"},
	}, newAct.OwnerToken); err != nil {
		t.Fatalf("UpsertCredential on warm failover leader failed: %v", err)
	}
	ctrlCompactRes, err := newLeader.CompactHistory(ctx, CompactRequest{SessionIDs: []string{mcpCtrlSid}}, newAct.OwnerToken)
	if err != nil || len(ctrlCompactRes.CompactedSessionIDs) != 1 || ctrlCompactRes.CompactedSessionIDs[0] != mcpCtrlSid {
		t.Fatalf("CompactHistory(mcp-ctrl) after upgrade+failover = %+v (%v), want [%s]", ctrlCompactRes, err, mcpCtrlSid)
	}
}

func TestCredentialsAndNodesFSMCaps(t *testing.T) {
	f := NewFSM("caps-cluster")
	f.data.Leadership = Leadership{ClusterID: "caps-cluster", ReplicaID: "r1", Term: 1, Index: 1, OwnerToken: "tok"}
	f.data.HostActivation = &HostActivation{ClusterID: "caps-cluster", ReplicaID: "r1", Term: 1, LeadershipIndex: 1, OwnerToken: "tok"}

	// 1. Credentials field length caps (opaque nonce allowed, oversized rejected).
	if _, err := validateEncryptedCredentialRecord(EncryptedCredentialRecord{
		ProviderID: "opaque-ok", NonceB64: "not-12-bytes-opaque", CipherB64: "opaque-cipher",
	}); err != nil {
		t.Fatalf("opaque credential unexpectedly rejected: %v", err)
	}
	badRecords := []EncryptedCredentialRecord{
		{ProviderID: strings.Repeat("p", maxCredentialProviderID+1), NonceB64: "n", CipherB64: "c"},
		{ProviderID: "p", KeyID: strings.Repeat("k", maxCredentialKeyID+1), NonceB64: "n", CipherB64: "c"},
		{ProviderID: "p", NonceB64: strings.Repeat("n", maxCredentialNonceB64+1), CipherB64: "c"},
		{ProviderID: "p", NonceB64: "n", CipherB64: strings.Repeat("c", maxCredentialCipherB64+1)},
	}
	for i, rec := range badRecords {
		if _, err := validateEncryptedCredentialRecord(rec); err == nil {
			t.Fatalf("bad credential #%d unexpectedly passed validation", i)
		}
	}

	// Import > 256 providers rejected.
	tooManyCreds := make([]EncryptedCredentialRecord, maxCredentialProviders+1)
	for i := range tooManyCreds {
		tooManyCreds[i] = EncryptedCredentialRecord{ProviderID: fmt.Sprintf("prov-%03d", i), NonceB64: "n", CipherB64: "c"}
	}
	if res, _ := f.applyImportCredentialsIfEmptyLocked(&CredentialsImportRequest{Credentials: tooManyCreds}); res.Err == nil {
		t.Fatalf("import with %d credentials unexpectedly succeeded", len(tooManyCreds))
	}

	// Upsert 256 distinct providers succeeds; 257th fails; updating an existing one still succeeds!
	for i := 0; i < maxCredentialProviders; i++ {
		res := f.applyUpsertCredentialLocked(&CredentialUpsertRequest{
			ExpectedRecordVersion: 0,
			Record:                EncryptedCredentialRecord{ProviderID: fmt.Sprintf("prov-%03d", i), NonceB64: "n", CipherB64: "c"},
		})
		if res.Err != nil {
			t.Fatalf("upsert credential #%d failed: %v", i, res.Err)
		}
	}
	if res := f.applyUpsertCredentialLocked(&CredentialUpsertRequest{
		ExpectedRecordVersion: 0,
		Record:                EncryptedCredentialRecord{ProviderID: "prov-overflow", NonceB64: "n", CipherB64: "c"},
	}); res.Err == nil {
		t.Fatalf("257th credential upsert unexpectedly succeeded")
	}
	if res := f.applyUpsertCredentialLocked(&CredentialUpsertRequest{
		ExpectedRecordVersion: 1,
		Record:                EncryptedCredentialRecord{ProviderID: "prov-000", NonceB64: "n2", CipherB64: "c2"},
	}); res.Err != nil {
		t.Fatalf("updating existing credential at capacity failed: %v", res.Err)
	}

	// 2. Nodes & bootstrap invites caps.
	tooManyInvites := make([]string, maxBootstrapInvites+1)
	for i := range tooManyInvites {
		tooManyInvites[i] = fmt.Sprintf("INV-%03d", i)
	}
	if res := f.applySetInvitesLocked(tooManyInvites); res.Err == nil {
		t.Fatalf("applySetInvitesLocked with %d invites unexpectedly succeeded", len(tooManyInvites))
	}
	if res, _ := f.applyImportNodesIfEmptyLocked(&NodesImportRequest{BootstrapInvites: tooManyInvites}); res.Err == nil {
		t.Fatalf("applyImportNodesIfEmptyLocked with %d invites unexpectedly succeeded", len(tooManyInvites))
	}
	tooManyNodes := make([]ReplicatedNode, maxReplicatedNodes+1)
	for i := range tooManyNodes {
		tooManyNodes[i] = ReplicatedNode{Name: fmt.Sprintf("node-%03d", i), URL: "https://127.0.0.1:18789", Token: "t"}
	}
	if res, _ := f.applyImportNodesIfEmptyLocked(&NodesImportRequest{Nodes: tooManyNodes}); res.Err == nil {
		t.Fatalf("applyImportNodesIfEmptyLocked with %d nodes unexpectedly succeeded", len(tooManyNodes))
	}
	if res := f.applyReplaceNodesRegistryLocked(&ReplaceNodesRegistryRequest{
		ExpectedNodesVersion: f.data.NodesVersion,
		Nodes:                tooManyNodes,
	}); res.Err == nil {
		t.Fatalf("applyReplaceNodesRegistryLocked with %d nodes unexpectedly succeeded", len(tooManyNodes))
	}
	if res := f.applyReplaceNodesRegistryLocked(&ReplaceNodesRegistryRequest{
		ExpectedNodesVersion: f.data.NodesVersion,
		Nodes:                []ReplicatedNode{},
		BootstrapInvites:     tooManyInvites,
	}); res.Err == nil {
		t.Fatalf("applyReplaceNodesRegistryLocked with %d invites unexpectedly succeeded", len(tooManyInvites))
	}

	// Upsert 512 distinct nodes succeeds; 513th fails; updating an existing one succeeds!
	for i := 0; i < maxReplicatedNodes; i++ {
		res := f.applyUpsertNodeLocked(&NodeUpsertRequest{
			Node: ReplicatedNode{Name: fmt.Sprintf("node-%03d", i), URL: "https://127.0.0.1:18789", Token: "t"},
		})
		if res.Err != nil {
			t.Fatalf("upsert node #%d failed: %v", i, res.Err)
		}
	}
	if res := f.applyUpsertNodeLocked(&NodeUpsertRequest{
		Node: ReplicatedNode{Name: "node-overflow", URL: "https://127.0.0.1:18789", Token: "t"},
	}); res.Err == nil {
		t.Fatalf("513th node upsert unexpectedly succeeded")
	}
	if res := f.applyUpsertNodeLocked(&NodeUpsertRequest{
		Node: ReplicatedNode{Name: "node-000", URL: "https://127.0.0.1:18790", Token: "t2"},
	}); res.Err != nil {
		t.Fatalf("updating existing node at capacity failed: %v", res.Err)
	}
	if res := f.applySetInvitesLocked(tooManyInvites[:maxBootstrapInvites]); res.Err != nil {
		t.Fatalf("setting exactly %d invites failed: %v", maxBootstrapInvites, res.Err)
	}
}

func TestVoterCapabilityProbeCooldownOnUnreachablePeer(t *testing.T) {
	// Simulate a blackholed voter whose HTTP server stalls past peerCapabilityProbeTimeout (800ms).
	// The 2nd consecutive effectiveClusterCapabilities() call within peerCapabilityCacheTTL MUST
	// hit the failed-probe cooldown and return in <150ms without issuing a second HTTP probe.
	var probes atomic.Int32
	unblock := make(chan struct{})
	blackhole := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		probes.Add(1)
		select {
		case <-unblock:
		case <-r.Context().Done():
		}
	}))
	defer func() {
		close(unblock)
		blackhole.Close()
	}()

	s := &Service{
		cfg: Config{
			ReplicaID:   "n0",
			BearerToken: "tok",
			Peers: []Peer{
				{ID: "n0", RaftAddress: "127.0.0.1:1", HTTPURL: "http://127.0.0.1:1"},
				{ID: "n1", RaftAddress: "127.0.0.1:2", HTTPURL: blackhole.URL},
			},
		},
		fsm:            NewFSM("cooldown-cluster"),
		ctx:            context.Background(),
		peerHTTPClient: &http.Client{Timeout: peerCapabilityProbeTimeout},
		peerCaps:       map[string]peerCapCacheEntry{},
	}

	// Seed previously observed full capabilities so we also verify cached caps survive a blackhole.
	s.peerCaps["n1"] = peerCapCacheEntry{
		caps:        consensusCapabilities(),
		fetchedAt:   time.Now().Add(-10 * time.Second),
		nextProbeAt: time.Now().Add(-1 * time.Second),
	}

	// 1st call probes the blackhole (times out ~800ms) and stamps nextProbeAt.
	start1 := time.Now()
	caps1 := s.effectiveClusterCapabilities(context.Background())
	elapsed1 := time.Since(start1)
	if elapsed1 < 500*time.Millisecond {
		t.Fatalf("1st effectiveClusterCapabilities returned too quickly (%v), blackhole probe did not run", elapsed1)
	}
	if got := probes.Load(); got != 1 {
		t.Fatalf("after 1st call probes = %d, want 1", got)
	}
	if !slices.Contains(caps1, CredentialsRegistryCapability) {
		t.Fatalf("expected cached full caps to survive transient blackhole, got %v", caps1)
	}

	// 2nd immediate call MUST skip synchronous re-probe via failed-attempt cooldown (<150ms).
	start2 := time.Now()
	caps2 := s.effectiveClusterCapabilities(context.Background())
	elapsed2 := time.Since(start2)
	if elapsed2 > 150*time.Millisecond {
		t.Fatalf("2nd effectiveClusterCapabilities stalled %v on blackholed peer (cooldown missing)", elapsed2)
	}
	if got := probes.Load(); got != 1 {
		t.Fatalf("2nd call issued unexpected HTTP probe (probes=%d, want 1)", got)
	}
	if !slices.Contains(caps2, CredentialsRegistryCapability) {
		t.Fatalf("2nd call dropped cached caps: %v", caps2)
	}

	t.Run("cold-start-fast-fail-converges-after-short-retry", func(t *testing.T) {
		// Reserve and immediately close a loopback listener so the first probe fast-fails with ECONNREFUSED.
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		addr := ln.Addr().String()
		_ = ln.Close()

		coldSvc := &Service{
			cfg: Config{
				ReplicaID:   "n0",
				BearerToken: "tok",
				Peers: []Peer{
					{ID: "n0", RaftAddress: "127.0.0.1:1", HTTPURL: "http://127.0.0.1:1"},
					{ID: "n1", RaftAddress: "127.0.0.1:2", HTTPURL: "http://" + addr},
				},
			},
			fsm:            NewFSM("cold-fast-fail"),
			ctx:            context.Background(),
			peerHTTPClient: &http.Client{Timeout: peerCapabilityProbeTimeout},
			peerCaps:       map[string]peerCapCacheEntry{},
		}

		var (
			coldCaps     []string
			probeElapsed time.Duration
			probeAfter   time.Time
			entry        peerCapCacheEntry
			fastObserved bool
		)
		for attempt := 0; attempt < 3; attempt++ {
			coldSvc.peerCapsMu.Lock()
			coldSvc.peerCaps = map[string]peerCapCacheEntry{}
			coldSvc.peerCapsMu.Unlock()

			t0 := time.Now()
			coldCaps = coldSvc.effectiveClusterCapabilities(context.Background())
			probeAfter = time.Now()
			probeElapsed = probeAfter.Sub(t0)

			coldSvc.peerCapsMu.Lock()
			entry = coldSvc.peerCaps["n1"]
			coldSvc.peerCapsMu.Unlock()

			if probeElapsed < peerCapabilitySlowProbeMark {
				fastObserved = true
				break
			}
		}
		if !fastObserved {
			t.Skipf("loopback ECONNREFUSED probe exceeded %v on all 3 attempts (last=%v) due to VM scheduler jitter", peerCapabilitySlowProbeMark, probeElapsed)
		}
		if slices.Contains(coldCaps, CredentialsRegistryCapability) {
			t.Fatalf("never-observed unreachable peer must fall back to baseline caps, got %v", coldCaps)
		}
		retryWindow := entry.nextProbeAt.Sub(probeAfter)
		if entry.nextProbeAt.IsZero() || retryWindow > peerCapabilityColdRetryTTL+50*time.Millisecond {
			t.Fatalf("cold-start fast-fail scheduled excessive cooldown: nextProbeAt-after=%v (want <= %v, far below %v)", retryWindow, peerCapabilityColdRetryTTL+50*time.Millisecond, peerCapabilityCacheTTL)
		}

		// Now start the peer's HTTP listener on the same address and wait past peerCapabilityColdRetryTTL (~120ms).
		rebound, err := net.Listen("tcp", addr)
		if err != nil {
			t.Skipf("loopback port %s unavailable for rebind: %v", addr, err)
		}
		peerSrv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			writeJSON(w, http.StatusOK, ReplicaStatusView{Capabilities: consensusCapabilities()})
		})}
		go func() { _ = peerSrv.Serve(rebound) }()
		defer peerSrv.Close()

		time.Sleep(130 * time.Millisecond)
		converged := coldSvc.effectiveClusterCapabilities(context.Background())
		if !slices.Contains(converged, CredentialsRegistryCapability) {
			t.Fatalf("cold-start fast-fail peer did not re-probe and converge after ~120ms, got %v", converged)
		}
	})

	t.Run("cold-start-slow-blackhole-keeps-2s-cooldown", func(t *testing.T) {
		var slowProbes atomic.Int32
		slowUnblock := make(chan struct{})
		slowBlackhole := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			slowProbes.Add(1)
			select {
			case <-slowUnblock:
			case <-r.Context().Done():
			}
		}))
		defer func() {
			close(slowUnblock)
			slowBlackhole.Close()
		}()

		slowSvc := &Service{
			cfg: Config{
				ReplicaID:   "n0",
				BearerToken: "tok",
				Peers: []Peer{
					{ID: "n0", RaftAddress: "127.0.0.1:1", HTTPURL: "http://127.0.0.1:1"},
					{ID: "n1", RaftAddress: "127.0.0.1:2", HTTPURL: slowBlackhole.URL},
				},
			},
			fsm:            NewFSM("cold-slow-blackhole"),
			ctx:            context.Background(),
			peerHTTPClient: &http.Client{Timeout: peerCapabilityProbeTimeout},
			peerCaps:       map[string]peerCapCacheEntry{},
		}

		t0 := time.Now()
		caps := slowSvc.effectiveClusterCapabilities(context.Background())
		if time.Since(t0) < 500*time.Millisecond {
			t.Fatalf("expected slow blackhole timeout (>=500ms), got %v", time.Since(t0))
		}
		if slices.Contains(caps, CredentialsRegistryCapability) {
			t.Fatalf("cold blackhole must fall back to baseline caps, got %v", caps)
		}
		if got := slowProbes.Load(); got != 1 {
			t.Fatalf("slow blackhole 1st call probes = %d, want 1", got)
		}

		// Wait past cold retry window (150ms > 100ms), still well inside 2s cooldown.
		time.Sleep(150 * time.Millisecond)
		t1 := time.Now()
		_ = slowSvc.effectiveClusterCapabilities(context.Background())
		if elapsed := time.Since(t1); elapsed > 150*time.Millisecond {
			t.Fatalf("slow cold-start blackhole stalled %v after 150ms instead of staying in 2s cooldown", elapsed)
		}
		if got := slowProbes.Load(); got != 1 {
			t.Fatalf("slow cold-start blackhole re-probed at 150ms (probes=%d, want 1)", got)
		}
	})

	t.Run("concurrent-singleflight-coalescing-and-cancel-isolation", func(t *testing.T) {
		var sfProbes atomic.Int32
		var probeAborted atomic.Bool
		releaseProbe := make(chan struct{})
		probeStarted := make(chan struct{}, 1)
		sfSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			sfProbes.Add(1)
			select {
			case probeStarted <- struct{}{}:
			default:
			}
			select {
			case <-releaseProbe:
				writeJSON(w, http.StatusOK, ReplicaStatusView{Capabilities: consensusCapabilities()})
			case <-r.Context().Done():
				probeAborted.Store(true)
			}
		}))
		defer sfSrv.Close()

		sfCtx, sfCancel := context.WithCancel(context.Background())
		defer sfCancel()
		sfSvc := &Service{
			cfg: Config{
				ReplicaID:   "n0",
				BearerToken: "tok",
				Peers: []Peer{
					{ID: "n0", RaftAddress: "127.0.0.1:1", HTTPURL: "http://127.0.0.1:1"},
					{ID: "n1", RaftAddress: "127.0.0.1:2", HTTPURL: sfSrv.URL},
				},
			},
			fsm:               NewFSM("singleflight-cluster"),
			ctx:               sfCtx,
			peerHTTPClient:    &http.Client{Timeout: peerCapabilityProbeTimeout},
			peerCaps:          map[string]peerCapCacheEntry{},
			peerProbeInFlight: map[string]chan struct{}{},
		}

		// Launch 5 concurrent callers against an expired peer; caller 0 cancels early.
		const callers = 5
		cancelCtx, cancelCaller0 := context.WithCancel(context.Background())
		defer cancelCaller0()
		caller0Done := make(chan struct{}, 1)
		results := make([][]string, callers)
		var wg sync.WaitGroup
		wg.Add(callers)
		for i := 0; i < callers; i++ {
			i := i
			go func() {
				defer wg.Done()
				if i == 0 {
					results[i] = sfSvc.effectiveClusterCapabilities(cancelCtx)
					caller0Done <- struct{}{}
					return
				}
				results[i] = sfSvc.effectiveClusterCapabilities(context.Background())
			}()
		}

		// Wait until the single shared HTTP probe has reached the server, then cancel caller 0.
		select {
		case <-probeStarted:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for shared probe to start")
		}
		// Give the other 4 goroutines a brief moment to attach to the in-flight channel.
		time.Sleep(40 * time.Millisecond)
		canceledAt := time.Now()
		cancelCaller0()
		select {
		case <-caller0Done:
			if dur := time.Since(canceledAt); dur > 500*time.Millisecond {
				t.Fatalf("canceled caller 0 did not return promptly after cancel (%v)", dur)
			}
		case <-time.After(1 * time.Second):
			t.Fatal("canceled caller 0 hung waiting for shared probe")
		}

		// Now release the shared probe and verify it was NOT canceled by caller 0 and only 1 probe ran.
		close(releaseProbe)
		wg.Wait()
		sfSvc.peerProbeWG.Wait()

		if got := sfProbes.Load(); got != 1 {
			t.Fatalf("5 concurrent callers issued %d HTTP probes, want 1 (singleflight coalescing failed)", got)
		}
		if probeAborted.Load() {
			t.Fatal("canceling 1 caller early aborted the shared probe for other waiters")
		}
		for i := 1; i < callers; i++ {
			if !slices.Contains(results[i], CredentialsRegistryCapability) {
				t.Fatalf("waiter %d did not receive full capabilities from shared probe: %v", i, results[i])
			}
		}
	})

	t.Run("concurrent-probe-during-service-close-no-waitgroup-panic", func(t *testing.T) {
		// Regression for peerProbesClosed guard: calling effectiveClusterCapabilities
		// concurrently with Service.Close() must never panic in sync.WaitGroup or leak goroutines.
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(ReplicaStatusView{Capabilities: consensusCapabilities()})
		}))
		defer srv.Close()

		svc, _ := openSingleNodeActivated(t)
		remotePeer := Peer{ID: "remote-close-race", RaftAddress: "127.0.0.1:2", HTTPURL: srv.URL}

		var probeWG sync.WaitGroup
		stopProbing := make(chan struct{})
		for i := 0; i < 6; i++ {
			probeWG.Add(1)
			go func() {
				defer probeWG.Done()
				for {
					select {
					case <-stopProbing:
						return
					default:
						_, _ = svc.probePeerCapabilities(context.Background(), remotePeer, true)
					}
				}
			}()
		}

		time.Sleep(20 * time.Millisecond)
		if err := svc.Close(); err != nil {
			t.Fatalf("Close: %v", err)
		}
		close(stopProbing)
		probeWG.Wait()
	})
}
