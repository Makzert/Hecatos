package brainservice

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/rand"
	"reflect"
	"testing"
)

func recoveryRequestStage(t *testing.T, id string) Stage {
	return makeStage(t, id, "node_request", map[string]any{"toolCallId": "call", "pathname": "/write", "serializedBody": `{"commandId":"original"}`}, nil)
}
func beforeDispatchCancelStage(t *testing.T) Stage {
	return makeStage(t, "skipped", "tool_result", map[string]any{"toolCallId": "call", "details": map[string]any{"operationRef": "original-call", "decision": "cancel", "dispatchState": "not_dispatched"}}, nil)
}
func TestRecoveryStagePreconditionsRejectBothLosingOrders(t *testing.T) {
	for _, order := range []string{"cancel-first", "request-first"} {
		t.Run(order, func(t *testing.T) {
			h := newHarness(t)
			call := h.commit(makeStage(t, "original-call", "tool_call", map[string]any{"toolCallId": "call"}, nil), 0)
			if call.Err != nil {
				t.Fatal(call.Err)
			}
			first, second := beforeDispatchCancelStage(t), recoveryRequestStage(t, "request")
			if order == "request-first" {
				first, second = second, first
			}
			accepted := h.commit(first, call.Receipt.Head)
			if accepted.Err != nil {
				t.Fatal(accepted.Err)
			}
			before := cloneJSON(*h.f.data.Branches[branchKey("s", "main")])
			if loser := h.commit(second, accepted.Receipt.Head); loser.Err == nil {
				t.Fatal("both cancellation-before-dispatch and request confirmation were accepted")
			}
			if _, exists := h.f.data.Stages[second.StageID]; exists {
				t.Fatal("rejected stage was stored")
			}
			if !reflect.DeepEqual(before, *h.f.data.Branches[branchKey("s", "main")]) {
				t.Fatal("rejected transition changed branch state")
			}
			if retry := h.commit(first, 0); retry.Err != nil || !reflect.DeepEqual(retry.Receipt, accepted.Receipt) {
				t.Fatal("original receipt retry changed", retry.Err)
			}
		})
	}
}
func TestCompositeRequestsAndRealNodeCancellationRemainValid(t *testing.T) {
	h := newHarness(t)
	call := h.commit(makeStage(t, "original-call", "tool_call", map[string]any{"toolCallId": "call"}, nil), 0)
	if call.Err != nil {
		t.Fatal(call.Err)
	}
	first := recoveryRequestStage(t, "file-1")
	accepted := h.commit(first, call.Receipt.Head)
	if accepted.Err != nil {
		t.Fatal(accepted.Err)
	}
	second := h.commit(recoveryRequestStage(t, "file-2"), accepted.Receipt.Head)
	if second.Err != nil {
		t.Fatal("second composite subrequest rejected", second.Err)
	}
	terminal := h.commit(makeStage(t, "real-cancel", "tool_result", map[string]any{"toolCallId": "call", "details": map[string]any{"operationRef": "file-1", "decision": "cancel", "status": "canceled"}}, nil), second.Receipt.Head)
	if terminal.Err != nil {
		t.Fatal("real Node cancellation was rejected", terminal.Err)
	}
	if retry := h.commit(first, 0); retry.Err != nil || !reflect.DeepEqual(retry.Receipt, accepted.Receipt) {
		t.Fatal("accepted request retry rejected after its result", retry.Err)
	}
	if late := h.commit(recoveryRequestStage(t, "after-result"), terminal.Receipt.Head); late.Err == nil {
		t.Fatal("request after terminal result was accepted")
	}
}
func TestNewToolCallDeclarationBoundsReusedCallID(t *testing.T) {
	for _, declaration := range []string{"tool_call", "assistant_message"} {
		t.Run(declaration, func(t *testing.T) {
			h := newHarness(t)
			stages := []Stage{makeStage(t, "old-call", "tool_call", map[string]any{"toolCallId": "call"}, nil), recoveryRequestStage(t, "old-request"), makeStage(t, "old-result", "tool_result", map[string]any{"toolCallId": "call"}, nil)}
			var payload any = map[string]any{"toolCallId": "call"}
			if declaration == "assistant_message" {
				payload = map[string]any{"role": "assistant", "content": []any{map[string]any{"type": "toolCall", "id": "call", "name": "node_write", "arguments": map[string]any{}}}}
			}
			stages = append(stages, makeStage(t, "new-call", declaration, payload, nil), recoveryRequestStage(t, "new-request"))
			var head uint64
			for _, stage := range stages {
				r := h.commit(stage, head)
				if r.Err != nil {
					t.Fatal("new call instance was confused with the old result", r.Err)
				}
				head = r.Receipt.Head
			}
		})
	}
}

func TestLateValidatedDeclarationDoesNotReopenAssistantCall(t *testing.T) {
	for _, order := range []string{"cancel-first", "request-first"} {
		t.Run(order, func(t *testing.T) {
			h := newHarness(t)
			payload := map[string]any{"role": "assistant", "content": []any{map[string]any{"type": "toolCall", "id": "call"}}}
			first, second := beforeDispatchCancelStage(t), recoveryRequestStage(t, "request")
			if order == "request-first" {
				first, second = second, first
			}
			var head uint64
			for _, stage := range []Stage{makeStage(t, "assistant", "assistant_message", payload, nil), first, makeStage(t, "late-validation", "tool_call", map[string]any{"toolCallId": "call"}, nil)} {
				r := h.commit(stage, head)
				if r.Err != nil {
					t.Fatal(r.Err)
				}
				head = r.Receipt.Head
			}
			if r := h.commit(second, head); r.Err == nil {
				t.Fatal("late validation reopened the original assistant call")
			}
			next := h.commit(makeStage(t, "next-assistant", "assistant_message", payload, nil), head)
			if next.Err != nil {
				t.Fatal(next.Err)
			}
			if r := h.commit(recoveryRequestStage(t, "next-call-request"), next.Receipt.Head); r.Err != nil {
				t.Fatal("a new assistant declaration did not start a new instance", r.Err)
			}
			if order == "cancel-first" {
				receipt := h.f.data.Stages["skipped"].Receipt
				if r := h.commit(beforeDispatchCancelStage(t), 0); r.Err != nil || !reflect.DeepEqual(*r.Receipt, receipt) {
					t.Fatal("old cancellation receipt rejected after a new call instance", r.Err)
				}
			}
		})
	}
}

