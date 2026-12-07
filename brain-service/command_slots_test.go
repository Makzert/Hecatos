package brainservice

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"math/rand"
	"sort"
	"strings"
	"testing"
)

func TestUnfinishedJournalSlotsAcrossSessions(t *testing.T) {
	h := newHarness(t)
	request := func(id, session, commandID, epoch string) Stage {
		s := makeStage(t, id, "node_request", map[string]any{"toolCallId": "tool", "node": "node", "journalEpoch": epoch, "serializedBody": string(raw(map[string]any{"commandId": commandID, "streamId": "stream", "commandSeq": 1}))}, nil)
		s.SessionID = session
		s.ContentHash, _ = StageHash(s)
		return s
	}
	first := request("A", "s", "native-A", "epoch")
	a := h.commit(first, 0)
	if a.Err != nil {
		t.Fatal(a.Err)
	}
	if b := h.commit(request("B", "other", "native-B", "epoch"), 0); b.Err == nil {
		t.Fatal("conflicting slot accepted")
	}
	snap, err := h.f.Snapshot()
	if err != nil {
		t.Fatal(err)
	}
	sink := &memorySink{}
	if err = snap.Persist(sink); err != nil {
		t.Fatal(err)
	}
	snap.Release()
	restored := NewFSM("test")
	if err = restored.Restore(io.NopCloser(bytes.NewReader(sink.Bytes()))); err != nil {
		t.Fatal(err)
	}
	h.f = restored
	if b := h.commit(request("after-restore", "other", "native-B", "epoch"), 0); b.Err == nil {
		t.Fatal("snapshot lost unfinished allocation")
	}
	sub := h.commit(request("substep", "s", "native-A", "epoch"), a.Receipt.Head)
	if sub.Err != nil {
		t.Fatal(sub.Err)
	}
	other := h.commit(request("other-epoch", "other", "native-B", "other-epoch"), 0)
	if other.Err != nil {
		t.Fatal(other.Err)
	}
	done := h.commit(makeStage(t, "done", "tool_result", map[string]any{"toolCallId": "tool"}, nil), sub.Receipt.Head)
	if done.Err != nil {
		t.Fatal(done.Err)
	}
	if retry := h.commit(first, 0); retry.Err != nil || retry.Receipt.Index != a.Receipt.Index {
		t.Fatal("receipt changed", retry.Err)
	}
	if b := h.commit(request("B", "other", "native-B", "epoch"), other.Receipt.Head); b.Err != nil {
		t.Fatal("terminal allocation not released", b.Err)
	}
}

// referenceUnfinishedJournalRequests preserves the original O(N log N) full-scan
// specification from command_slots.go for differential verification against the
// incremental O(1) commandSlotIndex.
func referenceUnfinishedJournalRequests(stages map[string]CommittedStage) []Stage {
	ordered := make([]CommittedStage, 0, len(stages))
	for _, item := range stages {
		ordered = append(ordered, item)
	}
	sort.Slice(ordered, func(i, j int) bool {
		if ordered[i].Receipt.Index == ordered[j].Receipt.Index {
			return ordered[i].Stage.StageID < ordered[j].Stage.StageID
		}
		return ordered[i].Receipt.Index < ordered[j].Receipt.Index
	})
	type invocation struct {
		toolCallKey    string
		declared, done bool
		requests       []Stage
	}
	latest := map[string]*invocation{}
	instances := map[string]*invocation{}
	byRequestID := map[string]*invocation{}
	var calls []*invocation
	var orphanRequests []Stage
	makeCall := func(scope, key, owner string, declared bool) *invocation {
		value := &invocation{toolCallKey: key, declared: declared}
		latest[scope+key] = value
		instances[scope+owner] = value
		calls = append(calls, value)
		return value
	}
	for _, item := range ordered {
		stage := item.Stage
		scope := branchKey(stage.SessionID, stage.BranchID) + "\x00"
		var p map[string]json.RawMessage
		_ = json.Unmarshal(stage.Payload, &p)
		if stage.Kind == "context_change" {
			if jsonString(p["action"]) == "node_request_not_dispatched" {
				if opRef := jsonString(p["operationRef"]); opRef != "" {
					if inv := byRequestID[scope+opRef]; inv != nil && !inv.done {
						filtered := inv.requests[:0]
						removed := false
						for _, req := range inv.requests {
							if !removed && req.StageID == opRef {
								removed = true
								continue
							}
							filtered = append(filtered, req)
						}
						inv.requests = filtered
						delete(byRequestID, scope+opRef)
					}
				}
			}
			continue
		}
		if stage.Kind == "assistant_message" {
			var parts []map[string]json.RawMessage
			_ = json.Unmarshal(p["content"], &parts)
			for _, part := range parts {
				if jsonString(part["type"]) == "toolCall" {
					if key := stageToolCallKey(part["id"]); key != "" {
						makeCall(scope, key, callOwner(stage.StageID, part["id"], true), true)
					}
				}
			}
			continue
		}
		if stage.Kind != "tool_call" && stage.Kind != "node_request" && stage.Kind != "tool_result" {
			continue
		}
		key := stageToolCallKey(p["toolCallId"])
		if key == "" {
			if stage.Kind == "node_request" {
				orphanRequests = append(orphanRequests, stage)
			}
			continue
		}
		explicit := stageToolCallKey(p["callInstanceId"])
		var value *invocation
		if explicit != "" {
			value = instances[scope+explicit]
			if value == nil {
				value = &invocation{toolCallKey: key, declared: false}
				instances[scope+explicit] = value
				calls = append(calls, value)
			} else if value.toolCallKey != key {
				if stage.Kind == "node_request" {
					orphanRequests = append(orphanRequests, stage)
				}
				continue
			}
		} else {
			value = latest[scope+key]
			if value == nil || stage.Kind == "tool_call" && !value.declared {
				value = makeCall(scope, key, callOwner(stage.StageID, nil, false), false)
			}
		}
		if stage.Kind == "node_request" && !value.done {
			value.requests = append(value.requests, stage)
			if stage.StageID != "" {
				byRequestID[scope+stage.StageID] = value
			}
		}
		if stage.Kind == "tool_result" && !value.done {
			value.done = true
			for _, req := range value.requests {
				delete(byRequestID, scope+req.StageID)
			}
		}
	}
	requests := orphanRequests
	for _, call := range calls {
		if !call.done {
			requests = append(requests, call.requests...)
		}
	}
	return requests
}

