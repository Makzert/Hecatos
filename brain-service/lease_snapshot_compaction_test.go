package brainservice

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math/rand"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/hashicorp/raft"
)

type memSnapshotSink struct {
	id       string
	buf      bytes.Buffer
	canceled bool
	closed   bool
}

func (s *memSnapshotSink) Write(p []byte) (int, error) { return s.buf.Write(p) }
func (s *memSnapshotSink) Close() error                { s.closed = true; return nil }
func (s *memSnapshotSink) ID() string                  { return s.id }
func (s *memSnapshotSink) Cancel() error               { s.canceled = true; return nil }

func makeStageForTest(t *testing.T, id, sessionID, branchID, kind string, payload any) Stage {
	t.Helper()
	rawPayload, err := marshalJSON(payload)
	if err != nil {
		t.Fatal(err)
	}
	s := Stage{
		SchemaVersion: 1,
		StageID:       id,
		SessionID:     sessionID,
		BranchID:      branchID,
		Kind:          kind,
		Payload:       rawPayload,
	}
	h, err := StageHash(s)
	if err != nil {
		t.Fatal(err)
	}
	s.ContentHash = h
	return s
}

func applyTestCmd(t *testing.T, f *FSM, index, term uint64, cmd command) *applyResult {
	t.Helper()
	raw, err := marshalJSON(cmd)
	if err != nil {
		t.Fatal(err)
	}
	res, ok := f.Apply(&raft.Log{Index: index, Term: term, Data: raw}).(*applyResult)
	if !ok {
		t.Fatalf("unexpected FSM apply return type")
	}
	return res
}

func setupTestFSMWithHost(t *testing.T, clusterID string) (*FSM, string, uint64) {
	t.Helper()
	f := NewFSM(clusterID)
	r1 := applyTestCmd(t, f, 1, 1, command{Type: "begin_leadership", ClusterID: clusterID, ReplicaID: "r1", ExpectedTerm: 1})
	if r1.Err != nil {
		t.Fatalf("begin_leadership failed: %v", r1.Err)
	}
	r2 := applyTestCmd(t, f, 2, 1, command{
		Type: "bind_host",
		Activation: &ActivationRequest{
			ClusterID:       clusterID,
			ReplicaID:       "r1",
			HostInstanceID:  "host-1",
			LeadershipIndex: 1,
			Term:            1,
			Credential:      strings.Repeat("a", 32),
			BindNonceHash:   strings.Repeat("b", 64),
			NowUnixMs:       1_700_000_000_000,
			LeaseTTLMs:      15_000,
		},
	})
	if r2.Err != nil {
		t.Fatalf("bind_host failed: %v", r2.Err)
	}
	return f, r2.Activation.OwnerToken, 2
}

func TestPreconditionIndexDifferential300StepsAndSnapshotRestore(t *testing.T) {
	f, token, logIdx := setupTestFSMWithHost(t, "c-precond")
	rng := rand.New(rand.NewSource(42))
	sessions := []string{"s-a", "s-b", "s-c"}
	toolIDs := []string{"tc-1", "tc-2", "tc-3", "tc-4"}
	declaredInstances := map[string][]string{}
	heads := map[string]uint64{}

	for step := 1; step <= 300; step++ {
		sess := sessions[rng.Intn(len(sessions))]
		bKey := branchKey(sess, "main")
		tid := toolIDs[rng.Intn(len(toolIDs))]
		stageID := fmt.Sprintf("st-%d", step)

		var stage Stage
		switch rng.Intn(6) {
		case 0: // assistant_message declaring 1-2 toolCalls
			parts := []map[string]any{
				{"type": "toolCall", "id": tid, "name": "node_exec", "arguments": map[string]any{"command": "ls"}},
			}
			if rng.Intn(2) == 0 {
				tid2 := toolIDs[rng.Intn(len(toolIDs))]
				parts = append(parts, map[string]any{"type": "toolCall", "id": tid2, "name": "node_read", "arguments": map[string]any{"path": "/tmp/a"}})
			}
			stage = makeStageForTest(t, stageID, sess, "main", "assistant_message", map[string]any{"role": "assistant", "content": parts})
		case 1: // tool_call
			payload := map[string]any{"toolCallId": tid, "toolName": "node_exec"}
			if list := declaredInstances[bKey]; len(list) > 0 && rng.Intn(3) == 0 {
				payload["callInstanceId"] = list[rng.Intn(len(list))]
			}
			stage = makeStageForTest(t, stageID, sess, "main", "tool_call", payload)
		case 2: // node_request
			payload := map[string]any{"toolCallId": tid, "node": "n1"}
			if list := declaredInstances[bKey]; len(list) > 0 && rng.Intn(2) == 0 {
				payload["callInstanceId"] = list[rng.Intn(len(list))]
			}
			stage = makeStageForTest(t, stageID, sess, "main", "node_request", payload)
		case 3: // normal tool_result
			payload := map[string]any{"toolCallId": tid, "isError": false}
			if list := declaredInstances[bKey]; len(list) > 0 && rng.Intn(2) == 0 {
				payload["callInstanceId"] = list[rng.Intn(len(list))]
			}
			stage = makeStageForTest(t, stageID, sess, "main", "tool_result", payload)
		case 4: // before-dispatch cancel tool_result
			payload := map[string]any{
				"toolCallId": tid,
				"isError":    true,
				"details":    map[string]any{"decision": "cancel", "dispatchState": "not_dispatched"},
			}
			if list := declaredInstances[bKey]; len(list) > 0 && rng.Intn(2) == 0 {
				payload["callInstanceId"] = list[rng.Intn(len(list))]
			}
			stage = makeStageForTest(t, stageID, sess, "main", "tool_result", payload)
		case 5: // before-dispatch skip with mismatched or unknown callInstanceId
			payload := map[string]any{
				"toolCallId":     tid,
				"callInstanceId": fmt.Sprintf("unknown-inst-%d", rng.Intn(5)),
				"details":        map[string]any{"decision": "skip", "dispatchState": "not_dispatched"},
			}
			stage = makeStageForTest(t, stageID, sess, "main", "tool_result", payload)
		}

		// Compare O(1) preconditionIndex against reference full-table scan before applying!
		f.mu.RLock()
		b := f.data.Branches[bKey]
		if b == nil {
			b = newBranch()
		}
		errIdx := f.validateStagePreconditionsLocked(stage, b)
		errScan := f.validateStagePreconditionsScanLocked(stage, b)
		f.mu.RUnlock()
		if (errIdx == nil) != (errScan == nil) || (errIdx != nil && errIdx.Error() != errScan.Error()) {
			t.Fatalf("step %d divergence: index=%v scan=%v stage=%+v", step, errIdx, errScan, stage)
		}

		logIdx++
		res := applyTestCmd(t, f, logIdx, 1, command{
			Type:         "append_stage",
			Stage:        &stage,
			ExpectedHead: heads[bKey],
			OwnerToken:   token,
		})
		if errIdx != nil {
			if res.Err == nil {
				t.Fatalf("step %d expected apply rejection %v, got nil", step, errIdx)
			}
			continue
		}
		if res.Err != nil {
			t.Fatalf("step %d unexpected apply error: %v", step, res.Err)
		}
		heads[bKey] = logIdx
		if stage.Kind == "assistant_message" {
			declaredInstances[bKey] = append(declaredInstances[bKey], fmt.Sprintf(`["call",%q,%q]`, stage.StageID, tid))
		}

		// Mid-run Snapshot + Restore parity check at step 150
		if step == 150 {
			snap, err := f.Snapshot()
			if err != nil {
				t.Fatalf("snapshot at step 150: %v", err)
			}
			sink := &memSnapshotSink{id: "snap-150"}
			if err := snap.Persist(sink); err != nil {
				t.Fatalf("persist at step 150: %v", err)
			}
			restored := NewFSM("c-precond")
			if err := restored.Restore(io.NopCloser(bytes.NewReader(sink.buf.Bytes()))); err != nil {
				t.Fatalf("restore at step 150: %v", err)
			}
			f = restored
		}
	}
}