func TestStagePreconditionNormalizesLoneSurrogatesToReplacementChar(t *testing.T) {
	h := newHarness(t)
	var head uint64
	for _, item := range []struct{ id, kind, payload string }{
		{"surrogate-call", "tool_call", `{"toolCallId":"\ud800"}`},
		{"surrogate-result", "tool_result", `{"toolCallId":"\ud800"}`},
		{"valid-pair", "node_request", `{"toolCallId":"\ud83d\ude00"}`},
	} {
		r := h.commit(makeStage(t, item.id, item.kind, json.RawMessage(item.payload), nil), head)
		if r.Err != nil {
			t.Fatal("distinct UTF-8 identities were confused", r.Err)
		}
		head = r.Receipt.Head
	}
	for _, item := range []struct{ id, payload string }{
		{"completed-surrogate", `{"toolCallId":"\ud800"}`},
		{"other-surrogate", `{"toolCallId":"\ud801"}`},
		{"replacement-character", `{"toolCallId":"\ufffd"}`},
	} {
		if r := h.commit(makeStage(t, item.id, "node_request", json.RawMessage(item.payload), nil), head); r.Err == nil {
			t.Fatalf("normalized U+FFFD call ID %s was allowed to dispatch after completion", item.id)
		}
	}
}

func TestExplicitInvocationCannotBorrowLaterDeclaration(t *testing.T) {
	h := newHarness(t)
	oldID := `["call","old-assistant","call"]`
	newID := `["call","new-assistant","call"]`
	declaration := map[string]any{"role": "assistant", "content": []any{map[string]any{"type": "toolCall", "id": "call"}}}
	var head uint64
	for _, stage := range []Stage{
		makeStage(t, "old-assistant", "assistant_message", declaration, nil),
		makeStage(t, "old-request", "node_request", map[string]any{"toolCallId": "call", "callInstanceId": oldID}, nil),
		makeStage(t, "new-assistant", "assistant_message", declaration, nil),
		makeStage(t, "old-result", "tool_result", map[string]any{"toolCallId": "call", "callInstanceId": oldID}, nil),
		makeStage(t, "new-request", "node_request", map[string]any{"toolCallId": "call", "callInstanceId": newID}, nil),
	} {
		r := h.commit(stage, head)
		if r.Err != nil {
			t.Fatal(r.Err)
		}
		head = r.Receipt.Head
	}
	if r := h.commit(makeStage(t, "old-late-request", "node_request", map[string]any{"toolCallId": "call", "callInstanceId": oldID}, nil), head); r.Err == nil {
		t.Fatal("old completed invocation borrowed the new declaration")
	}
	if r := h.commit(makeStage(t, "new-false-skip", "tool_result", map[string]any{"toolCallId": "call", "callInstanceId": newID, "details": map[string]any{"decision": "cancel", "dispatchState": "not_dispatched", "operationRef": "new-assistant"}}, nil), head); r.Err == nil {
		t.Fatal("confirmed request was skipped as not dispatched")
	}
}

func TestBeforeDispatchCancelRejectedAfterCompletedResult(t *testing.T) {
	t.Run("implicit_call_instance", func(t *testing.T) {
		h := newHarness(t)
		call := h.commit(makeStage(t, "call-1", "tool_call", map[string]any{"toolCallId": "call"}, nil), 0)
		if call.Err != nil {
			t.Fatal(call.Err)
		}
		done := h.commit(makeStage(t, "res-1", "tool_result", map[string]any{"toolCallId": "call"}, nil), call.Receipt.Head)
		if done.Err != nil {
			t.Fatal(done.Err)
		}
		if r := h.commit(beforeDispatchCancelStage(t), done.Receipt.Head); r.Err == nil {
			t.Fatal("beforeDispatchCancel was accepted after tool_result without callInstanceId")
		}
	})
	t.Run("explicit_call_instance", func(t *testing.T) {
		h := newHarness(t)
		instID := `["call","asst-1","call"]`
		decl := map[string]any{"role": "assistant", "content": []any{map[string]any{"type": "toolCall", "id": "call"}}}
		asst := h.commit(makeStage(t, "asst-1", "assistant_message", decl, nil), 0)
		if asst.Err != nil {
			t.Fatal(asst.Err)
		}
		done := h.commit(makeStage(t, "res-1", "tool_result", map[string]any{"toolCallId": "call", "callInstanceId": instID}, nil), asst.Receipt.Head)
		if done.Err != nil {
			t.Fatal(done.Err)
		}
		cancelStage := makeStage(t, "cancel-after-done", "tool_result", map[string]any{
			"toolCallId":     "call",
			"callInstanceId": instID,
			"details":        map[string]any{"operationRef": "asst-1", "decision": "cancel", "dispatchState": "not_dispatched"},
		}, nil)
		if r := h.commit(cancelStage, done.Receipt.Head); r.Err == nil {
			t.Fatal("beforeDispatchCancel was accepted after tool_result with explicit callInstanceId")
		}
		skipStage := makeStage(t, "skip-after-done", "tool_result", map[string]any{
			"toolCallId":     "call",
			"callInstanceId": instID,
			"details":        map[string]any{"operationRef": "asst-1", "decision": "skip", "dispatchState": "not_dispatched"},
		}, nil)
		if r := h.commit(skipStage, done.Receipt.Head); r.Err == nil {
			t.Fatal("beforeDispatchSkip was accepted after tool_result with explicit callInstanceId")
		}
	})
}