func referenceHasConflict(stages map[string]CommittedStage, proposed journalSlot) bool {
	for _, previous := range referenceUnfinishedJournalRequests(stages) {
		old := stageJournalSlot(previous)
		if old != nil && old.key == proposed.key && old.commandID != proposed.commandID {
			return true
		}
	}
	return false
}

func TestCommandSlotIndexDifferentialRandomizedAndRestore(t *testing.T) {
	rng := rand.New(rand.NewSource(20261203))
	h := newHarness(t)
	sessions := []string{"s1", "s2"}
	toolIDs := []string{"t1", "t2", "t3"}
	nodes := []string{"node-a", "node-b"}
	epochs := []string{"e1", "e2"}
	seqs := []uint64{1, 2, 3}
	cmds := []string{"cmd-1", "cmd-2", "cmd-3"}

	heads := map[string]uint64{}
	knownInstances := map[string][]string{}
	stageCounter := 0

	makeNodeReq := func(id, sess, toolCallID, callInstanceID, node, epoch, cmdID string, seq uint64) Stage {
		payload := map[string]any{
			"node":           node,
			"journalEpoch":   epoch,
			"serializedBody": string(raw(map[string]any{"commandId": cmdID, "streamId": "st", "commandSeq": seq})),
		}
		if toolCallID != "" {
			payload["toolCallId"] = toolCallID
		}
		if callInstanceID != "" {
			payload["callInstanceId"] = callInstanceID
		}
		s := makeStage(t, id, "node_request", payload, nil)
		s.SessionID = sess
		s.ContentHash, _ = StageHash(s)
		return s
	}

	type probeEntry struct {
		stage Stage
		slot  journalSlot
	}
	var probes []probeEntry
	for _, node := range nodes {
		for _, epoch := range epochs {
			for _, seq := range seqs {
				for _, cmdID := range cmds {
					p := makeNodeReq("probe", "s1", "t1", "", node, epoch, cmdID, seq)
					probes = append(probes, probeEntry{stage: p, slot: *stageJournalSlot(p)})
				}
			}
		}
	}

	assertMatchesReference := func(step int) {
		t.Helper()
		h.f.mu.RLock()
		defer h.f.mu.RUnlock()
		unfinished := referenceUnfinishedJournalRequests(h.f.data.Stages)
		refSlots := make([]journalSlot, 0, len(unfinished))
		for _, prev := range unfinished {
			if old := stageJournalSlot(prev); old != nil {
				refSlots = append(refSlots, *old)
			}
		}
		for _, p := range probes {
			got := h.f.validateCommandSlotLocked(p.stage) != nil
			want := false
			for _, old := range refSlots {
				if old.key == p.slot.key && old.commandID != p.slot.commandID {
					want = true
					break
				}
			}
			if got != want {
				t.Fatalf("step %d: slot=%+v gotConflict=%v wantConflict=%v", step, p.slot, got, want)
			}
		}
	}

	for step := 0; step < 250; step++ {
		stageCounter++
		id := fmt.Sprintf("st-%d", stageCounter)
		sess := sessions[rng.Intn(len(sessions))]
		toolID := toolIDs[rng.Intn(len(toolIDs))]
		head := heads[sess]

		var st Stage
		action := rng.Intn(7)
		switch action {
		case 0: // assistant_message declaring 1-2 tool calls
			parts := []any{map[string]any{"type": "toolCall", "id": toolID}}
			if rng.Intn(2) == 0 {
				parts = append(parts, map[string]any{"type": "toolCall", "id": toolIDs[rng.Intn(len(toolIDs))]})
			}
			st = makeStage(t, id, "assistant_message", map[string]any{"content": parts}, nil)
			st.SessionID = sess
			st.ContentHash, _ = StageHash(st)
			if r := h.commit(st, head); r.Err == nil {
				heads[sess] = r.Receipt.Head
				// Record declared callInstanceId: ["call", stageId, toolId]
				rawID, _ := marshalJSON(toolID)
				rawTuple := fmt.Sprintf(`["call",%q,%s]`, id, string(rawID))
				knownInstances[sess] = append(knownInstances[sess], rawTuple)
			}
		case 1: // tool_call (with or without explicit callInstanceId)
			payload := map[string]any{"toolCallId": toolID}
			if rng.Intn(3) == 0 {
				if insts := knownInstances[sess]; len(insts) > 0 && rng.Intn(2) == 0 {
					payload["callInstanceId"] = insts[rng.Intn(len(insts))]
				} else {
					payload["callInstanceId"] = fmt.Sprintf("unknown-inst-%d", rng.Intn(5))
				}
			}
			st = makeStage(t, id, "tool_call", payload, nil)
			st.SessionID = sess
			st.ContentHash, _ = StageHash(st)
			if r := h.commit(st, head); r.Err == nil {
				heads[sess] = r.Receipt.Head
				knownInstances[sess] = append(knownInstances[sess], id)
			}
		case 2, 3: // node_request (normal, explicit, unknown explicit, or orphan without toolCallId)
			tc := toolID
			if rng.Intn(8) == 0 {
				tc = "" // orphan request
			}
			ci := ""
			if tc != "" && rng.Intn(3) == 0 {
				if insts := knownInstances[sess]; len(insts) > 0 && rng.Intn(2) == 0 {
					ci = insts[rng.Intn(len(insts))]
				} else {
					ci = fmt.Sprintf("unknown-inst-%d", rng.Intn(5))
				}
			}
			node := nodes[rng.Intn(len(nodes))]
			epoch := epochs[rng.Intn(len(epochs))]
			seq := seqs[rng.Intn(len(seqs))]
			cmdID := cmds[rng.Intn(len(cmds))]
			st = makeNodeReq(id, sess, tc, ci, node, epoch, cmdID, seq)
			r := h.commit(st, head)
			if tc == "" && r.Err == nil {
				t.Fatalf("step %d: journaled node_request without toolCallId was unexpectedly accepted", step)
			}
			if r.Err == nil {
				heads[sess] = r.Receipt.Head
			}
		case 4, 5: // tool_result (implicit or explicit)
			payload := map[string]any{"toolCallId": toolID}
			if rng.Intn(3) == 0 {
				if insts := knownInstances[sess]; len(insts) > 0 && rng.Intn(2) == 0 {
					payload["callInstanceId"] = insts[rng.Intn(len(insts))]
				} else {
					payload["callInstanceId"] = fmt.Sprintf("unknown-inst-%d", rng.Intn(5))
				}
			}
			st = makeStage(t, id, "tool_result", payload, nil)
			st.SessionID = sess
			st.ContentHash, _ = StageHash(st)
			if r := h.commit(st, head); r.Err == nil {
				heads[sess] = r.Receipt.Head
			}
		case 6: // unrelated stage kind
			st = makeStage(t, id, "user_message", map[string]any{"text": "hi"}, nil)
			st.SessionID = sess
			st.ContentHash, _ = StageHash(st)
			if r := h.commit(st, head); r.Err == nil {
				heads[sess] = r.Receipt.Head
			}
		}

		assertMatchesReference(step)

		// Periodically snapshot & restore to verify rebuildCommandSlotIndex equivalence.
		if step%40 == 39 {
			snap, err := h.f.Snapshot()
			if err != nil {
				t.Fatalf("step %d: snapshot failed: %v", step, err)
			}
			sink := &memorySink{}
			if err := snap.Persist(sink); err != nil {
				t.Fatalf("step %d: persist failed: %v", step, err)
			}
			snap.Release()
			restored := NewFSM("test")
			if err := restored.Restore(io.NopCloser(bytes.NewReader(sink.Bytes()))); err != nil {
				t.Fatalf("step %d: restore failed: %v", step, err)
			}
			h.f = restored
			assertMatchesReference(step)
		}
	}
}