func TestNonBlockingSnapshotConcurrentMutationsRaceFree(t *testing.T) {
	f, token, logIdx := setupTestFSMWithHost(t, "c-snap-race")
	var wg sync.WaitGroup
	errs := make(chan error, 32)

	// Writer goroutine continuously mutating FSM (append_stage + renew_host)
	wg.Add(1)
	go func() {
		defer wg.Done()
		var head uint64
		for i := 1; i <= 80; i++ {
			logIdx++
			if i%5 == 0 {
				raw, _ := marshalJSON(command{
					Type:  "renew_host",
					Renew: &RenewRequest{OwnerToken: token, NowUnixMs: 1_700_000_000_000 + int64(i*1000), LeaseTTLMs: 15_000},
				})
				res := f.Apply(&raft.Log{Index: logIdx, Term: 1, Data: raw}).(*applyResult)
				if res.Err != nil {
					errs <- fmt.Errorf("renew %d: %v", i, res.Err)
					return
				}
				continue
			}
			st := makeStageForTest(t, fmt.Sprintf("race-st-%d", i), "s-race", "main", "user_message", map[string]any{"role": "user", "content": strings.Repeat("x", 1024)})
			raw, _ := marshalJSON(command{Type: "append_stage", Stage: &st, ExpectedHead: head, OwnerToken: token})
			res := f.Apply(&raft.Log{Index: logIdx, Term: 1, Data: raw}).(*applyResult)
			if res.Err != nil {
				errs <- fmt.Errorf("stage %d: %v", i, res.Err)
				return
			}
			head = logIdx
		}
	}()

	// Concurrent snapshotters taking snapshots and streaming JSON outside the FSM lock
	for g := 0; g < 3; g++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for i := 0; i < 15; i++ {
				snap, err := f.Snapshot()
				if err != nil {
					errs <- err
					return
				}
				sink := &memSnapshotSink{id: fmt.Sprintf("g%d-%d", id, i)}
				if err := snap.Persist(sink); err != nil {
					errs <- err
					return
				}
				checkFSM := NewFSM("c-snap-race")
				if err := checkFSM.Restore(io.NopCloser(bytes.NewReader(sink.buf.Bytes()))); err != nil {
					errs <- fmt.Errorf("restore failed: %v", err)
					return
				}
			}
		}(g)
	}

	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatal(err)
	}
}