func TestBeforeDispatchCancelRejectedWithoutOperationRef(t *testing.T) {
	for _, decision := range []string{"cancel", "skip"} {
		for _, prior := range []string{"requested", "completed"} {
			for _, explicit := range []bool{false, true} {
				name := decision + "_after_" + prior
				if explicit {
					name += "_explicit"
				} else {
					name += "_implicit"
				}
				t.Run(name, func(t *testing.T) {
					h := newHarness(t)
					instID := `["call","asst-1","call"]`
					var head uint64
					if explicit {
						decl := map[string]any{"role": "assistant", "content": []any{map[string]any{"type": "toolCall", "id": "call"}}}
						asst := h.commit(makeStage(t, "asst-1", "assistant_message", decl, nil), 0)
						if asst.Err != nil {
							t.Fatal(asst.Err)
						}
						head = asst.Receipt.Head
					} else {
						call := h.commit(makeStage(t, "call-1", "tool_call", map[string]any{"toolCallId": "call"}, nil), 0)
						if call.Err != nil {
							t.Fatal(call.Err)
						}
						head = call.Receipt.Head
					}
					priorPayload := map[string]any{"toolCallId": "call"}
					if explicit {
						priorPayload["callInstanceId"] = instID
					}
					priorKind := "node_request"
					if prior == "completed" {
						priorKind = "tool_result"
					}
					prev := h.commit(makeStage(t, "prior-stage", priorKind, priorPayload, nil), head)
					if prev.Err != nil {
						t.Fatal(prev.Err)
					}
					// Omit operationRef completely — precondition must still reject.
					cancelPayload := map[string]any{
						"toolCallId": "call",
						"details":    map[string]any{"decision": decision, "dispatchState": "not_dispatched"},
					}
					if explicit {
						cancelPayload["callInstanceId"] = instID
					}
					if r := h.commit(makeStage(t, "no-opref-cancel", "tool_result", cancelPayload, nil), prev.Receipt.Head); r.Err == nil {
						t.Fatalf("before-dispatch %s without operationRef was accepted after %s", decision, prior)
					}
				})
			}
		}
	}
}

func TestLateExplicitResultDoesNotPoisonNewerImplicitInstance(t *testing.T) {
	h := newHarness(t)
	oldID := `["call","asst-1","call"]`
	decl := map[string]any{"role": "assistant", "content": []any{map[string]any{"type": "toolCall", "id": "call"}}}
	var head uint64
	for _, stage := range []Stage{
		makeStage(t, "asst-1", "assistant_message", decl, nil),
		makeStage(t, "asst-2", "assistant_message", decl, nil),
		// Late explicit result completes asst-1 only, NOT asst-2 (latest).
		makeStage(t, "old-explicit-result", "tool_result", map[string]any{"toolCallId": "call", "callInstanceId": oldID}, nil),
	} {
		r := h.commit(stage, head)
		if r.Err != nil {
			t.Fatalf("commit %s failed: %v", stage.StageID, r.Err)
		}
		head = r.Receipt.Head
	}
	// An implicit node_request (no callInstanceId) targets asst-2 (latest) and must succeed.
	if r := h.commit(recoveryRequestStage(t, "new-implicit-req"), head); r.Err != nil {
		t.Fatalf("late explicit result for old instance poisoned newer implicit instance: %v", r.Err)
	}
}

func TestSecondUndeclaredToolCallBoundsFirstUndeclaredCall(t *testing.T) {
	h := newHarness(t)
	var head uint64
	for _, stage := range []Stage{
		makeStage(t, "tc-1", "tool_call", map[string]any{"toolCallId": "call"}, nil),
		makeStage(t, "tc-2", "tool_call", map[string]any{"toolCallId": "call"}, nil),
		// Implicit node_request belongs to tc-2 (latest), NOT tc-1.
		recoveryRequestStage(t, "req-2"),
	} {
		r := h.commit(stage, head)
		if r.Err != nil {
			t.Fatalf("commit %s failed: %v", stage.StageID, r.Err)
		}
		head = r.Receipt.Head
	}
	// Cancelling tc-1 before dispatch via explicit callInstanceId "tc-1" must succeed
	// because req-2 belonged to tc-2, not tc-1.
	cancelTC1 := makeStage(t, "cancel-tc-1", "tool_result", map[string]any{
		"toolCallId":     "call",
		"callInstanceId": "tc-1",
		"details":        map[string]any{"decision": "cancel", "dispatchState": "not_dispatched"},
	}, nil)
	if r := h.commit(cancelTC1, head); r.Err != nil {
		t.Fatalf("req-2 leaked into tc-1 explicit instance: %v", r.Err)
	}
	// Meanwhile cancelling tc-2 before dispatch must be rejected because req-2 belongs to tc-2.
	cancelTC2 := makeStage(t, "cancel-tc-2", "tool_result", map[string]any{
		"toolCallId":     "call",
		"callInstanceId": "tc-2",
		"details":        map[string]any{"decision": "cancel", "dispatchState": "not_dispatched"},
	}, nil)
	if r := h.commit(cancelTC2, h.f.data.Branches[branchKey("s", "main")].Head); r.Err == nil {
		t.Fatal("before-dispatch cancel of tc-2 was accepted despite confirmed req-2")
	}
}

func TestCrossToolCallIDExplicitInstanceIgnoredInPreconditions(t *testing.T) {
	h := newHarness(t)
	instA := `["call","asst-A","call-A"]`
	declA := map[string]any{"role": "assistant", "content": []any{map[string]any{"type": "toolCall", "id": "call-A"}}}
	var head uint64
	for _, stage := range []Stage{
		makeStage(t, "asst-A", "assistant_message", declA, nil),
		// Mismatched tool_result for call-B referencing call-A's instance must be ignored
		// (matching TS tool-invocations.ts + stage-preconditions.ts) and neither complete
		// call-A nor create a phantom completed instance for call-B.
		makeStage(t, "res-wrong", "tool_result", map[string]any{"toolCallId": "call-B", "callInstanceId": instA}, nil),
	} {
		r := h.commit(stage, head)
		if r.Err != nil {
			t.Fatalf("commit %s failed: %v", stage.StageID, r.Err)
		}
		head = r.Receipt.Head
	}
	// call-A is NOT completed by call-B's mismatched result.
	reqA := makeStage(t, "req-A", "node_request", map[string]any{"toolCallId": "call-A", "callInstanceId": instA}, nil)
	rA := h.commit(reqA, head)
	if rA.Err != nil {
		t.Fatalf("call-A was erroneously marked completed by call-B result: %v", rA.Err)
	}
	head = rA.Receipt.Head
	// call-B referencing instA also does not see a phantom completed entry (matches TS stage-preconditions.ts).
	reqB := makeStage(t, "req-B", "node_request", map[string]any{"toolCallId": "call-B", "callInstanceId": instA}, nil)
	if rB := h.commit(reqB, head); rB.Err != nil {
		t.Fatalf("mismatched res-wrong created phantom precondition state for call-B: %v", rB.Err)
	}
}