func TestCommandSlotIndexDoneCallIgnoresLateNodeRequest(t *testing.T) {
	// Directly test the !value.done guard in commandSlotIndex.observe as well
	// as undeclared explicit callInstanceId isolation under idx.instances.
	idx := newCommandSlotIndex()
	stages := map[string]CommittedStage{}
	add := func(seqIdx uint64, s Stage) {
		stages[s.StageID] = CommittedStage{Stage: s, Receipt: Receipt{StageID: s.StageID, Index: seqIdx}}
		idx.observe(s)
	}
	req1 := makeStage(t, "r1", "node_request", map[string]any{
		"toolCallId":     "t1",
		"callInstanceId": "missing-explicit",
		"node":           "n",
		"journalEpoch":   "e",
		"serializedBody": string(raw(map[string]any{"commandId": "c1", "streamId": "st", "commandSeq": 1})),
	}, nil)
	add(1, req1)
	if !idx.hasConflict(journalSlot{key: stageJournalSlot(req1).key, commandID: "c2"}) {
		t.Fatal("expected conflict for undeclared explicit callInstanceId")
	}
	res := makeStage(t, "res1", "tool_result", map[string]any{
		"toolCallId":     "t1",
		"callInstanceId": "missing-explicit",
	}, nil)
	add(2, res)
	if idx.hasConflict(journalSlot{key: stageJournalSlot(req1).key, commandID: "c2"}) {
		t.Fatal("expected slot released after matching explicit tool_result")
	}
	// Late node_request targeting already-done call via its explicit callInstanceId
	// must NOT re-activate the slot (matches reference scan where !call.done skips it).
	reqLate := makeStage(t, "r2", "node_request", map[string]any{
		"toolCallId":     "t1",
		"callInstanceId": "missing-explicit",
		"node":           "n",
		"journalEpoch":   "e",
		"serializedBody": string(raw(map[string]any{"commandId": "c3", "streamId": "st", "commandSeq": 2})),
	}, nil)
	add(3, reqLate)
	lateSlot := stageJournalSlot(reqLate)
	if idx.hasConflict(journalSlot{key: lateSlot.key, commandID: "c4"}) {
		t.Fatal("late node_request on done call must not activate slot")
	}
	if referenceHasConflict(stages, journalSlot{key: lateSlot.key, commandID: "c4"}) {
		t.Fatal("reference scan unexpectedly conflicted on done call")
	}
	rebuilt := rebuildCommandSlotIndex(stages)
	if rebuilt.hasConflict(journalSlot{key: lateSlot.key, commandID: "c4"}) {
		t.Fatal("rebuilt index unexpectedly conflicted on done call")
	}
}

