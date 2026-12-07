package brainservice

import (
	"encoding/json"
	"sort"
)

type journalSlot struct{ key, commandID string }

func stageJournalSlot(stage Stage) *journalSlot {
	if stage.Kind != "node_request" {
		return nil
	}
	var p map[string]json.RawMessage
	_ = json.Unmarshal(stage.Payload, &p)
	if stageToolCallKey(p["node"]) == "" || stageToolCallKey(p["journalEpoch"]) == "" {
		return nil
	}
	var body map[string]json.RawMessage
	if json.Unmarshal([]byte(jsonString(p["serializedBody"])), &body) != nil {
		return nil
	}
	commandID, stream := stageToolCallKey(body["commandId"]), stageToolCallKey(body["streamId"])
	var seq uint64
	if commandID == "" || stream == "" || json.Unmarshal(body["commandSeq"], &seq) != nil || seq == 0 || seq > MaxSafeInteger {
		return nil
	}
	raw := append([]byte{'['}, p["node"]...)
	for _, value := range []json.RawMessage{p["journalEpoch"], body["streamId"], body["commandSeq"]} {
		raw = append(raw, ',')
		raw = append(raw, value...)
	}
	raw = append(raw, ']')
	key, err := canonicalJSON(raw, false)
	if err != nil {
		return nil
	}
	return &journalSlot{string(key), commandID}
}

func callOwner(stageID string, rawID json.RawMessage, declared bool) string {
	encoded, _ := marshalJSON(stageID)
	if !declared {
		return stageToolCallKey(encoded)
	}
	raw := append([]byte(`["call",`), encoded...)
	raw = append(raw, ',')
	raw = append(raw, rawID...)
	raw = append(raw, ']')
	inner, err := canonicalJSON(raw, false)
	if err != nil {
		return ""
	}
	encoded, _ = marshalJSON(string(inner))
	return stageToolCallKey(encoded)
}

type slotEntry struct {
	stageID string
	slot    journalSlot
}

type slotStageRef struct {
	bKey string
	call *slotCallState
	slot journalSlot
}

type slotCallState struct {
	toolCallKey string
	declared    bool
	done        bool
	slots       []slotEntry
}

type branchSlotState struct {
	latest    map[string]*slotCallState
	instances map[string]*slotCallState
}

// commandSlotIndex is a non-serialized derived index tracking unfinished
// journal slot allocations in O(1) lookup time. It is maintained incrementally
// on every committed stage in FSM.Apply and rebuilt once in FSM.Restore.
type commandSlotIndex struct {
	byBranch     map[string]*branchSlotState
	byStageID    map[string]slotStageRef
	active       map[string]map[string]int
	branchActive map[string]int
}

func newCommandSlotIndex() *commandSlotIndex {
	return &commandSlotIndex{
		byBranch:     map[string]*branchSlotState{},
		byStageID:    map[string]slotStageRef{},
		active:       map[string]map[string]int{},
		branchActive: map[string]int{},
	}
}

func (idx *commandSlotIndex) branch(bKey string) *branchSlotState {
	bs := idx.byBranch[bKey]
	if bs == nil {
		bs = &branchSlotState{
			latest:    map[string]*slotCallState{},
			instances: map[string]*slotCallState{},
		}
		idx.byBranch[bKey] = bs
	}
	return bs
}

func (idx *commandSlotIndex) hasActiveBranch(bKey string) bool {
	if idx == nil {
		return false
	}
	return idx.branchActive[bKey] > 0
}

func (idx *commandSlotIndex) deleteBranch(bKey string) {
	if idx == nil || idx.branchActive[bKey] > 0 {
		return
	}
	for stageID, ref := range idx.byStageID {
		if ref.bKey == bKey {
			delete(idx.byStageID, stageID)
		}
	}
	delete(idx.byBranch, bKey)
	delete(idx.branchActive, bKey)
}

func (idx *commandSlotIndex) addActive(bKey string, slot journalSlot) {
	byCmd := idx.active[slot.key]
	if byCmd == nil {
		byCmd = map[string]int{}
		idx.active[slot.key] = byCmd
	}
	byCmd[slot.commandID]++
	idx.branchActive[bKey]++
}

func (idx *commandSlotIndex) removeActive(bKey string, slot journalSlot) {
	byCmd := idx.active[slot.key]
	if byCmd == nil {
		return
	}
	if byCmd[slot.commandID] <= 1 {
		delete(byCmd, slot.commandID)
		if len(byCmd) == 0 {
			delete(idx.active, slot.key)
		}
	} else {
		byCmd[slot.commandID]--
	}
	if idx.branchActive[bKey] <= 1 {
		delete(idx.branchActive, bKey)
	} else {
		idx.branchActive[bKey]--
	}
}

func (idx *commandSlotIndex) makeCall(bs *branchSlotState, key, owner string, declared bool) *slotCallState {
	value := &slotCallState{toolCallKey: key, declared: declared}
	bs.latest[key] = value
	bs.instances[owner] = value
	return value
}