// Reference full-scan implementation retained in tests only for differential testing against preconditionIndex.
func (f *FSM) validateStagePreconditionsScanLocked(stage Stage, b *branch) error {
	if stage.Kind != "tool_call" && stage.Kind != "node_request" && stage.Kind != "tool_result" && stage.Kind != "context_change" {
		return nil
	}
	var payload map[string]json.RawMessage
	_ = json.Unmarshal(stage.Payload, &payload)
	isNotDispatchedRelease := false
	var opRef string
	var callID, explicitInstance string
	var beforeDispatchCancel bool
	if stage.Kind == "context_change" {
		if jsonString(payload["action"]) != "node_request_not_dispatched" {
			return nil
		}
		isNotDispatchedRelease = true
		opRef = jsonString(payload["operationRef"])
		if opRef == "" {
			return conflict("node_request_not_dispatched requires non-empty operationRef")
		}
	} else {
		callID = stageToolCallKey(payload["toolCallId"])
		if callID == "" {
			return nil
		}
		explicitInstance = stageToolCallKey(payload["callInstanceId"])
		if stage.Kind == "tool_call" && explicitInstance == "" {
			return nil
		}
		var details map[string]json.RawMessage
		_ = json.Unmarshal(payload["details"], &details)
		decision := jsonString(details["decision"])
		beforeDispatchCancel = stage.Kind == "tool_result" && (decision == "cancel" || decision == "skip") && jsonString(details["dispatchState"]) == "not_dispatched"
	}

	instances := map[string]*preconditionCallState{}
	latest := map[string]*preconditionCallState{}
	byRequestID := map[string]*preconditionCallState{}
	var stageIDs []string
	if b != nil {
		stageIDs = b.StageIDs
	}
	for _, previousID := range stageIDs {
		previous := f.data.Stages[previousID].Stage
		if previous.Kind != "assistant_message" && previous.Kind != "tool_call" && previous.Kind != "node_request" && previous.Kind != "tool_result" && previous.Kind != "context_change" {
			continue
		}
		var p map[string]json.RawMessage
		_ = json.Unmarshal(previous.Payload, &p)
		if previous.Kind == "context_change" {
			if jsonString(p["action"]) == "node_request_not_dispatched" {
				if prevOpRef := jsonString(p["operationRef"]); prevOpRef != "" {
					if st := byRequestID[prevOpRef]; st != nil {
						delete(st.activeRequests, prevOpRef)
						delete(byRequestID, prevOpRef)
					}
				}
			}
			continue
		}
		if previous.Kind == "assistant_message" {
			var parts []map[string]json.RawMessage
			_ = json.Unmarshal(p["content"], &parts)
			for _, part := range parts {
				if jsonString(part["type"]) == "toolCall" {
					if partKey := stageToolCallKey(part["id"]); partKey != "" {
						st := &preconditionCallState{toolCallKey: partKey, declared: true}
						instances[callOwner(previous.StageID, part["id"], true)] = st
						latest[partKey] = st
					}
				}
			}
			continue
		}
		prevKey := stageToolCallKey(p["toolCallId"])
		if prevKey == "" {
			continue
		}
		prevExplicit := stageToolCallKey(p["callInstanceId"])
		var st *preconditionCallState
		if prevExplicit != "" {
			st = instances[prevExplicit]
			if st == nil {
				st = &preconditionCallState{toolCallKey: prevKey, declared: false}
				instances[prevExplicit] = st
			} else if st.toolCallKey != prevKey {
				continue
			}
		} else {
			st = latest[prevKey]
			if st == nil || (previous.Kind == "tool_call" && !st.declared) {
				st = &preconditionCallState{toolCallKey: prevKey, declared: false}
				instances[callOwner(previous.StageID, nil, false)] = st
				latest[prevKey] = st
			}
		}
		if previous.Kind == "node_request" && previous.StageID != "" {
			if st.activeRequests == nil {
				st.activeRequests = map[string]bool{}
			}
			st.activeRequests[previous.StageID] = true
			byRequestID[previous.StageID] = st
		}
		if previous.Kind == "tool_result" {
			st.completed = true
		}
	}

	if isNotDispatchedRelease {
		st := byRequestID[opRef]
		if st == nil || st.completed || !st.activeRequests[opRef] {
			return conflict("node_request_not_dispatched operationRef is not an active unreleased node_request on an incomplete tool call")
		}
		return nil
	}

	var target *preconditionCallState
	if explicitInstance != "" {
		target = instances[explicitInstance]
		if target != nil && target.toolCallKey != callID {
			target = nil
		}
	} else {
		target = latest[callID]
	}
	if target == nil {
		return nil
	}
	if stage.Kind == "tool_call" && target.completed {
		return conflict("tool call already completed; cannot reopen invocation")
	}
	if stage.Kind == "node_request" && target.completed {
		return conflict("tool call already completed before Node request confirmation")
	}
	if beforeDispatchCancel && len(target.activeRequests) > 0 {
		return conflict("tool call already has a confirmed Node request; cannot cancel before dispatch")
	}
	if beforeDispatchCancel && target.completed {
		return conflict("tool call already completed; cannot cancel before dispatch")
	}
	if stage.Kind == "tool_result" && target.completed {
		return conflict("tool call already completed; cannot commit duplicate tool result")
	}
	return nil
}