func TestExplicitUndeclaredCallInstanceReleasesSlotWithoutClobberingLatest(t *testing.T) {
	h := newHarness(t)
	var head uint64
	commit := func(s Stage) {
		t.Helper()
		r := h.commit(s, head)
		if r.Err != nil {
			t.Fatalf("commit %s failed: %v", s.StageID, r.Err)
		}
		head = r.Receipt.Head
	}
	// 1. Declare an invocation of toolCallId "t1" via assistant_message and allocate slot seq=1 implicitly.
	commit(makeStage(t, "asst-1", "assistant_message", map[string]any{
		"content": []any{map[string]any{"type": "toolCall", "id": "t1"}},
	}, nil))
	declaredReq := makeStage(t, "req-declared", "node_request", map[string]any{
		"toolCallId":     "t1",
		"node":           "node-a",
		"journalEpoch":   "epoch-1",
		"serializedBody": string(raw(map[string]any{"commandId": "cmd-declared", "streamId": "st", "commandSeq": 1})),
	}, nil)
	commit(declaredReq)

	// 2. Commit a journaled node_request for the same toolCallId "t1" with an undeclared explicit callInstanceId.
	undeclaredReq := makeStage(t, "req-undeclared", "node_request", map[string]any{
		"toolCallId":     "t1",
		"callInstanceId": "undeclared-inst",
		"node":           "node-a",
		"journalEpoch":   "epoch-1",
		"serializedBody": string(raw(map[string]any{"commandId": "cmd-undeclared", "streamId": "st", "commandSeq": 2})),
	}, nil)
	commit(undeclaredReq)

	declaredSlot := *stageJournalSlot(declaredReq)
	undeclaredSlot := *stageJournalSlot(undeclaredReq)
	checkConflict := func(label string, slot journalSlot, otherCmd string, want bool) {
		t.Helper()
		probe := journalSlot{key: slot.key, commandID: otherCmd}
		h.f.mu.RLock()
		gotIdx := h.f.slotIndex.hasConflict(probe)
		gotRef := referenceHasConflict(h.f.data.Stages, probe)
		gotRebuilt := rebuildCommandSlotIndex(h.f.data.Stages).hasConflict(probe)
		h.f.mu.RUnlock()
		if gotIdx != want || gotRef != want || gotRebuilt != want {
			t.Fatalf("%s: conflict mismatch idx=%v ref=%v rebuilt=%v want=%v", label, gotIdx, gotRef, gotRebuilt, want)
		}
	}
	checkConflict("both active (declared)", declaredSlot, "cmd-other", true)
	checkConflict("both active (undeclared)", undeclaredSlot, "cmd-other", true)

	// 3. Complete the undeclared explicit invocation: its slot must be released without touching the declared invocation.
	commit(makeStage(t, "res-undeclared", "tool_result", map[string]any{
		"toolCallId":     "t1",
		"callInstanceId": "undeclared-inst",
	}, nil))
	checkConflict("after explicit result (undeclared released)", undeclaredSlot, "cmd-other", false)
	checkConflict("after explicit result (declared still active)", declaredSlot, "cmd-other", true)

	// 4. An implicit tool_result for "t1" must still resolve to idx.latest (not clobbered by undeclared-inst)
	// and release the declared invocation's slot.
	commit(makeStage(t, "res-declared", "tool_result", map[string]any{
		"toolCallId": "t1",
	}, nil))
	checkConflict("after implicit result (declared released)", declaredSlot, "cmd-other", false)
}