func TestCompactHistoryDeterministicVerificationAndRetiredHostTerms(t *testing.T) {
	f, token, logIdx := setupTestFSMWithHost(t, "c-compact")

	// Parent session with 2 toolCalls: tc-done (completed) and tc-open (NOT completed)
	logIdx++
	applyTestCmd(t, f, logIdx, 1, command{Type: "create_session", OwnerToken: token, Session: &Session{SessionID: "parent-1", BranchID: "main", Config: json.RawMessage(`{}`)}})
	declStage := makeStageForTest(t, "p-decl", "parent-1", "main", "assistant_message", map[string]any{
		"role": "assistant",
		"content": []map[string]any{
			{"type": "toolCall", "id": "tc-done", "name": "subagent", "arguments": map[string]any{}},
			{"type": "toolCall", "id": "tc-open", "name": "subagent", "arguments": map[string]any{}},
		},
	})
	logIdx++
	applyTestCmd(t, f, logIdx, 1, command{Type: "append_stage", Stage: &declStage, ExpectedHead: 0, OwnerToken: token})
	pHead := logIdx
	doneInst := fmt.Sprintf(`["call",%q,%q]`, declStage.StageID, "tc-done")
	openInst := fmt.Sprintf(`["call",%q,%q]`, declStage.StageID, "tc-open")

	resStage := makeStageForTest(t, "p-res", "parent-1", "main", "tool_result", map[string]any{
		"toolCallId":     "tc-done",
		"callInstanceId": doneInst,
		"isError":        false,
	})
	logIdx++
	applyTestCmd(t, f, logIdx, 1, command{Type: "append_stage", Stage: &resStage, ExpectedHead: pHead, OwnerToken: token})

	// 1. Eligible retired subagent whose parent call IS completed
	subEligible := "subagent-11111111111111111111111111111111"
	cfgEligible, _ := marshalJSON(map[string]any{"subagent": map[string]any{
		"state": "retired", "parentSessionId": "parent-1", "parentCallInstanceId": doneInst, "parentToolCallId": "tc-done",
	}})
	logIdx++
	applyTestCmd(t, f, logIdx, 1, command{Type: "create_session", OwnerToken: token, Session: &Session{SessionID: subEligible, BranchID: "main", Config: cfgEligible}})
	subSt := makeStageForTest(t, "sub-st-1", subEligible, "main", "user_message", map[string]any{"role": "user", "content": "hi"})
	logIdx++
	applyTestCmd(t, f, logIdx, 1, command{Type: "append_stage", Stage: &subSt, ExpectedHead: 0, OwnerToken: token})

	// 2. Ineligible retired subagent: parent call NOT yet completed
	subParentOpen := "subagent-22222222222222222222222222222222"
	cfgOpen, _ := marshalJSON(map[string]any{"subagent": map[string]any{
		"state": "retired", "parentSessionId": "parent-1", "parentCallInstanceId": openInst, "parentToolCallId": "tc-open",
	}})
	logIdx++
	applyTestCmd(t, f, logIdx, 1, command{Type: "create_session", OwnerToken: token, Session: &Session{SessionID: subParentOpen, BranchID: "main", Config: cfgOpen}})

	// 3. Ineligible retired subagent: active unfinished command slot in slotIndex
	subActiveSlot := "subagent-33333333333333333333333333333333"
	logIdx++
	applyTestCmd(t, f, logIdx, 1, command{Type: "create_session", OwnerToken: token, Session: &Session{SessionID: subActiveSlot, BranchID: "main", Config: cfgEligible}})
	slotReq := makeStageForTest(t, "sub-slot-req", subActiveSlot, "main", "node_request", map[string]any{
		"toolCallId":     "slot-tc-1",
		"node":           "n1",
		"journalEpoch":   "ep1",
		"serializedBody": `{"commandId":"cmd-1","streamId":"str-1","commandSeq":1}`,
	})
	logIdx++
	applyTestCmd(t, f, logIdx, 1, command{Type: "append_stage", Stage: &slotReq, ExpectedHead: 0, OwnerToken: token})

	// 4. Ineligible retired subagent: non-empty queue
	subQueued := "subagent-44444444444444444444444444444444"
	logIdx++
	applyTestCmd(t, f, logIdx, 1, command{Type: "create_session", OwnerToken: token, Session: &Session{SessionID: subQueued, BranchID: "main", Config: cfgEligible}})
	qStage := makeStageForTest(t, "sub-q-1", subQueued, "main", "queued_input", map[string]any{
		"lane": "followUp", "message": map[string]any{"role": "user", "content": "queued"},
	})
	logIdx++
	applyTestCmd(t, f, logIdx, 1, command{Type: "append_stage", Stage: &qStage, ExpectedHead: 0, OwnerToken: token})

	// Seed a legacy retired host (missing from RetiredHostTerms => term 0) and a current-term retired host (term 1)
	f.mu.Lock()
	f.data.RetiredHostInstances["legacy-host-term0"] = true
	f.recordRetiredHostLocked("current-term1-host", 1)
	f.mu.Unlock()

	// Reject MinRetainedTerm > current term
	logIdx++
	badTerm := applyTestCmd(t, f, logIdx, 1, command{
		Type:       "compact_history",
		OwnerToken: token,
		Compact:    &CompactRequest{SessionIDs: []string{subEligible}, MinRetainedTerm: 2},
	})
	if badTerm.Err == nil {
		t.Fatal("expected minRetainedTerm > current term to fail")
	}

	// Compact with all candidates + MinRetainedTerm = 1
	logIdx++
	res := applyTestCmd(t, f, logIdx, 1, command{
		Type:       "compact_history",
		OwnerToken: token,
		Compact: &CompactRequest{
			SessionIDs:      []string{"parent-1", subEligible, subParentOpen, subActiveSlot, subQueued},
			MinRetainedTerm: 1,
		},
	})
	if res.Err != nil {
		t.Fatalf("compact_history failed: %v", res.Err)
	}
	if len(res.Compact.CompactedSessionIDs) != 1 || res.Compact.CompactedSessionIDs[0] != subEligible {
		t.Fatalf("compacted = %v, want [%s]", res.Compact.CompactedSessionIDs, subEligible)
	}
	if res.Compact.RemovedStages != 1 {
		t.Fatalf("removedStages = %d, want 1", res.Compact.RemovedStages)
	}
	if res.Compact.PrunedRetiredHosts != 1 {
		t.Fatalf("prunedRetiredHosts = %d, want 1 (only legacy term 0)", res.Compact.PrunedRetiredHosts)
	}

	f.mu.RLock()
	defer f.mu.RUnlock()
	if _, exists := f.data.Sessions[branchKey(subEligible, "main")]; exists {
		t.Fatal("eligible subagent session still present after compaction")
	}
	if _, exists := f.data.Stages["sub-st-1"]; exists {
		t.Fatal("compacted subagent stage still present")
	}
	if _, exists := f.precondIndex.branches[branchKey(subEligible, "main")]; exists {
		t.Fatal("compacted branch leaked in precondIndex")
	}
	if _, exists := f.slotIndex.byBranch[branchKey(subEligible, "main")]; exists {
		t.Fatal("compacted branch leaked in slotIndex")
	}
	if f.data.RetiredHostInstances["legacy-host-term0"] {
		t.Fatal("legacy term-0 retired host was not pruned")
	}
	if !f.data.RetiredHostInstances["current-term1-host"] {
		t.Fatal("current-term retired host was wrongly pruned")
	}
	if f.data.CompactedIndex != logIdx {
		t.Fatalf("CompactedIndex = %d, want %d", f.data.CompactedIndex, logIdx)
	}
}

