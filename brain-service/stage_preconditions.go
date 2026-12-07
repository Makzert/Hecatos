package brainservice

import "encoding/json"

type preconditionCallState struct {
	toolCallKey    string
	declared       bool
	activeRequests map[string]bool
	completed      bool
}

type branchPreconditionState struct {
	instances   map[string]*preconditionCallState
	latest      map[string]*preconditionCallState
	byRequestID map[string]*preconditionCallState
}

// preconditionIndex is a non-serialized derived index tracking per-branch
// tool call declaration/request/completion state in O(1) lookup time.
// Maintained incrementally in FSM.Apply and rebuilt in O(N) during FSM.Restore.
type preconditionIndex struct {
	branches map[string]*branchPreconditionState
}

func newPreconditionIndex() *preconditionIndex {
	return &preconditionIndex{branches: map[string]*branchPreconditionState{}}
}

func (idx *preconditionIndex) branch(key string) *branchPreconditionState {
	bs := idx.branches[key]
	if bs == nil {
		bs = &branchPreconditionState{
			instances:   map[string]*preconditionCallState{},
			latest:      map[string]*preconditionCallState{},
			byRequestID: map[string]*preconditionCallState{},
		}
		idx.branches[key] = bs
	}
	return bs
}

func (idx *preconditionIndex) deleteBranch(key string) {
	delete(idx.branches, key)
}

func (idx *preconditionIndex) observe(stage Stage) {
	if stage.Kind != "assistant_message" && stage.Kind != "tool_call" && stage.Kind != "node_request" && stage.Kind != "tool_result" && stage.Kind != "context_change" {
		return
	}
	var p map[string]json.RawMessage
	_ = json.Unmarshal(stage.Payload, &p)
	if stage.Kind == "context_change" {
		if jsonString(p["action"]) != "node_request_not_dispatched" {
			return
		}
		opRef := jsonString(p["operationRef"])
		if opRef == "" {
			return
		}
		bs := idx.branches[branchKey(stage.SessionID, stage.BranchID)]
		if bs == nil {
			return
		}
		if st := bs.byRequestID[opRef]; st != nil {
			delete(st.activeRequests, opRef)
			delete(bs.byRequestID, opRef)
		}
		return
	}
	bs := idx.branch(branchKey(stage.SessionID, stage.BranchID))
	if stage.Kind == "assistant_message" {
		var parts []map[string]json.RawMessage
		_ = json.Unmarshal(p["content"], &parts)
		for _, part := range parts {
			if jsonString(part["type"]) == "toolCall" {
				if partKey := stageToolCallKey(part["id"]); partKey != "" {
					st := &preconditionCallState{toolCallKey: partKey, declared: true}
					bs.instances[callOwner(stage.StageID, part["id"], true)] = st
					bs.latest[partKey] = st
				}
			}
		}
		return
	}
	prevKey := stageToolCallKey(p["toolCallId"])
	if prevKey == "" {
		return
	}
	prevExplicit := stageToolCallKey(p["callInstanceId"])
	var st *preconditionCallState
	if prevExplicit != "" {
		st = bs.instances[prevExplicit]
		if st == nil {
			st = &preconditionCallState{toolCallKey: prevKey, declared: false}
			bs.instances[prevExplicit] = st
		} else if st.toolCallKey != prevKey {
			return
		}
	} else {
		st = bs.latest[prevKey]
		if st == nil || (stage.Kind == "tool_call" && !st.declared) {
			st = &preconditionCallState{toolCallKey: prevKey, declared: false}
			bs.instances[callOwner(stage.StageID, nil, false)] = st
			bs.latest[prevKey] = st
		}
	}
	if stage.Kind == "node_request" && stage.StageID != "" {
		if st.activeRequests == nil {
			st.activeRequests = map[string]bool{}
		}
		st.activeRequests[stage.StageID] = true
		bs.byRequestID[stage.StageID] = st
	}
	if stage.Kind == "tool_result" {
		st.completed = true
	}
}