func TestJournaledNodeRequestWithoutToolCallIDRejectedAndLegacyRestoreCompatible(t *testing.T) {
	h := newHarness(t)
	orphan := makeStage(t, "orphan-req", "node_request", map[string]any{
		"node":           "node-a",
		"journalEpoch":   "epoch-1",
		"serializedBody": string(raw(map[string]any{"commandId": "cmd-orphan", "streamId": "st", "commandSeq": 1})),
	}, nil)
	if r := h.commit(orphan, 0); r.Err == nil {
		t.Fatal("journaled node_request without toolCallId must be rejected")
	}
	emptyID := makeStage(t, "empty-id-req", "node_request", map[string]any{
		"toolCallId":     "",
		"node":           "node-a",
		"journalEpoch":   "epoch-1",
		"serializedBody": string(raw(map[string]any{"commandId": "cmd-empty", "streamId": "st", "commandSeq": 1})),
	}, nil)
	if r := h.commit(emptyID, 0); r.Err == nil {
		t.Fatal("journaled node_request with empty toolCallId must be rejected")
	}
	// Non-journaled node_request without toolCallId has no journal slot and remains unaffected.
	nonJournaled := makeStage(t, "non-journaled", "node_request", map[string]any{"pathname": "/health"}, nil)
	if r := h.commit(nonJournaled, 0); r.Err != nil {
		t.Fatalf("non-journaled node_request unexpectedly rejected: %v", r.Err)
	}
	// Legacy v2 snapshot containing an orphan journaled node_request must still restore cleanly
	// and preserve conflict detection against that legacy slot.
	h.f.mu.Lock()
	h.f.data.Stages[orphan.StageID] = CommittedStage{Stage: orphan, Receipt: Receipt{StageID: orphan.StageID, Index: 99, Term: 1, Head: 99, ContentHash: orphan.ContentHash}}
	h.f.mu.Unlock()
	snap, err := h.f.Snapshot()
	if err != nil {
		t.Fatal(err)
	}
	sink := &memorySink{}
	if err := snap.Persist(sink); err != nil {
		t.Fatal(err)
	}
	snap.Release()
	restored := NewFSM("test")
	if err := restored.Restore(io.NopCloser(bytes.NewReader(sink.Bytes()))); err != nil {
		t.Fatalf("legacy snapshot restore failed: %v", err)
	}
	h.f = restored
	conflicting := makeStage(t, "conflict-after-restore", "node_request", map[string]any{
		"toolCallId":     "t1",
		"node":           "node-a",
		"journalEpoch":   "epoch-1",
		"serializedBody": string(raw(map[string]any{"commandId": "cmd-other", "streamId": "st", "commandSeq": 1})),
	}, nil)
	head := h.f.data.Branches[branchKey("s", "main")].Head
	if r := h.commit(conflicting, head); r.Err == nil {
		t.Fatal("restored legacy orphan slot did not block conflicting command")
	}
}

func TestCrossToolCallIDExplicitInstanceCannotReleaseOtherSlot(t *testing.T) {
	h := newHarness(t)
	var head uint64
	commit := func(s Stage) {
		t.Helper()
		r := h.commit(s, head)
		if r.Err != nil {
			t.Fatalf("commit %s failed: %v", s.StageID, r.Err)
		}
		head = r.Receipt.Head
	}

	instA := `["call","asst-1","call-A"]`
	commit(makeStage(t, "asst-1", "assistant_message", map[string]any{
		"content": []any{map[string]any{"type": "toolCall", "id": "call-A"}},
	}, nil))
	reqA := makeStage(t, "req-A", "node_request", map[string]any{
		"toolCallId":     "call-A",
		"callInstanceId": instA,
		"node":           "node-a",
		"journalEpoch":   "epoch-1",
		"serializedBody": string(raw(map[string]any{"commandId": "cmd-A", "streamId": "st", "commandSeq": 1})),
	}, nil)
	commit(reqA)

	// A tool_result with a DIFFERENT toolCallId ("call-B") referencing call-A's callInstanceId
	// must NOT release call-A's active journal slot.
	commit(makeStage(t, "res-wrong-toolcall", "tool_result", map[string]any{
		"toolCallId":     "call-B",
		"callInstanceId": instA,
	}, nil))

	probe := journalSlot{key: stageJournalSlot(reqA).key, commandID: "cmd-conflict"}
	h.f.mu.RLock()
	idxActive := h.f.slotIndex.hasConflict(probe)
	refActive := referenceHasConflict(h.f.data.Stages, probe)
	rebuiltActive := rebuildCommandSlotIndex(h.f.data.Stages).hasConflict(probe)
	h.f.mu.RUnlock()
	if !idxActive || !refActive || !rebuiltActive {
		t.Fatalf("cross-toolCallId tool_result prematurely released slot: idx=%v ref=%v rebuilt=%v", idxActive, refActive, rebuiltActive)
	}

	// Only a matching toolCallId ("call-A") result releases the slot.
	commit(makeStage(t, "res-right-toolcall", "tool_result", map[string]any{
		"toolCallId":     "call-A",
		"callInstanceId": instA,
	}, nil))
	h.f.mu.RLock()
	idxAfter := h.f.slotIndex.hasConflict(probe)
	h.f.mu.RUnlock()
	if idxAfter {
		t.Fatal("matching tool_result failed to release call-A slot")
	}

	// M-7 regression: committing a NEW journaled node_request whose callInstanceId belongs to a different toolCallId MUST be rejected!
	badReq := makeStage(t, "req-mismatch-inst", "node_request", map[string]any{
		"toolCallId":     "call-B",
		"callInstanceId": instA,
		"node":           "n1",
		"journalEpoch":   "ep1",
		"serializedBody": `{"commandId":"cmd-mismatch","streamId":"s1","commandSeq":9}`,
	}, nil)
	if r := h.commit(badReq, head); r.Err == nil || !strings.Contains(r.Err.Error(), "different toolCallId") {
		t.Fatalf("expected mismatched callInstanceId node_request to be rejected, got err=%v", r.Err)
	}
}