func TestHostLeaseDeterministicCASMatrixRenewalAndMonotonicClock(t *testing.T) {
	// 1. Unit-test deterministic FSM 3-branch CAS matrix + bindingHash idempotency + monotonic clock
	f, token1, logIdx := setupTestFSMWithHost(t, "c-lease")
	// Initial host-1 bound at NowUnixMs=1_700_000_000_000 with TTL=15_000 => expires 1_700_000_015_000

	// Idempotent lost-ACK retry with a NEWER NowUnixMs must succeed and return same activation
	logIdx++
	retry := applyTestCmd(t, f, logIdx, 1, command{
		Type: "bind_host",
		Activation: &ActivationRequest{
			ClusterID:       "c-lease",
			ReplicaID:       "r1",
			HostInstanceID:  "host-1",
			LeadershipIndex: 1,
			Term:            1,
			Credential:      strings.Repeat("z", 32), // different credential
			BindNonceHash:   strings.Repeat("b", 64), // same nonce hash
			NowUnixMs:       1_700_000_005_000,       // newer timestamp
			LeaseTTLMs:      15_000,
		},
	})
	if retry.Err != nil || retry.Activation.OwnerToken != token1 || retry.Activation.ActivationIndex != 2 {
		t.Fatalf("lost-ACK retry failed idempotency: err=%v act=%+v", retry.Err, retry.Activation)
	}

	// Branch 1: normal bind without ExpectedActivationIndex -> 409
	logIdx++
	b1 := applyTestCmd(t, f, logIdx, 1, command{
		Type: "bind_host",
		Activation: &ActivationRequest{
			ClusterID:       "c-lease",
			ReplicaID:       "r1",
			HostInstanceID:  "host-2",
			LeadershipIndex: 1,
			Term:            1,
			Credential:      strings.Repeat("c", 32),
			BindNonceHash:   strings.Repeat("d", 64),
			NowUnixMs:       1_700_000_020_000,
		},
	})
	if b1.Err == nil || !strings.Contains(b1.Err.Error(), "another host is bound") {
		t.Fatalf("branch 1 expected 'another host is bound', got %v", b1.Err)
	}

	// Branch 3 (unexpired): ExpectedActivationIndex=2 + AllowExpiredTakeover=true BEFORE expiry -> 409
	idx2 := uint64(2)
	logIdx++
	b3Early := applyTestCmd(t, f, logIdx, 1, command{
		Type: "bind_host",
		Activation: &ActivationRequest{
			ClusterID:               "c-lease",
			ReplicaID:               "r1",
			HostInstanceID:          "host-2",
			LeadershipIndex:         1,
			Term:                    1,
			ExpectedActivationIndex: &idx2,
			AllowExpiredTakeover:    true,
			Credential:              strings.Repeat("c", 32),
			BindNonceHash:           strings.Repeat("d", 64),
			NowUnixMs:               1_700_000_015_000, // == LeaseExpiresUnixMs (not strictly greater)
		},
	})
	if b3Early.Err == nil || !strings.Contains(b3Early.Err.Error(), "active host lease has not expired") {
		t.Fatalf("branch 3 early expected 'active host lease has not expired', got %v", b3Early.Err)
	}

	// Renew host-1 with NTP rollback (NowUnixMs < LastLeaseNowUnixMs): monotonic clock must clamp upward!
	logIdx++
	ren := applyTestCmd(t, f, logIdx, 1, command{
		Type:  "renew_host",
		Renew: &RenewRequest{OwnerToken: token1, NowUnixMs: 1_600_000_000_000, LeaseTTLMs: 20_000},
	})
	if ren.Err != nil {
		t.Fatalf("renew_host failed: %v", ren.Err)
	}
	if ren.Activation.LeaseExpiresUnixMs != 1_700_000_020_000 {
		t.Fatalf("monotonic renewal lease = %d, want 1700000020000", ren.Activation.LeaseExpiresUnixMs)
	}

	// Branch 3 (expired): NowUnixMs = 1_700_000_020_001 > LeaseExpiresUnixMs -> succeeds & retires host-1
	logIdx++
	b3Takeover := applyTestCmd(t, f, logIdx, 1, command{
		Type: "bind_host",
		Activation: &ActivationRequest{
			ClusterID:               "c-lease",
			ReplicaID:               "r1",
			HostInstanceID:          "host-2",
			LeadershipIndex:         1,
			Term:                    1,
			ExpectedActivationIndex: &idx2,
			AllowExpiredTakeover:    true,
			Credential:              strings.Repeat("c", 32),
			BindNonceHash:           strings.Repeat("d", 64),
			NowUnixMs:               1_700_000_020_001,
		},
	})
	if b3Takeover.Err != nil || b3Takeover.Activation.HostInstanceID != "host-2" {
		t.Fatalf("branch 3 expired takeover failed: err=%v act=%+v", b3Takeover.Err, b3Takeover.Activation)
	}
	if !f.data.RetiredHostInstances["host-1"] || f.data.RetiredHostTerms["host-1"] != 1 {
		t.Fatalf("host-1 not retired properly: instances=%v terms=%v", f.data.RetiredHostInstances, f.data.RetiredHostTerms)
	}
	// Old host-1 renew must now fail with 409 stale execution token
	logIdx++
	staleRen := applyTestCmd(t, f, logIdx, 1, command{
		Type:  "renew_host",
		Renew: &RenewRequest{OwnerToken: token1, NowUnixMs: 1_700_000_025_000},
	})
	if staleRen.Err == nil {
		t.Fatal("expected retired host-1 renew_host to fail")
	}

	// Branch 2: unconditional operator CAS (AllowExpiredTakeover=false) replaces host-2 immediately even while lease is active
	idxTakeover := b3Takeover.Activation.ActivationIndex
	logIdx++
	b2Op := applyTestCmd(t, f, logIdx, 1, command{
		Type: "bind_host",
		Activation: &ActivationRequest{
			ClusterID:               "c-lease",
			ReplicaID:               "r1",
			HostInstanceID:          "host-3",
			LeadershipIndex:         1,
			Term:                    1,
			ExpectedActivationIndex: &idxTakeover,
			AllowExpiredTakeover:    false,
			Credential:              strings.Repeat("e", 32),
			BindNonceHash:           strings.Repeat("f", 64),
			NowUnixMs:               1_700_000_020_002,
		},
	})
	if b2Op.Err != nil || b2Op.Activation.HostInstanceID != "host-3" {
		t.Fatalf("branch 2 unconditional operator CAS failed: err=%v", b2Op.Err)
	}

	// 2. End-to-end HTTP test: verify HTTP caller cannot spoof NowUnixMs to hijack active lease
	svc, err := Open(Config{
		ClusterID:       "c-http-lease",
		ReplicaID:       "r1",
		DataDir:         t.TempDir(),
		RaftAddress:     "127.0.0.1:0",
		HTTPAddress:     "127.0.0.1:0",
		Peers:           []Peer{{ID: "r1", RaftAddress: "127.0.0.1:0", HTTPURL: "http://127.0.0.1:0"}},
		BearerToken:     "test-secret-token",
		StartupMode:     "bootstrap",
		AllowSingleNode: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer svc.Close()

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
	if !lv.Ready || lv.ServerNowUnixMs <= 0 {
		t.Fatalf("leader not ready or missing serverNowUnixMs: %+v", lv)
	}

	// Verify begin_leadership resets LastLeaseNowUnixMs so a prior-term clock latch cannot poison a new term,
	// and verify FSM.Restore backfills nil RetiredHostTerms to max(1, Leadership.Term) (M-7).
	{
		tf := NewFSM("c-lease-reset")
		applyTestCmd(t, tf, 1, 1, command{Type: "begin_leadership", ClusterID: "c-lease-reset", ReplicaID: "r1", ExpectedTerm: 1})
		tf.data.LastLeaseNowUnixMs = 9_999_999_999_999
		applyTestCmd(t, tf, 2, 2, command{Type: "begin_leadership", ClusterID: "c-lease-reset", ReplicaID: "r1", ExpectedTerm: 2})
		if tf.data.LastLeaseNowUnixMs != 0 {
			t.Fatalf("begin_leadership must reset LastLeaseNowUnixMs to 0, got %d", tf.data.LastLeaseNowUnixMs)
		}
		// Simulate legacy snapshot with RetiredHostInstances populated but RetiredHostTerms nil
		tf.data.RetiredHostInstances = map[string]bool{"legacy-host": true}
		tf.data.RetiredHostTerms = nil
		snap, err := tf.Snapshot()
		if err != nil {
			t.Fatal(err)
		}
		sink := &memSnapshotSink{id: "legacy-restore"}
		if err := snap.Persist(sink); err != nil {
			t.Fatal(err)
		}
		restored := NewFSM("c-lease-reset")
		if err := restored.Restore(io.NopCloser(bytes.NewReader(sink.buf.Bytes()))); err != nil {
			t.Fatal(err)
		}
		if got := restored.data.RetiredHostTerms["legacy-host"]; got != 2 {
			t.Fatalf("FSM.Restore must backfill nil RetiredHostTerms to Leadership.Term (2), got %d", got)
		}
	}

	srv := httptest.NewServer(svc.Handler())
	defer srv.Close()

	post := func(path string, body any) (int, map[string]any) {
		raw, _ := json.Marshal(body)
		req, _ := http.NewRequest(http.MethodPost, srv.URL+path, bytes.NewReader(raw))
		req.Header.Set("Authorization", "Bearer test-secret-token")
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		var out map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&out)
		return resp.StatusCode, out
	}

	code, bind1 := post("/v1/host-activations", map[string]any{
		"clusterId":       lv.ClusterID,
		"replicaId":       lv.ReplicaID,
		"hostInstanceId":  "http-host-1",
		"leadershipIndex": lv.Index,
		"term":            lv.Term,
		"bindNonce":       strings.Repeat("n", 36),
		"leaseTtlMs":      10_000,
	})
	if code != 200 {
		t.Fatalf("http bind1 = %d %v", code, bind1)
	}
	act1 := bind1["activation"].(map[string]any)
	actIdx := uint64(act1["activationIndex"].(float64))
	tok1 := act1["ownerToken"].(string)

	// Spoof far-future nowUnixMs via HTTP -> MUST be stripped on decode and rejected with 409!
	spoofCode, spoofBody := post("/v1/host-activations", map[string]any{
		"clusterId":               lv.ClusterID,
		"replicaId":               lv.ReplicaID,
		"hostInstanceId":          "attacker-host",
		"leadershipIndex":         lv.Index,
		"term":                    lv.Term,
		"expectedActivationIndex": actIdx,
		"allowExpiredTakeover":    true,
		"nowUnixMs":               9_999_999_999_999,
		"bindNonce":               strings.Repeat("x", 36),
	})
	if spoofCode != 409 || !strings.Contains(fmt.Sprint(spoofBody), "active host lease has not expired") {
		t.Fatalf("spoofed nowUnixMs was not blocked: code=%d body=%v", spoofCode, spoofBody)
	}

	// Renew via HTTP succeeds
	renCode, renBody := post("/v1/host-activations/renew", map[string]any{
		"ownerToken": tok1,
		"leaseTtlMs": 12_000,
	})
	if renCode != 200 || renBody["activation"] == nil {
		t.Fatalf("http renew failed: %d %v", renCode, renBody)
	}
}

func TestLegacySnapshotRestoreBackfillsLastEventIndexAndRenewDoesNotTriggerHeartbeatSnapshot(t *testing.T) {
	f, token, _ := setupTestFSMWithHost(t, "c-legacy-restore")
	// Simulate a legacy pre-Phase-2 snapshot: Index=50, Events=[], LastEventIndex=0 (omitted in JSON)
	legacySnap := state{
		Version:              2,
		ClusterID:            "c-legacy-restore",
		Index:                50,
		Leadership:           f.data.Leadership,
		HostActivation:       f.data.HostActivation,
		RetiredHostInstances: map[string]bool{},
		Stages:               map[string]CommittedStage{},
		Sessions:             map[string]Session{},
		InitialConfigs:       map[string]json.RawMessage{},
		Branches:             map[string]*branch{},
		Events:               []AppliedEvent{},
	}
	legacySnap.Cluster.init()
	rawSnap, err := marshalJSON(legacySnap)
	if err != nil {
		t.Fatal(err)
	}
	restored := NewFSM("c-legacy-restore")
	if err := restored.Restore(io.NopCloser(bytes.NewReader(rawSnap))); err != nil {
		t.Fatalf("legacy restore failed: %v", err)
	}
	if restored.data.LastEventIndex != 50 {
		t.Fatalf("expected LastEventIndex backfilled to 50, got %d", restored.data.LastEventIndex)
	}

	// Verify /v1/applied with stale cursor after=1 sends snapshot at index 50, and after renew_host at index 51
	// heartbeat does NOT resend a redundant snapshot.
	svc := &Service{fsm: restored, done: make(chan struct{})}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	req := httptest.NewRequest(http.MethodGet, "/v1/applied?after=1", nil).WithContext(ctx)
	pr, pw := io.Pipe()
	rec := &streamingResponseWriter{header: http.Header{}, w: pw}
	streamDone := make(chan struct{})
	go func() {
		defer close(streamDone)
		defer pw.Close()
		svc.serveAppliedWithHeartbeat(rec, req, 30*time.Millisecond)
	}()

	dec := json.NewDecoder(pr)
	var first AppliedEvent
	if err := dec.Decode(&first); err != nil {
		t.Fatalf("expected snapshot for stale cursor after=1: %v", err)
	}
	if first.Type != "snapshot" || first.Index != 50 {
		t.Fatalf("first event = %+v, want snapshot at index 50", first)
	}

	// Now advance Index to 51 via renew_host (no AppliedEvent pushed) and let multiple heartbeats tick
	renRes := applyTestCmd(t, restored, 51, 1, command{
		Type:  "renew_host",
		Renew: &RenewRequest{OwnerToken: token, NowUnixMs: 1_700_000_005_000, LeaseTTLMs: 15_000},
	})
	if renRes.Err != nil {
		t.Fatalf("renew_host failed: %v", renRes.Err)
	}
	secondCh := make(chan error, 1)
	go func() {
		var second AppliedEvent
		secondCh <- dec.Decode(&second)
	}()
	select {
	case err := <-secondCh:
		t.Fatalf("expected no redundant snapshot after renew_host + heartbeat, got decode result err=%v", err)
	case <-time.After(120 * time.Millisecond):
		// Good: multiple 30ms heartbeats elapsed without emitting a redundant snapshot!
	}
	cancel()
	_ = pr.Close()
	<-streamDone
}

func TestLateToolCallWithExplicitInstanceCannotReopenCompletedOrCanceledInvocation(t *testing.T) {
	f := NewFSM("c-reopen")
	applyTestCmd(t, f, 1, 1, command{Type: "begin_leadership", ClusterID: "c-reopen", ReplicaID: "r1", ExpectedTerm: 1})
	act := applyTestCmd(t, f, 2, 1, command{
		Type: "bind_host",
		Activation: &ActivationRequest{
			ClusterID: "c-reopen", ReplicaID: "r1", HostInstanceID: "h1",
			LeadershipIndex: 1, Term: 1,
			Credential:    strings.Repeat("c", 40),
			BindNonceHash: strings.Repeat("d", 64),
			NowUnixMs:     1000, LeaseTTLMs: 15_000,
		},
	})
	if act.Err != nil || act.Activation == nil {
		t.Fatalf("bind failed: %v", act.Err)
	}
	token := act.Activation.OwnerToken
	applyTestCmd(t, f, 3, 1, command{
		Type:       "create_session",
		Session:    &Session{SessionID: "sess-reopen", BranchID: "main"},
		OwnerToken: token,
	})

	// 1. Assistant declares call-1; before-dispatch cancel completes it.
	asst := makeStageForTest(t, "asst-1", "sess-reopen", "main", "assistant_message", map[string]any{
		"role":    "assistant",
		"content": []map[string]any{{"type": "toolCall", "id": "call-1", "name": "node_exec"}},
	})
	if res := applyTestCmd(t, f, 4, 1, command{Type: "append_stage", Stage: &asst, ExpectedHead: 0, OwnerToken: token}); res.Err != nil {
		t.Fatalf("assistant_message failed: %v", res.Err)
	}
	instID := `["call","asst-1","call-1"]`
	cancelRes := makeStageForTest(t, "cancel-1", "sess-reopen", "main", "tool_result", map[string]any{
		"toolCallId":     "call-1",
		"callInstanceId": instID,
		"isError":        true,
		"details":        map[string]any{"decision": "cancel", "dispatchState": "not_dispatched"},
	})
	if res := applyTestCmd(t, f, 5, 1, command{Type: "append_stage", Stage: &cancelRes, ExpectedHead: 4, OwnerToken: token}); res.Err != nil {
		t.Fatalf("cancel tool_result failed: %v", res.Err)
	}

	// Late tool_call carrying the SAME explicit callInstanceId MUST be rejected by BOTH index and full-scan!
	lateCall := makeStageForTest(t, "late-call-1", "sess-reopen", "main", "tool_call", map[string]any{
		"toolCallId":     "call-1",
		"callInstanceId": instID,
		"toolName":       "node_exec",
	})
	f.mu.RLock()
	b := f.data.Branches[branchKey("sess-reopen", "main")]
	errIdx := f.validateStagePreconditionsLocked(lateCall, b)
	errScan := f.validateStagePreconditionsScanLocked(lateCall, b)
	f.mu.RUnlock()
	if errIdx == nil || errScan == nil || errIdx.Error() != errScan.Error() {
		t.Fatalf("expected both index and scan to reject late explicit tool_call: idx=%v scan=%v", errIdx, errScan)
	}
	if res := applyTestCmd(t, f, 6, 1, command{Type: "append_stage", Stage: &lateCall, ExpectedHead: 5, OwnerToken: token}); res.Err == nil {
		t.Fatalf("FSM accepted late explicit tool_call for already-canceled callInstanceId")
	}

	// 2. Normal completion also blocks late explicit tool_call for that instance.
	asst2 := makeStageForTest(t, "asst-2", "sess-reopen", "main", "assistant_message", map[string]any{
		"role":    "assistant",
		"content": []map[string]any{{"type": "toolCall", "id": "call-2", "name": "node_write"}},
	})
	if res := applyTestCmd(t, f, 7, 1, command{Type: "append_stage", Stage: &asst2, ExpectedHead: 5, OwnerToken: token}); res.Err != nil {
		t.Fatalf("asst-2 failed: %v", res.Err)
	}
	instID2 := `["call","asst-2","call-2"]`
	doneRes := makeStageForTest(t, "done-2", "sess-reopen", "main", "tool_result", map[string]any{
		"toolCallId":     "call-2",
		"callInstanceId": instID2,
		"isError":        false,
	})
	if res := applyTestCmd(t, f, 8, 1, command{Type: "append_stage", Stage: &doneRes, ExpectedHead: 7, OwnerToken: token}); res.Err != nil {
		t.Fatalf("done-2 failed: %v", res.Err)
	}
	lateCall2 := makeStageForTest(t, "late-call-2", "sess-reopen", "main", "tool_call", map[string]any{
		"toolCallId":     "call-2",
		"callInstanceId": instID2,
		"toolName":       "node_write",
	})
	if res := applyTestCmd(t, f, 9, 1, command{Type: "append_stage", Stage: &lateCall2, ExpectedHead: 8, OwnerToken: token}); res.Err == nil {
		t.Fatalf("FSM accepted late explicit tool_call for already-completed callInstanceId")
	}

	// 3. Keyless legacy tool_call reuse (no explicit callInstanceId) remains compatible.
	keylessCall := makeStageForTest(t, "legacy-call-1", "sess-reopen", "main", "tool_call", map[string]any{
		"toolCallId": "legacy-id",
		"toolName":   "node_exec",
	})
	if res := applyTestCmd(t, f, 10, 1, command{Type: "append_stage", Stage: &keylessCall, ExpectedHead: 8, OwnerToken: token}); res.Err != nil {
		t.Fatalf("legacy-call-1 failed: %v", res.Err)
	}
	keylessDone := makeStageForTest(t, "legacy-done-1", "sess-reopen", "main", "tool_result", map[string]any{
		"toolCallId": "legacy-id",
		"isError":    false,
	})
	if res := applyTestCmd(t, f, 11, 1, command{Type: "append_stage", Stage: &keylessDone, ExpectedHead: 10, OwnerToken: token}); res.Err != nil {
		t.Fatalf("legacy-done-1 failed: %v", res.Err)
	}
	keylessReuse := makeStageForTest(t, "legacy-call-2", "sess-reopen", "main", "tool_call", map[string]any{
		"toolCallId": "legacy-id",
		"toolName":   "node_exec",
	})
	if res := applyTestCmd(t, f, 12, 1, command{Type: "append_stage", Stage: &keylessReuse, ExpectedHead: 11, OwnerToken: token}); res.Err != nil {
		t.Fatalf("legacy keyless tool_call reuse should stay permitted, got: %v", res.Err)
	}
}

func TestHostLeaseExpiredCannotBeRenewed(t *testing.T) {
	f, token, logIdx := setupTestFSMWithHost(t, "c-expired-renew")
	// Bound at NowUnixMs=1_700_000_000_000 with TTL=15_000 -> LeaseExpiresUnixMs=1_700_000_015_000.

	// Renewal at exact expiry boundary (effectiveNow == LeaseExpiresUnixMs) still succeeds.
	logIdx++
	atBoundary := applyTestCmd(t, f, logIdx, 1, command{
		Type:  "renew_host",
		Renew: &RenewRequest{OwnerToken: token, NowUnixMs: 1_700_000_015_000, LeaseTTLMs: 15_000},
	})
	if atBoundary.Err != nil {
		t.Fatalf("renewal at exact expiry boundary failed: %v", atBoundary.Err)
	}
	if atBoundary.Activation.LeaseExpiresUnixMs != 1_700_000_030_000 {
		t.Fatalf("unexpected renewed lease expiry: %d", atBoundary.Activation.LeaseExpiresUnixMs)
	}

	// Renewal strictly after expiry (effectiveNow > LeaseExpiresUnixMs) MUST fail cleanly without mutating state.
	logIdx++
	afterExpiry := applyTestCmd(t, f, logIdx, 1, command{
		Type:  "renew_host",
		Renew: &RenewRequest{OwnerToken: token, NowUnixMs: 1_700_000_030_001, LeaseTTLMs: 15_000},
	})
	if afterExpiry.Err == nil || !strings.Contains(afterExpiry.Err.Error(), "host activation lease has expired") {
		t.Fatalf("expected expired lease renewal rejection, got: %v", afterExpiry.Err)
	}
	if f.data.HostActivation.LeaseExpiresUnixMs != 1_700_000_030_000 {
		t.Fatalf("rejected renewal mutated LeaseExpiresUnixMs to %d", f.data.HostActivation.LeaseExpiresUnixMs)
	}
	if f.data.LastLeaseNowUnixMs != 1_700_000_015_000 {
		t.Fatalf("rejected renewal mutated LastLeaseNowUnixMs to %d", f.data.LastLeaseNowUnixMs)
	}
	// Execution fencing remains governed by activation replacement/retirement (protocol §14.1), not lease expiry.
	f.mu.RLock()
	stillValid := f.validExecutionTokenLocked(token)
	f.mu.RUnlock()
	if !stillValid {
		t.Fatal("validExecutionTokenLocked must remain unaffected by lease expiry until replacement/retirement")
	}

	// Expired takeover by a replacement host succeeds cleanly at the same timestamp.
	expectedIdx := f.data.HostActivation.ActivationIndex
	logIdx++
	takeover := applyTestCmd(t, f, logIdx, 1, command{
		Type: "bind_host",
		Activation: &ActivationRequest{
			ClusterID:               "c-expired-renew",
			ReplicaID:               "r1",
			HostInstanceID:          "host-2",
			LeadershipIndex:         1,
			Term:                    1,
			ExpectedActivationIndex: &expectedIdx,
			AllowExpiredTakeover:    true,
			Credential:              strings.Repeat("z", 32),
			BindNonceHash:           strings.Repeat("y", 64),
			NowUnixMs:               1_700_000_030_001,
		},
	})
	if takeover.Err != nil || takeover.Activation == nil || takeover.Activation.HostInstanceID != "host-2" {
		t.Fatalf("expired takeover after failed renew did not succeed: err=%v act=%+v", takeover.Err, takeover.Activation)
	}
}

func TestHostLeaseExpiredFencesMutatingCommandsAndCompactEarlyReturn(t *testing.T) {
	// Part 1: Deterministic FSM-level fencing for expired host across mutating commands,
	// without advancing LastLeaseNowUnixMs, while retire_host still succeeds.
	f, token, logIdx := setupTestFSMWithHost(t, "c-expired-fence")
	// Bound at NowUnixMs=1_700_000_000_000, TTL=15_000 -> LeaseExpiresUnixMs=1_700_000_015_000.
	expiredNow := int64(1_700_000_015_001)
	prevLastLease := f.data.LastLeaseNowUnixMs

	st := makeStageForTest(t, "s-exp-1", "sess-exp", "main", "user_message", map[string]any{"text": "nope"})
	mutatingCmds := []struct {
		name string
		cmd  command
	}{
		{"append_stage", command{Type: "append_stage", Stage: &st, ExpectedHead: 0, OwnerToken: token, NowUnixMs: expiredNow}},
		{"create_session", command{Type: "create_session", Session: &Session{SessionID: "sess-exp", BranchID: "main", Config: raw(map[string]any{})}, OwnerToken: token, NowUnixMs: expiredNow}},
		{"compact_history", command{Type: "compact_history", Compact: &CompactRequest{SessionIDs: []string{"subagent-1"}}, OwnerToken: token, NowUnixMs: expiredNow}},
		{"delete_session", command{Type: "delete_session", DeleteSession: &DeleteSessionRequest{SessionID: "sess-exp"}, OwnerToken: token, NowUnixMs: expiredNow}},
		{"compact_context", command{Type: "compact_context", CompactContext: &CompactContextRequest{SessionID: "sess-exp"}, OwnerToken: token, NowUnixMs: expiredNow}},
		{"upsert_node", command{Type: "upsert_node", NodeUpsert: &NodeUpsertRequest{Node: ReplicatedNode{Name: "n1", URL: "http://127.0.0.1:9", Token: "t"}}, OwnerToken: token, NowUnixMs: expiredNow}},
		{"delete_node", command{Type: "delete_node", NodeName: "n1", OwnerToken: token, NowUnixMs: expiredNow}},
		{"set_invites", command{Type: "set_invites", BootstrapInvites: []string{"inv1"}, OwnerToken: token, NowUnixMs: expiredNow}},
		{"import_nodes_if_empty", command{Type: "import_nodes_if_empty", NodesImport: &NodesImportRequest{}, OwnerToken: token, NowUnixMs: expiredNow}},
		{"replace_nodes_registry", command{Type: "replace_nodes_registry", NodesReplace: &ReplaceNodesRegistryRequest{}, OwnerToken: token, NowUnixMs: expiredNow}},
		{"import_credentials_if_empty", command{Type: "import_credentials_if_empty", CredentialsImport: &CredentialsImportRequest{}, OwnerToken: token, NowUnixMs: expiredNow}},
		{"upsert_credential", command{Type: "upsert_credential", CredentialUpsert: &CredentialUpsertRequest{}, OwnerToken: token, NowUnixMs: expiredNow}},
		{"delete_credential", command{Type: "delete_credential", CredentialDelete: &CredentialDeleteRequest{}, OwnerToken: token, NowUnixMs: expiredNow}},
	}
	for _, tc := range mutatingCmds {
		logIdx++
		res := applyTestCmd(t, f, logIdx, 1, tc.cmd)
		if res.Err == nil || !strings.Contains(res.Err.Error(), "host activation lease has expired") {
			t.Fatalf("%s: expected host activation lease has expired, got %v", tc.name, res.Err)
		}
		if f.data.LastLeaseNowUnixMs != prevLastLease {
			t.Fatalf("%s: expired command mutated LastLeaseNowUnixMs from %d to %d", tc.name, prevLastLease, f.data.LastLeaseNowUnixMs)
		}
	}

	// Valid non-expired command succeeds and advances LastLeaseNowUnixMs.
	validNow := int64(1_700_000_014_500)
	logIdx++
	okSess := applyTestCmd(t, f, logIdx, 1, command{
		Type:       "create_session",
		Session:    &Session{SessionID: "sess-ok", BranchID: "main", Config: raw(map[string]any{})},
		OwnerToken: token,
		NowUnixMs:  validNow,
	})
	if okSess.Err != nil {
		t.Fatalf("non-expired create_session failed: %v", okSess.Err)
	}
	if f.data.LastLeaseNowUnixMs != validNow {
		t.Fatalf("expected LastLeaseNowUnixMs=%d, got %d", validNow, f.data.LastLeaseNowUnixMs)
	}

	// Even when lease is expired, retire_host MUST still succeed.
	logIdx++
	retireRes := applyTestCmd(t, f, logIdx, 1, command{Type: "retire_host", OwnerToken: token, NowUnixMs: expiredNow})
	if retireRes.Err != nil {
		t.Fatalf("retire_host after expiry failed: %v", retireRes.Err)
	}

	// Part 2: Service-level verification (real Raft) covering Commit, CreateSession,
	// CompactHistory (normal + early-return path), and RetireHost after lease expiry.
	s, err := Open(Config{
		ClusterID:       "c-svc-exp",
		ReplicaID:       "n1",
		DataDir:         t.TempDir(),
		RaftAddress:     "127.0.0.1:0",
		HTTPAddress:     "127.0.0.1:0",
		BearerToken:     "secret-token",
		StartupMode:     "bootstrap",
		AllowSingleNode: true,
		Peers:           []Peer{{ID: "n1", RaftAddress: "127.0.0.1:0", HTTPURL: "http://127.0.0.1:1"}},
	})
	if err != nil {
		t.Fatalf("Open single-node service: %v", err)
	}
	defer s.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	var view LeadershipView
	for {
		view, err = s.Leadership(ctx)
		if err == nil && view.Ready {
			break
		}
		if ctx.Err() != nil {
			t.Fatalf("timed out waiting for single-node leader: %v", err)
		}
		time.Sleep(25 * time.Millisecond)
	}
	act, err := s.BindHost(ctx, ActivationRequest{
		ClusterID:       view.ClusterID,
		ReplicaID:       view.ReplicaID,
		HostInstanceID:  "host-exp-svc",
		LeadershipIndex: view.Index,
		Term:            view.Term,
		BindNonce:       strings.Repeat("b", 32),
		LeaseTTLMs:      MinHostLeaseTTLMs,
	})
	if err != nil {
		t.Fatalf("BindHost: %v", err)
	}

	// Advance leader monotonic start backward by 2s so nextLeaseNowMs() exceeds LeaseExpiresUnixMs
	// deterministically without sleeping 1+ second.
	s.leaseClockMu.Lock()
	s.leaderMonoStart = s.leaderMonoStart.Add(-3 * time.Second)
	s.leaseClockMu.Unlock()

	s.fsm.mu.RLock()
	lastBefore := s.fsm.data.LastLeaseNowUnixMs
	s.fsm.mu.RUnlock()

	if _, err := s.CreateSession(ctx, Session{SessionID: "blocked-s", BranchID: "main", Config: raw(map[string]any{})}, act.OwnerToken); err == nil || !strings.Contains(err.Error(), "host activation lease has expired") {
		t.Fatalf("expected CreateSession expired error, got %v", err)
	}
	stage := makeStageForTest(t, "blocked-st", "blocked-s", "main", "user_message", map[string]any{"text": "hi"})
	if _, err := s.Commit(ctx, stage, 0, act.OwnerToken); err == nil || !strings.Contains(err.Error(), "host activation lease has expired") {
		t.Fatalf("expected Commit expired error, got %v", err)
	}
	if _, err := s.CompactHistory(ctx, CompactRequest{SessionIDs: []string{"subagent-9"}}, act.OwnerToken); err == nil || !strings.Contains(err.Error(), "host activation lease has expired") {
		t.Fatalf("expected CompactHistory expired error, got %v", err)
	}

	// Force CompactHistory early-return path (when peer lacks mcp-ctrl-compaction-v1 and only runtime:mcp-ctrl:* requested).
	s.fsm.mu.Lock()
	s.fsm.data.Cluster.Members = append(s.fsm.data.Cluster.Members, ClusterMember{ID: "peer-old", RaftAddress: "127.0.0.1:2", Suffrage: "voter"})
	s.fsm.mu.Unlock()
	s.peerCapsMu.Lock()
	s.peerCaps["peer-old"] = peerCapCacheEntry{
		caps:        baselineClusterCapabilities(),
		fetchedAt:   time.Now(),
		nextProbeAt: time.Now().Add(time.Minute),
	}
	s.peerCapsMu.Unlock()
	if _, err := s.CompactHistory(ctx, CompactRequest{SessionIDs: []string{"runtime:mcp-ctrl:1"}}, act.OwnerToken); err == nil || !strings.Contains(err.Error(), "host activation lease has expired") {
		t.Fatalf("expected CompactHistory early-return expired error, got %v", err)
	}

	s.fsm.mu.RLock()
	lastAfter := s.fsm.data.LastLeaseNowUnixMs
	s.fsm.mu.RUnlock()
	if lastAfter != lastBefore {
		t.Fatalf("expired service calls mutated LastLeaseNowUnixMs from %d to %d", lastBefore, lastAfter)
	}

	// RetireHost must STILL succeed after lease expiry.
	if err := s.RetireHost(ctx, act.OwnerToken); err != nil {
		t.Fatalf("RetireHost after expiry failed: %v", err)
	}
}

func TestMonitorLeadershipThrottledWarnLogging(t *testing.T) {
	if shouldLogMonitorLeadershipErr(nil) {
		t.Fatal("nil error should not log")
	}
	for _, ignored := range []error{
		context.Canceled,
		context.DeadlineExceeded,
		raft.ErrRaftShutdown,
		fmt.Errorf("wrapped: %w", context.Canceled),
		fmt.Errorf("wrapped: %w", raft.ErrRaftShutdown),
	} {
		if shouldLogMonitorLeadershipErr(ignored) {
			t.Fatalf("expected error %v to be ignored", ignored)
		}
	}
	if !shouldLogMonitorLeadershipErr(fmt.Errorf("transient quorum error")) {
		t.Fatal("expected real error to be logged")
	}

	var buf bytes.Buffer
	svc := &Service{cfg: Config{LogOutput: &buf}}
	var last time.Time
	t0 := time.Date(2026, 12, 6, 0, 0, 0, 0, time.UTC)
	svc.logMonitorLeadershipWarn(&last, t0, "warn-1")
	svc.logMonitorLeadershipWarn(&last, t0.Add(2*time.Second), "warn-2-throttled")
	svc.logMonitorLeadershipWarn(&last, t0.Add(5*time.Second), "warn-3-logged")

	lines := strings.Split(strings.TrimSpace(buf.String()), "\n")
	if len(lines) != 2 || lines[0] != "warn-1" || lines[1] != "warn-3-logged" {
		t.Fatalf("unexpected throttled log output: %q", buf.String())
	}
}

type streamingResponseWriter struct {
	header http.Header
	code   int
	w      io.Writer
}

func (s *streamingResponseWriter) Header() http.Header         { return s.header }
func (s *streamingResponseWriter) WriteHeader(code int)        { s.code = code }
func (s *streamingResponseWriter) Write(p []byte) (int, error) { return s.w.Write(p) }
func (s *streamingResponseWriter) Flush()                      {}