func TestDuplicateToolResultRejectedForCompletedInstance(t *testing.T) {
	t.Run("explicit_call_instance", func(t *testing.T) {
		h := newHarness(t)
		instID := `["call","asst-1","call"]`
		decl := map[string]any{"role": "assistant", "content": []any{map[string]any{"type": "toolCall", "id": "call"}}}
		asst := h.commit(makeStage(t, "asst-1", "assistant_message", decl, nil), 0)
		if asst.Err != nil {
			t.Fatal(asst.Err)
		}
		first := makeStage(t, "res-1", "tool_result", map[string]any{"toolCallId": "call", "callInstanceId": instID}, nil)
		done := h.commit(first, asst.Receipt.Head)
		if done.Err != nil {
			t.Fatal(done.Err)
		}
		// Different stageId on the same completed callInstanceId must return STAGE_COMMIT_CONFLICT (HTTP 409).
		dup := h.commit(makeStage(t, "res-2", "tool_result", map[string]any{"toolCallId": "call", "callInstanceId": instID}, nil), done.Receipt.Head)
		var perr *ProtocolError
		if !errors.As(dup.Err, &perr) || perr.Code != "STAGE_COMMIT_CONFLICT" || perr.Message != "tool call already completed; cannot commit duplicate tool result" {
			t.Fatalf("expected STAGE_COMMIT_CONFLICT for duplicate explicit tool_result, got: %#v", dup.Err)
		}
		if _, exists := h.f.data.Stages["res-2"]; exists {
			t.Fatal("rejected duplicate tool_result stage was stored")
		}
		// Same-stageId idempotent retry must still succeed with the original receipt.
		retry := h.commit(first, 0)
		if retry.Err != nil || !reflect.DeepEqual(retry.Receipt, done.Receipt) {
			t.Fatalf("same-stageId idempotent retry failed: err=%v receipt=%#v", retry.Err, retry.Receipt)
		}
		// Re-declaring a new assistant_message instance with the same toolCallId must accept its own tool_result.
		asst2 := h.commit(makeStage(t, "asst-2", "assistant_message", decl, nil), done.Receipt.Head)
		if asst2.Err != nil {
			t.Fatal(asst2.Err)
		}
		instID2 := `["call","asst-2","call"]`
		done2 := h.commit(makeStage(t, "res-new-inst", "tool_result", map[string]any{"toolCallId": "call", "callInstanceId": instID2}, nil), asst2.Receipt.Head)
		if done2.Err != nil {
			t.Fatalf("new declared instance rejected its own tool_result: %v", done2.Err)
		}
	})

	t.Run("implicit_tool_call_id", func(t *testing.T) {
		h := newHarness(t)
		call := h.commit(makeStage(t, "call-1", "tool_call", map[string]any{"toolCallId": "call"}, nil), 0)
		if call.Err != nil {
			t.Fatal(call.Err)
		}
		first := makeStage(t, "res-1", "tool_result", map[string]any{"toolCallId": "call"}, nil)
		done := h.commit(first, call.Receipt.Head)
		if done.Err != nil {
			t.Fatal(done.Err)
		}
		// Different stageId on the same implicit toolCallId must return STAGE_COMMIT_CONFLICT (HTTP 409).
		dup := h.commit(makeStage(t, "res-2", "tool_result", map[string]any{"toolCallId": "call"}, nil), done.Receipt.Head)
		var perr *ProtocolError
		if !errors.As(dup.Err, &perr) || perr.Code != "STAGE_COMMIT_CONFLICT" || perr.Message != "tool call already completed; cannot commit duplicate tool result" {
			t.Fatalf("expected STAGE_COMMIT_CONFLICT for duplicate implicit tool_result, got: %#v", dup.Err)
		}
		if _, exists := h.f.data.Stages["res-2"]; exists {
			t.Fatal("rejected duplicate implicit tool_result stage was stored")
		}
		// Same-stageId idempotent retry must still succeed.
		retry := h.commit(first, 0)
		if retry.Err != nil || !reflect.DeepEqual(retry.Receipt, done.Receipt) {
			t.Fatalf("same-stageId idempotent retry failed: err=%v receipt=%#v", retry.Err, retry.Receipt)
		}
		// Re-declaring a new tool_call instance with the same toolCallId must accept its own tool_result.
		call2 := h.commit(makeStage(t, "call-2", "tool_call", map[string]any{"toolCallId": "call"}, nil), done.Receipt.Head)
		if call2.Err != nil {
			t.Fatal(call2.Err)
		}
		done2 := h.commit(makeStage(t, "res-3", "tool_result", map[string]any{"toolCallId": "call"}, nil), call2.Receipt.Head)
		if done2.Err != nil {
			t.Fatalf("re-declared tool_call instance rejected its own tool_result: %v", done2.Err)
		}
	})
}

func assertStageConflictErr(t *testing.T, err error, context string) {
	t.Helper()
	var perr *ProtocolError
	if !errors.As(err, &perr) || perr.Code != "STAGE_COMMIT_CONFLICT" {
		t.Fatalf("%s: expected STAGE_COMMIT_CONFLICT, got %#v", context, err)
	}
}

func notDispatchedReleaseStage(t *testing.T, stageID, operationRef, reason string) Stage {
	t.Helper()
	payload := map[string]any{
		"action":        "node_request_not_dispatched",
		"operationRef":  operationRef,
		"dispatchState": "aborted_before_dispatch",
	}
	if reason != "" {
		payload["reason"] = reason
	}
	return makeStage(t, stageID, "context_change", payload, nil)
}

func snapshotRestoreFSM(t *testing.T, f *FSM) *FSM {
	t.Helper()
	snap, err := f.Snapshot()
	if err != nil {
		t.Fatalf("snapshot failed: %v", err)
	}
	sink := &memorySink{}
	if err := snap.Persist(sink); err != nil {
		t.Fatalf("persist failed: %v", err)
	}
	snap.Release()
	restored := NewFSM(f.data.ClusterID)
	if err := restored.Restore(io.NopCloser(bytes.NewReader(sink.Bytes()))); err != nil {
		t.Fatalf("restore failed: %v", err)
	}
	return restored
}