func TestCommandSlotNotDispatchedFreesSlotAndSurvivesRestore(t *testing.T) {
	h := newHarness(t)
	req := func(id, session, toolCallID, cmdID string, seq uint64) Stage {
		s := makeStage(t, id, "node_request", map[string]any{
			"toolCallId":     toolCallID,
			"node":           "node-a",
			"journalEpoch":   "epoch-1",
			"serializedBody": string(raw(map[string]any{"commandId": cmdID, "streamId": "stream", "commandSeq": seq})),
		}, nil)
		s.SessionID = session
		s.ContentHash, _ = StageHash(s)
		return s
	}

	callS := makeStage(t, "call-s", "tool_call", map[string]any{"toolCallId": "tc-1"}, nil)
	rCall := h.commit(callS, 0)
	if rCall.Err != nil {
		t.Fatal(rCall.Err)
	}
	r1 := h.commit(req("req-1", "s", "tc-1", "cmd-1", 1), rCall.Receipt.Head)
	if r1.Err != nil {
		t.Fatal(r1.Err)
	}
	headS := r1.Receipt.Head

	// Conflicting commandSeq=1 on another session is blocked while req-1 is active.
	if b := h.commit(req("req-other-blocked", "other", "tc-other", "cmd-other", 1), 0); b.Err == nil {
		t.Fatal("conflicting slot accepted while req-1 active")
	}

	// Release req-1 via node_request_not_dispatched (no toolCallId!).
	rel := makeStage(t, "req-1:not_dispatched", "context_change", map[string]any{
		"action":        "node_request_not_dispatched",
		"operationRef":  "req-1",
		"dispatchState": "aborted_before_dispatch",
		"reason":        "tls_abort",
	}, nil)
	rRel := h.commit(rel, headS)
	if rRel.Err != nil {
		t.Fatalf("node_request_not_dispatched failed: %v", rRel.Err)
	}
	headS = rRel.Receipt.Head

	h.f.mu.RLock()
	if h.f.slotIndex.hasActiveBranch(branchKey("s", "main")) {
		t.Fatal("expected branchActive to be zero after releasing only active request")
	}
	if len(h.f.slotIndex.active) != 0 || len(h.f.slotIndex.byStageID) != 0 {
		t.Fatalf("expected active and byStageID to be empty, got active=%+v byStageID=%+v", h.f.slotIndex.active, h.f.slotIndex.byStageID)
	}
	h.f.mu.RUnlock()

	// Snapshot + Restore must preserve the freed slot.
	h.f = snapshotRestoreFSM(t, h.f)
	h.f.mu.RLock()
	if h.f.slotIndex.hasActiveBranch(branchKey("s", "main")) || len(h.f.slotIndex.active) != 0 || len(h.f.slotIndex.byStageID) != 0 {
		t.Fatalf("restored index leaked freed slot: active=%+v branchActive=%+v byStageID=%+v", h.f.slotIndex.active, h.f.slotIndex.branchActive, h.f.slotIndex.byStageID)
	}
	h.f.mu.RUnlock()

	// Same commandSeq=1 can now be reused on s with a new commandId.
	rReuse := h.commit(req("req-reuse", "s", "tc-1", "cmd-reuse", 1), headS)
	if rReuse.Err != nil {
		t.Fatalf("reusing freed commandSeq=1 failed: %v", rReuse.Err)
	}
	headS = rReuse.Receipt.Head

	// Release req-reuse and cancel the tool call with not_dispatched.
	rRel2 := h.commit(makeStage(t, "req-reuse:not_dispatched", "context_change", map[string]any{
		"action":        "node_request_not_dispatched",
		"operationRef":  "req-reuse",
		"dispatchState": "aborted_before_dispatch",
	}, nil), headS)
	if rRel2.Err != nil {
		t.Fatal(rRel2.Err)
	}
	headS = rRel2.Receipt.Head

	rCancel := h.commit(makeStage(t, "cancel-s", "tool_result", map[string]any{
		"toolCallId": "tc-1",
		"details":    map[string]any{"decision": "cancel", "dispatchState": "not_dispatched"},
	}, nil), headS)
	if rCancel.Err != nil {
		t.Fatalf("not_dispatched cancel failed after slot release: %v", rCancel.Err)
	}

	// Another session can now also reuse commandSeq=1 cleanly.
	rOther := h.commit(req("req-other-ok", "other", "tc-other", "cmd-other", 1), 0)
	if rOther.Err != nil {
		t.Fatalf("other session reuse of freed commandSeq=1 failed: %v", rOther.Err)
	}
	otherDone := makeStage(t, "done-other", "tool_result", map[string]any{"toolCallId": "tc-other"}, nil)
	otherDone.SessionID = "other"
	otherDone.ContentHash, _ = StageHash(otherDone)
	if r := h.commit(otherDone, rOther.Receipt.Head); r.Err != nil {
		t.Fatal(r.Err)
	}
	h.f.mu.RLock()
	if len(h.f.slotIndex.active) != 0 || len(h.f.slotIndex.byStageID) != 0 {
		t.Fatalf("expected empty active/byStageID at end, got active=%+v byStageID=%+v", h.f.slotIndex.active, h.f.slotIndex.byStageID)
	}
	h.f.mu.RUnlock()
}