func (idx *preconditionIndex) lookup(bKey, toolCallKey, explicitInstanceKey string) *preconditionCallState {
	if idx == nil {
		return nil
	}
	bs := idx.branches[bKey]
	if bs == nil {
		return nil
	}
	if explicitInstanceKey != "" {
		target := bs.instances[explicitInstanceKey]
		if target != nil && toolCallKey != "" && target.toolCallKey != toolCallKey {
			return nil
		}
		return target
	}
	if toolCallKey == "" {
		return nil
	}
	return bs.latest[toolCallKey]
}

func rebuildPreconditionIndex(branches map[string]*branch, stages map[string]CommittedStage) *preconditionIndex {
	idx := newPreconditionIndex()
	for _, b := range branches {
		if b == nil {
			continue
		}
		for _, id := range b.StageIDs {
			if item, ok := stages[id]; ok {
				idx.observe(item.Stage)
			}
		}
	}
	return idx
}

func isUndispatchedReleaseStage(stage Stage) bool {
	if stage.Kind != "context_change" || len(stage.Payload) == 0 {
		return false
	}
	var payload map[string]json.RawMessage
	if err := json.Unmarshal(stage.Payload, &payload); err != nil {
		return false
	}
	return jsonString(payload["action"]) == "node_request_not_dispatched"
}

// Called under the FSM lock after stage-ID dedup and before any branch change.
func (f *FSM) validateStagePreconditionsLocked(stage Stage, b *branch) error {
	if stage.Kind != "tool_call" && stage.Kind != "node_request" && stage.Kind != "tool_result" && stage.Kind != "context_change" {
		return nil
	}
	var payload map[string]json.RawMessage
	_ = json.Unmarshal(stage.Payload, &payload)
	if stage.Kind == "context_change" {
		if jsonString(payload["action"]) != "node_request_not_dispatched" {
			return nil
		}
		opRef := jsonString(payload["operationRef"])
		if opRef == "" {
			return conflict("node_request_not_dispatched requires non-empty operationRef")
		}
		if f.precondIndex == nil {
			f.precondIndex = rebuildPreconditionIndex(f.data.Branches, f.data.Stages)
		}
		bs := f.precondIndex.branches[branchKey(stage.SessionID, stage.BranchID)]
		var st *preconditionCallState
		if bs != nil {
			st = bs.byRequestID[opRef]
		}
		if st == nil || st.completed || !st.activeRequests[opRef] {
			return conflict("node_request_not_dispatched operationRef is not an active unreleased node_request on an incomplete tool call")
		}
		return nil
	}
	callID := stageToolCallKey(payload["toolCallId"])
	if callID == "" {
		return nil
	}
	explicitInstance := stageToolCallKey(payload["callInstanceId"])
	if stage.Kind == "tool_call" && explicitInstance == "" {
		return nil
	}
	var details map[string]json.RawMessage
	_ = json.Unmarshal(payload["details"], &details)
	decision := jsonString(details["decision"])
	beforeDispatchCancel := stage.Kind == "tool_result" && (decision == "cancel" || decision == "skip") && jsonString(details["dispatchState"]) == "not_dispatched"

	if f.precondIndex == nil {
		f.precondIndex = rebuildPreconditionIndex(f.data.Branches, f.data.Stages)
	}
	target := f.precondIndex.lookup(branchKey(stage.SessionID, stage.BranchID), callID, explicitInstance)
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

// Compare the same UTF-8 canonical string identity as TypeScript (lone surrogates normalize to U+FFFD).
func stageToolCallKey(raw json.RawMessage) string {
	if len(raw) == 0 || raw[0] != '"' {
		return ""
	}
	key, err := canonicalJSON(raw, false)
	if err != nil || string(key) == `""` {
		return ""
	}
	return string(key)
}