func TestStagePreconditionsNotDispatchedAllowsCancelAndSurvivesRestore(t *testing.T) {
	for _, explicit := range []bool{false, true} {
		name := "implicit"
		if explicit {
			name = "explicit"
		}
		t.Run(name, func(t *testing.T) {
			h := newHarness(t)
			instID := `["call","asst-1","call"]`
			var head uint64
			if explicit {
				decl := map[string]any{"role": "assistant", "content": []any{map[string]any{"type": "toolCall", "id": "call"}}}
				r := h.commit(makeStage(t, "asst-1", "assistant_message", decl, nil), 0)
				if r.Err != nil {
					t.Fatal(r.Err)
				}
				head = r.Receipt.Head
			} else {
				r := h.commit(makeStage(t, "original-call", "tool_call", map[string]any{"toolCallId": "call"}, nil), 0)
				if r.Err != nil {
					t.Fatal(r.Err)
				}
				head = r.Receipt.Head
			}

			reqPayload := map[string]any{"toolCallId": "call", "pathname": "/write", "serializedBody": `{"commandId":"cmd-1"}`}
			if explicit {
				reqPayload["callInstanceId"] = instID
			}
			reqStage := makeStage(t, "req-1", "node_request", reqPayload, nil)
			reqRes := h.commit(reqStage, head)
			if reqRes.Err != nil {
				t.Fatal(reqRes.Err)
			}
			head = reqRes.Receipt.Head

			cancelPayload := map[string]any{
				"toolCallId": "call",
				"details":    map[string]any{"operationRef": "req-1", "decision": "cancel", "dispatchState": "not_dispatched"},
			}
			if explicit {
				cancelPayload["callInstanceId"] = instID
			}
			// Before release, not_dispatched cancel must still be rejected.
			if r := h.commit(makeStage(t, "cancel-before-release", "tool_result", cancelPayload, nil), head); r.Err == nil {
				t.Fatal("expected not_dispatched cancel before release to be rejected")
			} else {
				assertStageConflictErr(t, r.Err, "cancel before release")
			}

			historyLenBefore := len(h.f.data.Branches[branchKey("s", "main")].History)
			releaseStage := notDispatchedReleaseStage(t, "req-1:not_dispatched", "req-1", "connect_timeout")
			relRes := h.commit(releaseStage, head)
			if relRes.Err != nil {
				t.Fatalf("node_request_not_dispatched commit failed: %v", relRes.Err)
			}
			head = relRes.Receipt.Head
			if got := len(h.f.data.Branches[branchKey("s", "main")].History); got != historyLenBefore {
				t.Fatalf("node_request_not_dispatched mutated branch history: got %d want %d", got, historyLenBefore)
			}

			// Snapshot and restore must preserve the released request state.
			h.f = snapshotRestoreFSM(t, h.f)

			// Idempotent retry of the release stage must succeed with original receipt.
			if retry := h.commit(releaseStage, 0); retry.Err != nil || !reflect.DeepEqual(retry.Receipt, relRes.Receipt) {
				t.Fatalf("idempotent release retry failed after restore: err=%v receipt=%#v", retry.Err, retry.Receipt)
			}

			// Now tool_result with not_dispatched cancel must succeed.
			cancelRes := h.commit(makeStage(t, "cancel-after-release", "tool_result", cancelPayload, nil), head)
			if cancelRes.Err != nil {
				t.Fatalf("not_dispatched cancel failed after release: %v", cancelRes.Err)
			}
			head = cancelRes.Receipt.Head

			// Post-completion node_request must still be rejected.
			if r := h.commit(makeStage(t, "req-late", "node_request", reqPayload, nil), head); r.Err == nil {
				t.Fatal("late node_request accepted after not_dispatched tool_result")
			} else {
				assertStageConflictErr(t, r.Err, "late node_request")
			}
		})
	}
}