func TestCommandSlotCompositePartialReleaseKeepsRemainingSlotActive(t *testing.T) {
	h := newHarness(t)
	req := func(id, session, toolCallID, cmdID string, seq uint64) Stage {
		s := makeStage(t, id, "node_request", map[string]any{
			"toolCallId":     toolCallID,
			"node":           "node-a",
			"journalEpoch":   "epoch-1",
			"serializedBody": string(raw(map[string]any{"commandId": cmdID, "streamId": "stream", "commandSeq": seq})),
		}, nil)
		s.SessionID = session
		s.ContentHash, _ = StageHash(s)
		return s
	}

	c := h.commit(makeStage(t, "call-1", "tool_call", map[string]any{"toolCallId": "tc-comp"}, nil), 0)
	if c.Err != nil {
		t.Fatal(c.Err)
	}
	r1 := h.commit(req("req-1", "s", "tc-comp", "cmd-1", 1), c.Receipt.Head)
	if r1.Err != nil {
		t.Fatal(r1.Err)
	}
	r2 := h.commit(req("req-2", "s", "tc-comp", "cmd-2", 2), r1.Receipt.Head)
	if r2.Err != nil {
		t.Fatal(r2.Err)
	}
	headS := r2.Receipt.Head

	// Release only req-1 (seq=1); req-2 (seq=2) must remain active.
	rel1 := h.commit(makeStage(t, "req-1:not_dispatched", "context_change", map[string]any{
		"action":        "node_request_not_dispatched",
		"operationRef":  "req-1",
		"dispatchState": "aborted_before_dispatch",
	}, nil), headS)
	if rel1.Err != nil {
		t.Fatal(rel1.Err)
	}
	headS = rel1.Receipt.Head

	h.f.mu.RLock()
	if got := h.f.slotIndex.branchActive[branchKey("s", "main")]; got != 1 {
		t.Fatalf("branchActive = %d, want 1", got)
	}
	h.f.mu.RUnlock()

	// Snapshot + Restore must keep seq=1 free and seq=2 blocked.
	h.f = snapshotRestoreFSM(t, h.f)

	if r := h.commit(req("other-seq2-blocked", "other", "tc-o2", "cmd-o2", 2), 0); r.Err == nil {
		t.Fatal("remaining composite slot seq=2 failed to block conflicting command after partial release + restore")
	}
	rOther1 := h.commit(req("other-seq1-ok", "other", "tc-o1", "cmd-o1", 1), 0)
	if rOther1.Err != nil {
		t.Fatalf("released composite slot seq=1 was not freed: %v", rOther1.Err)
	}
	headOther := rOther1.Receipt.Head

	// not_dispatched cancel on s must still be rejected while req-2 is active.
	if r := h.commit(makeStage(t, "bad-cancel", "tool_result", map[string]any{
		"toolCallId": "tc-comp",
		"details":    map[string]any{"decision": "cancel", "dispatchState": "not_dispatched"},
	}, nil), headS); r.Err == nil {
		t.Fatal("not_dispatched cancel accepted while second composite request still active")
	}

	// Releasing req-2 frees seq=2 and decrements branchActive[s] to 0.
	rel2 := h.commit(makeStage(t, "req-2:not_dispatched", "context_change", map[string]any{
		"action":        "node_request_not_dispatched",
		"operationRef":  "req-2",
		"dispatchState": "aborted_before_dispatch",
	}, nil), headS)
	if rel2.Err != nil {
		t.Fatal(rel2.Err)
	}
	headS = rel2.Receipt.Head

	h.f.mu.RLock()
	if h.f.slotIndex.hasActiveBranch(branchKey("s", "main")) {
		t.Fatalf("expected branchActive[s] to be 0 after releasing both slots, got %+v", h.f.slotIndex.branchActive)
	}
	h.f.mu.RUnlock()

	if r := h.commit(makeStage(t, "ok-cancel", "tool_result", map[string]any{
		"toolCallId": "tc-comp",
		"details":    map[string]any{"decision": "cancel", "dispatchState": "not_dispatched"},
	}, nil), headS); r.Err != nil {
		t.Fatalf("cancel failed after releasing all composite requests: %v", r.Err)
	}
	if r := h.commit(req("other-seq2-ok", "other", "tc-o2", "cmd-o2", 2), headOther); r.Err != nil {
		t.Fatalf("seq=2 remained blocked after req-2 release: %v", r.Err)
	}
}