func (idx *commandSlotIndex) observe(stage Stage) {
	if stage.Kind != "assistant_message" && stage.Kind != "tool_call" && stage.Kind != "node_request" && stage.Kind != "tool_result" && stage.Kind != "context_change" {
		return
	}
	var p map[string]json.RawMessage
	_ = json.Unmarshal(stage.Payload, &p)
	bKey := branchKey(stage.SessionID, stage.BranchID)
	if stage.Kind == "context_change" {
		if jsonString(p["action"]) != "node_request_not_dispatched" {
			return
		}
		opRef := jsonString(p["operationRef"])
		if opRef == "" {
			return
		}
		ref, ok := idx.byStageID[opRef]
		if !ok || ref.bKey != bKey {
			return
		}
		delete(idx.byStageID, opRef)
		if ref.call != nil && !ref.call.done {
			filtered := ref.call.slots[:0]
			removed := false
			for _, entry := range ref.call.slots {
				if !removed && entry.stageID == opRef {
					removed = true
					continue
				}
				filtered = append(filtered, entry)
			}
			if len(filtered) == 0 {
				ref.call.slots = nil
			} else {
				ref.call.slots = filtered
			}
			if removed {
				idx.removeActive(bKey, ref.slot)
			}
		}
		return
	}
	bs := idx.branch(bKey)
	if stage.Kind == "assistant_message" {
		var parts []map[string]json.RawMessage
		_ = json.Unmarshal(p["content"], &parts)
		for _, part := range parts {
			if jsonString(part["type"]) == "toolCall" {
				if key := stageToolCallKey(part["id"]); key != "" {
					idx.makeCall(bs, key, callOwner(stage.StageID, part["id"], true), true)
				}
			}
		}
		return
	}
	key := stageToolCallKey(p["toolCallId"])
	if key == "" {
		if stage.Kind == "node_request" {
			if slot := stageJournalSlot(stage); slot != nil {
				idx.addActive(bKey, *slot)
			}
		}
		return
	}
	explicit := stageToolCallKey(p["callInstanceId"])
	var value *slotCallState
	if explicit != "" {
		value = bs.instances[explicit]
		if value == nil {
			value = &slotCallState{toolCallKey: key, declared: false}
			bs.instances[explicit] = value
		} else if value.toolCallKey != key {
			if stage.Kind == "node_request" {
				if slot := stageJournalSlot(stage); slot != nil {
					idx.addActive(bKey, *slot)
				}
			}
			return
		}
	} else {
		value = bs.latest[key]
		if value == nil || (stage.Kind == "tool_call" && !value.declared) {
			value = idx.makeCall(bs, key, callOwner(stage.StageID, nil, false), false)
		}
	}
	if stage.Kind == "node_request" && !value.done {
		if slot := stageJournalSlot(stage); slot != nil {
			value.slots = append(value.slots, slotEntry{stageID: stage.StageID, slot: *slot})
			if stage.StageID != "" {
				idx.byStageID[stage.StageID] = slotStageRef{bKey: bKey, call: value, slot: *slot}
			}
			idx.addActive(bKey, *slot)
		}
	}
	if stage.Kind == "tool_result" && !value.done {
		value.done = true
		for _, entry := range value.slots {
			idx.removeActive(bKey, entry.slot)
			delete(idx.byStageID, entry.stageID)
		}
		value.slots = nil
	}
}

func (idx *commandSlotIndex) hasConflict(proposed journalSlot) bool {
	byCmd := idx.active[proposed.key]
	if len(byCmd) == 0 {
		return false
	}
	if len(byCmd) > 1 {
		return true
	}
	_, sameOnly := byCmd[proposed.commandID]
	return !sameOnly
}

func rebuildCommandSlotIndex(stages map[string]CommittedStage) *commandSlotIndex {
	idx := newCommandSlotIndex()
	if len(stages) == 0 {
		return idx
	}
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
	for _, item := range ordered {
		idx.observe(item.Stage)
	}
	return idx
}

func (f *FSM) validateCommandSlotLocked(stage Stage) error {
	proposed := stageJournalSlot(stage)
	if proposed == nil {
		return nil
	}
	var p map[string]json.RawMessage
	_ = json.Unmarshal(stage.Payload, &p)
	key := stageToolCallKey(p["toolCallId"])
	if key == "" {
		return conflict("journaled node_request requires toolCallId")
	}
	if f.slotIndex == nil {
		f.slotIndex = rebuildCommandSlotIndex(f.data.Stages)
	}
	if explicit := stageToolCallKey(p["callInstanceId"]); explicit != "" {
		if bs := f.slotIndex.byBranch[branchKey(stage.SessionID, stage.BranchID)]; bs != nil {
			if existing := bs.instances[explicit]; existing != nil && existing.toolCallKey != key {
				return conflict("node_request callInstanceId belongs to a different toolCallId")
			}
		}
	}
	if f.slotIndex.hasConflict(*proposed) {
		return conflict("Node command sequence belongs to another unfinished confirmed operation")
	}
	return nil
}