func TestStagePreconditionsNotDispatchedRejectsInvalidCases(t *testing.T) {
	t.Run("unknown_empty_nonstring_and_nonrequest", func(t *testing.T) {
		h := newHarness(t)
		call := h.commit(makeStage(t, "call-1", "tool_call", map[string]any{"toolCallId": "call"}, nil), 0)
		if call.Err != nil {
			t.Fatal(call.Err)
		}
		head := call.Receipt.Head

		badPayloads := []struct {
			name    string
			stageID string
			payload map[string]any
		}{
			{"unknown", "rel-unknown", map[string]any{"action": "node_request_not_dispatched", "operationRef": "does-not-exist", "dispatchState": "aborted_before_dispatch"}},
			{"empty", "rel-empty", map[string]any{"action": "node_request_not_dispatched", "operationRef": "", "dispatchState": "aborted_before_dispatch"}},
			{"missing", "rel-missing", map[string]any{"action": "node_request_not_dispatched", "dispatchState": "aborted_before_dispatch"}},
			{"numeric", "rel-num", map[string]any{"action": "node_request_not_dispatched", "operationRef": 42, "dispatchState": "aborted_before_dispatch"}},
			{"tool_call_ref", "rel-tc", map[string]any{"action": "node_request_not_dispatched", "operationRef": "call-1", "dispatchState": "aborted_before_dispatch"}},
		}
		for _, tc := range badPayloads {
			st := makeStage(t, tc.stageID, "context_change", tc.payload, nil)
			r := h.commit(st, head)
			assertStageConflictErr(t, r.Err, tc.name)
			if _, exists := h.f.data.Stages[tc.stageID]; exists {
				t.Fatalf("%s: rejected stage was persisted", tc.name)
			}
			h.f.mu.RLock()
			scanErr := h.f.validateStagePreconditionsScanLocked(st, h.f.data.Branches[branchKey("s", "main")])
			h.f.mu.RUnlock()
			assertStageConflictErr(t, scanErr, tc.name+" scan")
		}
	})

	t.Run("duplicate_with_new_stage_id", func(t *testing.T) {
		h := newHarness(t)
		c := h.commit(makeStage(t, "call-1", "tool_call", map[string]any{"toolCallId": "call"}, nil), 0)
		if c.Err != nil {
			t.Fatal(c.Err)
		}
		req := h.commit(recoveryRequestStage(t, "req-1"), c.Receipt.Head)
		if req.Err != nil {
			t.Fatal(req.Err)
		}
		rel := h.commit(notDispatchedReleaseStage(t, "req-1:not_dispatched", "req-1", "aborted"), req.Receipt.Head)
		if rel.Err != nil {
			t.Fatal(rel.Err)
		}
		dup := h.commit(notDispatchedReleaseStage(t, "req-1:not_dispatched:2", "req-1", "aborted"), rel.Receipt.Head)
		assertStageConflictErr(t, dup.Err, "duplicate release with new stageId")
		if _, exists := h.f.data.Stages["req-1:not_dispatched:2"]; exists {
			t.Fatal("duplicate release stage was stored")
		}
	})

	t.Run("cross_session_and_cross_branch", func(t *testing.T) {
		h := newHarness(t)
		c := h.commit(makeStage(t, "call-1", "tool_call", map[string]any{"toolCallId": "call"}, nil), 0)
		if c.Err != nil {
			t.Fatal(c.Err)
		}
		req := h.commit(recoveryRequestStage(t, "req-1"), c.Receipt.Head)
		if req.Err != nil {
			t.Fatal(req.Err)
		}

		otherSess := notDispatchedReleaseStage(t, "rel-other-sess", "req-1", "aborted")
		otherSess.SessionID = "other"
		otherSess.ContentHash, _ = StageHash(otherSess)
		assertStageConflictErr(t, h.commit(otherSess, 0).Err, "cross-session release")

		otherBranch := notDispatchedReleaseStage(t, "rel-other-branch", "req-1", "aborted")
		otherBranch.BranchID = "alt"
		otherBranch.ContentHash, _ = StageHash(otherBranch)
		assertStageConflictErr(t, h.commit(otherBranch, 0).Err, "cross-branch release")
	})

	t.Run("post_tool_result", func(t *testing.T) {
		h := newHarness(t)
		c := h.commit(makeStage(t, "call-1", "tool_call", map[string]any{"toolCallId": "call"}, nil), 0)
		if c.Err != nil {
			t.Fatal(c.Err)
		}
		req := h.commit(recoveryRequestStage(t, "req-1"), c.Receipt.Head)
		if req.Err != nil {
			t.Fatal(req.Err)
		}
		res := h.commit(makeStage(t, "res-1", "tool_result", map[string]any{"toolCallId": "call", "isError": false}, nil), req.Receipt.Head)
		if res.Err != nil {
			t.Fatal(res.Err)
		}
		post := notDispatchedReleaseStage(t, "req-1:not_dispatched", "req-1", "late")
		assertStageConflictErr(t, h.commit(post, res.Receipt.Head).Err, "post-tool_result release before restore")

		h.f = snapshotRestoreFSM(t, h.f)
		assertStageConflictErr(t, h.commit(post, res.Receipt.Head).Err, "post-tool_result release after restore")
	})
}

func TestStagePreconditionsCompositePartialRelease(t *testing.T) {
	h := newHarness(t)
	call := h.commit(makeStage(t, "call-1", "tool_call", map[string]any{"toolCallId": "call"}, nil), 0)
	if call.Err != nil {
		t.Fatal(call.Err)
	}
	r1 := h.commit(recoveryRequestStage(t, "req-1"), call.Receipt.Head)
	if r1.Err != nil {
		t.Fatal(r1.Err)
	}
	r2 := h.commit(recoveryRequestStage(t, "req-2"), r1.Receipt.Head)
	if r2.Err != nil {
		t.Fatal(r2.Err)
	}

	// Release only req-1; req-2 must keep activeRequests at length 1.
	rel1 := h.commit(notDispatchedReleaseStage(t, "req-1:not_dispatched", "req-1", "aborted"), r2.Receipt.Head)
	if rel1.Err != nil {
		t.Fatalf("release req-1 failed: %v", rel1.Err)
	}
	head := rel1.Receipt.Head

	checkActiveCount := func(want int) {
		t.Helper()
		h.f.mu.RLock()
		defer h.f.mu.RUnlock()
		st := h.f.precondIndex.lookup(branchKey("s", "main"), `"call"`, "")
		if st == nil || len(st.activeRequests) != want {
			var got int
			if st != nil {
				got = len(st.activeRequests)
			}
			t.Fatalf("activeRequests len = %d, want %d", got, want)
		}
		if want == 1 && (!st.activeRequests["req-2"] || st.activeRequests["req-1"]) {
			t.Fatalf("unexpected activeRequests map: %+v", st.activeRequests)
		}
	}
	checkActiveCount(1)

	for _, decision := range []string{"cancel", "skip"} {
		st := makeStage(t, "bad-"+decision, "tool_result", map[string]any{
			"toolCallId": "call",
			"details":    map[string]any{"decision": decision, "dispatchState": "not_dispatched"},
		}, nil)
		assertStageConflictErr(t, h.commit(st, head).Err, "composite partial "+decision)
	}

	// Survives Snapshot/Restore with len(activeRequests) == 1.
	h.f = snapshotRestoreFSM(t, h.f)
	checkActiveCount(1)
	assertStageConflictErr(t, h.commit(beforeDispatchCancelStage(t), head).Err, "composite partial cancel after restore")

	// Release req-2 as well -> activeRequests becomes 0 -> not_dispatched cancel succeeds.
	rel2 := h.commit(notDispatchedReleaseStage(t, "req-2:not_dispatched", "req-2", "aborted"), head)
	if rel2.Err != nil {
		t.Fatalf("release req-2 failed: %v", rel2.Err)
	}
	checkActiveCount(0)
	if done := h.commit(beforeDispatchCancelStage(t), rel2.Receipt.Head); done.Err != nil {
		t.Fatalf("not_dispatched cancel failed after releasing both composite requests: %v", done.Err)
	}
}