func TestCommandSlotNotDispatchedDifferentialAndRestore(t *testing.T) {
	rng := rand.New(rand.NewSource(20261207))
	h := newHarness(t)
	sessions := []string{"s1", "s2"}
	toolIDs := []string{"t1", "t2", "t3"}
	nodes := []string{"node-a", "node-b"}
	epochs := []string{"e1", "e2"}
	seqs := []uint64{1, 2, 3}
	cmds := []string{"cmd-1", "cmd-2", "cmd-3"}

	heads := map[string]uint64{}
	knownInstances := map[string][]string{}
	requestIDs := map[string][]string{}

	makeNodeReq := func(id, sess, toolCallID, callInstanceID, node, epoch, cmdID string, seq uint64) Stage {
		payload := map[string]any{
			"toolCallId":     toolCallID,
			"node":           node,
			"journalEpoch":   epoch,
			"serializedBody": string(raw(map[string]any{"commandId": cmdID, "streamId": "st", "commandSeq": seq})),
		}
		if callInstanceID != "" {
			payload["callInstanceId"] = callInstanceID
		}
		s := makeStage(t, id, "node_request", payload, nil)
		s.SessionID = sess
		s.ContentHash, _ = StageHash(s)
		return s
	}

	type probeEntry struct {
		stage Stage
		slot  journalSlot
	}
	var probes []probeEntry
	for _, node := range nodes {
		for _, epoch := range epochs {
			for _, seq := range seqs {
				for _, cmdID := range cmds {
					p := makeNodeReq("probe", "s1", "t1", "", node, epoch, cmdID, seq)
					probes = append(probes, probeEntry{stage: p, slot: *stageJournalSlot(p)})
				}
			}
		}
	}

	assertMatchesReference := func(step int) {
		t.Helper()
		h.f.mu.RLock()
		defer h.f.mu.RUnlock()
		unfinished := referenceUnfinishedJournalRequests(h.f.data.Stages)
		refSlots := make([]journalSlot, 0, len(unfinished))
		for _, prev := range unfinished {
			if old := stageJournalSlot(prev); old != nil {
				refSlots = append(refSlots, *old)
			}
		}
		for _, p := range probes {
			got := h.f.validateCommandSlotLocked(p.stage) != nil
			want := false
			for _, old := range refSlots {
				if old.key == p.slot.key && old.commandID != p.slot.commandID {
					want = true
					break
				}
			}
			if got != want {
				t.Fatalf("step %d: slot=%+v gotConflict=%v wantConflict=%v", step, p.slot, got, want)
			}
		}
	}

	for step := 1; step <= 260; step++ {
		id := fmt.Sprintf("nd-%d", step)
		sess := sessions[rng.Intn(len(sessions))]
		toolID := toolIDs[rng.Intn(len(toolIDs))]
		head := heads[sess]

		switch rng.Intn(7) {
		case 0:
			st := makeStage(t, id, "assistant_message", map[string]any{
				"content": []any{map[string]any{"type": "toolCall", "id": toolID}},
			}, nil)
			st.SessionID = sess
			st.ContentHash, _ = StageHash(st)
			if r := h.commit(st, head); r.Err == nil {
				heads[sess] = r.Receipt.Head
				rawID, _ := marshalJSON(toolID)
				knownInstances[sess] = append(knownInstances[sess], fmt.Sprintf(`["call",%q,%s]`, id, string(rawID)))
			}
		case 1:
			payload := map[string]any{"toolCallId": toolID}
			if insts := knownInstances[sess]; len(insts) > 0 && rng.Intn(2) == 0 {
				payload["callInstanceId"] = insts[rng.Intn(len(insts))]
			}
			st := makeStage(t, id, "tool_call", payload, nil)
			st.SessionID = sess
			st.ContentHash, _ = StageHash(st)
			if r := h.commit(st, head); r.Err == nil {
				heads[sess] = r.Receipt.Head
			}
		case 2, 3:
			ci := ""
			if insts := knownInstances[sess]; len(insts) > 0 && rng.Intn(2) == 0 {
				ci = insts[rng.Intn(len(insts))]
			}
			st := makeNodeReq(id, sess, toolID, ci, nodes[rng.Intn(len(nodes))], epochs[rng.Intn(len(epochs))], cmds[rng.Intn(len(cmds))], seqs[rng.Intn(len(seqs))])
			if r := h.commit(st, head); r.Err == nil {
				heads[sess] = r.Receipt.Head
				requestIDs[sess] = append(requestIDs[sess], id)
			}
		case 4, 5:
			opRef := "missing"
			if reqs := requestIDs[sess]; len(reqs) > 0 && rng.Intn(4) != 0 {
				opRef = reqs[rng.Intn(len(reqs))]
			}
			st := makeStage(t, id, "context_change", map[string]any{
				"action":        "node_request_not_dispatched",
				"operationRef":  opRef,
				"dispatchState": "aborted_before_dispatch",
			}, nil)
			st.SessionID = sess
			st.ContentHash, _ = StageHash(st)
			if r := h.commit(st, head); r.Err == nil {
				heads[sess] = r.Receipt.Head
			}
		case 6:
			payload := map[string]any{"toolCallId": toolID}
			if insts := knownInstances[sess]; len(insts) > 0 && rng.Intn(2) == 0 {
				payload["callInstanceId"] = insts[rng.Intn(len(insts))]
			}
			st := makeStage(t, id, "tool_result", payload, nil)
			st.SessionID = sess
			st.ContentHash, _ = StageHash(st)
			if r := h.commit(st, head); r.Err == nil {
				heads[sess] = r.Receipt.Head
			}
		}

		assertMatchesReference(step)
		if step%45 == 0 {
			h.f = snapshotRestoreFSM(t, h.f)
			assertMatchesReference(step)
		}
	}
}