func TestStagePreconditionsNonJournaledRequestReleaseAndRetry(t *testing.T) {
	h := newHarness(t)
	c := h.commit(makeStage(t, "call-1", "tool_call", map[string]any{"toolCallId": "call"}, nil), 0)
	if c.Err != nil {
		t.Fatal(c.Err)
	}
	req1 := h.commit(makeStage(t, "req-nj-1", "node_request", map[string]any{"toolCallId": "call", "pathname": "/health"}, nil), c.Receipt.Head)
	if req1.Err != nil {
		t.Fatal(req1.Err)
	}
	rel := h.commit(notDispatchedReleaseStage(t, "req-nj-1:not_dispatched", "req-nj-1", "tls_fail"), req1.Receipt.Head)
	if rel.Err != nil {
		t.Fatalf("release non-journaled request failed: %v", rel.Err)
	}
	req2 := h.commit(makeStage(t, "req-nj-2", "node_request", map[string]any{"toolCallId": "call", "pathname": "/health"}, nil), rel.Receipt.Head)
	if req2.Err != nil {
		t.Fatalf("retry node_request after release failed: %v", req2.Err)
	}
	if r := h.commit(beforeDispatchCancelStage(t), req2.Receipt.Head); r.Err == nil {
		t.Fatal("expected active retry request to block not_dispatched cancel")
	}
	rel2 := h.commit(notDispatchedReleaseStage(t, "req-nj-2:not_dispatched", "req-nj-2", "tls_fail"), req2.Receipt.Head)
	if rel2.Err != nil {
		t.Fatal(rel2.Err)
	}
	if done := h.commit(beforeDispatchCancelStage(t), rel2.Receipt.Head); done.Err != nil {
		t.Fatalf("not_dispatched cancel after second release failed: %v", done.Err)
	}
}

func TestStagePreconditionsNotDispatchedDifferentialAndRestore(t *testing.T) {
	h := newHarness(t)
	rng := rand.New(rand.NewSource(20261207))
	sessions := []string{"s-a", "s-b"}
	toolIDs := []string{"tc-1", "tc-2", "tc-3"}
	declaredInstances := map[string][]string{}
	requestIDs := map[string][]string{}
	heads := map[string]uint64{}

	makeS := func(id, sess, kind string, payload any) Stage {
		s := makeStage(t, id, kind, payload, nil)
		s.SessionID = sess
		s.ContentHash, _ = StageHash(s)
		return s
	}

	for step := 1; step <= 300; step++ {
		sess := sessions[rng.Intn(len(sessions))]
		bKey := branchKey(sess, "main")
		tid := toolIDs[rng.Intn(len(toolIDs))]
		stageID := fmt.Sprintf("diff-%d", step)

		var stage Stage
		switch rng.Intn(8) {
		case 0:
			parts := []map[string]any{{"type": "toolCall", "id": tid, "name": "node_exec"}}
			stage = makeS(stageID, sess, "assistant_message", map[string]any{"role": "assistant", "content": parts})
		case 1:
			payload := map[string]any{"toolCallId": tid}
			if list := declaredInstances[bKey]; len(list) > 0 && rng.Intn(2) == 0 {
				payload["callInstanceId"] = list[rng.Intn(len(list))]
			}
			stage = makeS(stageID, sess, "tool_call", payload)
		case 2, 3:
			payload := map[string]any{"toolCallId": tid, "pathname": "/exec"}
			if list := declaredInstances[bKey]; len(list) > 0 && rng.Intn(2) == 0 {
				payload["callInstanceId"] = list[rng.Intn(len(list))]
			}
			stage = makeS(stageID, sess, "node_request", payload)
		case 4, 5:
			opRef := fmt.Sprintf("unknown-%d", rng.Intn(3))
			if reqs := requestIDs[bKey]; len(reqs) > 0 && rng.Intn(4) != 0 {
				opRef = reqs[rng.Intn(len(reqs))]
			} else if rng.Intn(3) == 0 {
				opRef = ""
			}
			stage = makeS(stageID, sess, "context_change", map[string]any{
				"action":        "node_request_not_dispatched",
				"operationRef":  opRef,
				"dispatchState": "aborted_before_dispatch",
			})
		case 6:
			payload := map[string]any{"toolCallId": tid, "isError": false}
			if list := declaredInstances[bKey]; len(list) > 0 && rng.Intn(2) == 0 {
				payload["callInstanceId"] = list[rng.Intn(len(list))]
			}
			stage = makeS(stageID, sess, "tool_result", payload)
		case 7:
			decision := "cancel"
			if rng.Intn(2) == 0 {
				decision = "skip"
			}
			payload := map[string]any{
				"toolCallId": tid,
				"details":    map[string]any{"decision": decision, "dispatchState": "not_dispatched"},
			}
			if list := declaredInstances[bKey]; len(list) > 0 && rng.Intn(2) == 0 {
				payload["callInstanceId"] = list[rng.Intn(len(list))]
			}
			stage = makeS(stageID, sess, "tool_result", payload)
		}

		h.f.mu.RLock()
		b := h.f.data.Branches[bKey]
		if b == nil {
			b = newBranch()
		}
		errIdx := h.f.validateStagePreconditionsLocked(stage, b)
		errScan := h.f.validateStagePreconditionsScanLocked(stage, b)
		h.f.mu.RUnlock()
		if (errIdx == nil) != (errScan == nil) || (errIdx != nil && errIdx.Error() != errScan.Error()) {
			t.Fatalf("step %d divergence: idx=%v scan=%v stage=%+v", step, errIdx, errScan, stage)
		}

		r := h.commit(stage, heads[bKey])
		if errIdx != nil {
			if r.Err == nil {
				t.Fatalf("step %d expected rejection %v, got nil", step, errIdx)
			}
			continue
		}
		if r.Err != nil {
			t.Fatalf("step %d unexpected error: %v", step, r.Err)
		}
		heads[bKey] = r.Receipt.Head
		if stage.Kind == "assistant_message" {
			declaredInstances[bKey] = append(declaredInstances[bKey], fmt.Sprintf(`["call",%q,%q]`, stage.StageID, tid))
		} else if stage.Kind == "node_request" {
			requestIDs[bKey] = append(requestIDs[bKey], stage.StageID)
		}

		if step%75 == 0 {
			h.f = snapshotRestoreFSM(t, h.f)
		}
	}
}
