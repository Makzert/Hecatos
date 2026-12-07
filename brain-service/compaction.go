package brainservice

import (
	"encoding/json"
	"sort"
	"strings"

	"github.com/hashicorp/raft"
)

const ContextCompactionCapability = "context-compaction-v1"
const McpCtrlCompactionCapability = "mcp-ctrl-compaction-v1"

func (f *FSM) isSessionCompactableLocked(sessionID string) bool {
	isSubagent := strings.HasPrefix(sessionID, "subagent-")
	isMcpInternal := strings.HasPrefix(sessionID, "runtime:mcp-exec:") || strings.HasPrefix(sessionID, "runtime:mcp-ctrl:")
	// Rule 1: Only subagent-* and idle completed runtime:mcp-exec:* / runtime:mcp-ctrl:* sessions are eligible.
	if !isSubagent && !isMcpInternal {
		return false
	}
	key := branchKey(sessionID, "main")
	sess, ok := f.data.Sessions[key]
	if !ok {
		return false
	}
	// Rule 3: Zero active unfinished command slots in f.slotIndex.
	if f.slotIndex == nil {
		f.slotIndex = rebuildCommandSlotIndex(f.data.Stages)
	}
	if f.slotIndex.hasActiveBranch(key) {
		return false
	}
	// Rule 4: All 4 queue lanes on the branch must be empty, and no active retention holds.
	if b := f.data.Branches[key]; b != nil {
		if len(b.Queue.Steer) > 0 || len(b.Queue.FollowUp) > 0 || len(b.Queue.NextTurn) > 0 || len(b.Queue.Events) > 0 {
			return false
		}
		if f.hasActiveRetentionHoldLocked(b, 0) {
			return false
		}
	}
	if f.precondIndex == nil {
		f.precondIndex = rebuildPreconditionIndex(f.data.Branches, f.data.Stages)
	}
	if isMcpInternal {
		// Never compact a freshly created 0-stage runtime:mcp-* session; only compact
		// idle sessions with >= 1 committed stage where every invocation in the branch is completed.
		b := f.data.Branches[key]
		if b == nil || len(b.StageIDs) == 0 {
			return false
		}
		if bs := f.precondIndex.branches[key]; bs != nil {
			for _, st := range bs.instances {
				if !st.completed {
					return false
				}
			}
		}
		return true
	}
	// Rule 2 (subagent-*): config.subagent.state must be "retired".
	var cfg map[string]json.RawMessage
	if err := json.Unmarshal(sess.Config, &cfg); err != nil || cfg == nil {
		return false
	}
	var sub map[string]json.RawMessage
	if err := json.Unmarshal(cfg["subagent"], &sub); err != nil || sub == nil {
		return false
	}
	if jsonString(sub["state"]) != "retired" {
		return false
	}
	// Rule 5 (subagent-*): Verify via f.precondIndex O(1) that parentSessionId has completed parentCallInstanceId / parentToolCallId.
	parentSessionID := jsonString(sub["parentSessionId"])
	if parentSessionID == "" {
		return false
	}
	parentKey := branchKey(parentSessionID, "main")
	if _, parentExists := f.data.Sessions[parentKey]; parentExists {
		parentCallInst := stageToolCallKey(sub["parentCallInstanceId"])
		parentToolCall := stageToolCallKey(sub["parentToolCallId"])
		if parentCallInst == "" && parentToolCall == "" {
			return false
		}
		target := f.precondIndex.lookup(parentKey, parentToolCall, parentCallInst)
		if target == nil {
			parentBranch := f.data.Branches[parentKey]
			if parentBranch == nil || parentBranch.CompactedBeforeIndex == 0 {
				return false
			}
		} else if !target.completed {
			return false
		}
	}
	return true
}

func (f *FSM) applyCompactHistoryLocked(log *raft.Log, req *CompactRequest) (*applyResult, AppliedEvent) {
	if req == nil {
		return &applyResult{Err: conflict("missing compact request")}, AppliedEvent{}
	}
	if req.MinRetainedTerm > f.data.Leadership.Term {
		return &applyResult{Err: conflict("minRetainedTerm exceeds current leadership term")}, AppliedEvent{}
	}
	if f.slotIndex == nil {
		f.slotIndex = rebuildCommandSlotIndex(f.data.Stages)
	}
	if f.precondIndex == nil {
		f.precondIndex = rebuildPreconditionIndex(f.data.Branches, f.data.Stages)
	}
	seen := map[string]bool{}
	candidates := make([]string, 0, len(req.SessionIDs))
	for _, sid := range req.SessionIDs {
		if sid == "" || seen[sid] {
			continue
		}
		seen[sid] = true
		candidates = append(candidates, sid)
	}
	sort.Strings(candidates)

	compacted := make([]string, 0)
	removedStages := 0
	for _, sid := range candidates {
		if !f.isSessionCompactableLocked(sid) {
			continue
		}
		key := branchKey(sid, "main")
		if b := f.data.Branches[key]; b != nil {
			for _, stageID := range b.StageIDs {
				if _, exists := f.data.Stages[stageID]; exists {
					delete(f.data.Stages, stageID)
					removedStages++
				}
			}
		}
		delete(f.data.Sessions, key)
		delete(f.data.InitialConfigs, key)
		delete(f.data.Branches, key)
		f.precondIndex.deleteBranch(key)
		f.slotIndex.deleteBranch(key)
		compacted = append(compacted, sid)
	}

	prunedRetired := 0
	if req.MinRetainedTerm > 0 && len(f.data.RetiredHostInstances) > 0 {
		activeID := ""
		if f.data.HostActivation != nil && !f.data.HostActivation.Retired {
			activeID = f.data.HostActivation.HostInstanceID
		}
		toDelete := make([]string, 0)
		for instID := range f.data.RetiredHostInstances {
			if instID == activeID {
				continue
			}
			term := f.data.RetiredHostTerms[instID]
			if term < req.MinRetainedTerm {
				toDelete = append(toDelete, instID)
			}
		}
		for _, instID := range toDelete {
			delete(f.data.RetiredHostInstances, instID)
			delete(f.data.RetiredHostTerms, instID)
			prunedRetired++
		}
	}

	if len(compacted) > 0 {
		f.data.CompactedIndex = log.Index
	}
	res := &CompactResult{
		CompactedSessionIDs: compacted,
		PrunedRetiredHosts:  prunedRetired,
		RemovedStages:       removedStages,
	}
	var event AppliedEvent
	if len(compacted) > 0 || prunedRetired > 0 || removedStages > 0 {
		event = AppliedEvent{
			Type:                "compaction",
			Index:               log.Index,
			Term:                log.Term,
			CompactedSessionIDs: compacted,
			CompactedIndex:      f.data.CompactedIndex,
		}
	}
	return &applyResult{Compact: res}, event
}

// hasActiveRetentionHoldLocked reports whether the branch currently carries any
// active retention hold (optionally restricted to holds acquired at log index
// <= maxIndex when maxIndex > 0).
func (f *FSM) hasActiveRetentionHoldLocked(b *branch, maxIndex uint64) bool {
	if b == nil || len(b.RetentionHolds) == 0 {
		return false
	}
	if maxIndex == 0 {
		return true
	}
	for _, acquiredAt := range b.RetentionHolds {
		if acquiredAt <= maxIndex {
			return true
		}
	}
	return false
}

func (f *FSM) hasNonRetiredChildSubagentLocked(parentSessionID string) bool {
	for _, sess := range f.data.Sessions {
		if !strings.HasPrefix(sess.SessionID, "subagent-") {
			continue
		}
		var cfg map[string]json.RawMessage
		if json.Unmarshal(sess.Config, &cfg) != nil || cfg == nil {
			continue
		}
		var sub map[string]json.RawMessage
		if json.Unmarshal(cfg["subagent"], &sub) != nil || sub == nil {
			continue
		}
		if jsonString(sub["parentSessionId"]) == parentSessionID && jsonString(sub["state"]) != "retired" {
			return true
		}
	}
	return false
}

func (f *FSM) hasOpenToolInvocationLocked(key string) bool {
	idx := f.precondIndex
	if idx == nil {
		idx = rebuildPreconditionIndex(f.data.Branches, f.data.Stages)
	}
	if bs := idx.branches[key]; bs != nil {
		for _, st := range bs.instances {
			if !st.completed {
				return true
			}
		}
	}
	return false
}

func (f *FSM) summarizeSessionLocked(s Session) *SessionSummary {
	key := branchKey(s.SessionID, s.BranchID)
	b := f.data.Branches[key]
	if b == nil {
		b = newBranch()
	}
	hasQueue := len(b.Queue.Steer) > 0 || len(b.Queue.FollowUp) > 0 || len(b.Queue.NextTurn) > 0 || len(b.Queue.Events) > 0
	hasOpen := f.hasOpenToolInvocationLocked(key)
	needsCont := false
	if len(b.History) > 0 {
		var last map[string]json.RawMessage
		if json.Unmarshal(b.History[len(b.History)-1], &last) == nil && last != nil {
			role := jsonString(last["role"])
			customType := jsonString(last["customType"])
			if role == "user" || role == "toolResult" || customType == "brain-takeover" {
				needsCont = true
			}
		}
	}
	var firstMsg string
	var createdAt, updatedAt int64
	for _, entry := range b.History {
		var m map[string]json.RawMessage
		if json.Unmarshal(entry, &m) != nil || m == nil {
			continue
		}
		var ts int64
		_ = json.Unmarshal(m["timestamp"], &ts)
		if ts > 0 {
			if createdAt == 0 {
				createdAt = ts
			}
			if ts > updatedAt {
				updatedAt = ts
			}
		}
		if firstMsg == "" && jsonString(m["role"]) == "user" {
			txt := strings.TrimSpace(messageText(m["content"]))
			if txt != "" {
				runes := []rune(txt)
				if len(runes) > 120 {
					txt = string(runes[:120])
				}
				firstMsg = txt
			}
		}
	}
	hasActiveHold := f.hasActiveRetentionHoldLocked(b, 0)
	return &SessionSummary{
		HasPendingQueue:      hasQueue,
		HasOpenToolCall:      hasOpen,
		NeedsContinuation:    needsCont,
		HasActiveBgWatcher:   hasActiveHold,
		HasActiveHold:        hasActiveHold,
		StageCount:           len(b.StageIDs),
		Head:                 b.Head,
		CompactedBeforeIndex: b.CompactedBeforeIndex,
		MessageCount:         len(b.History),
		FirstMessage:         firstMsg,
		CreatedAt:            createdAt,
		UpdatedAt:            updatedAt,
	}
}

func (f *FSM) applyDeleteSessionLocked(log *raft.Log, req *DeleteSessionRequest) (*applyResult, AppliedEvent) {
	if req == nil || strings.TrimSpace(req.SessionID) == "" {
		return &applyResult{Err: conflict("sessionId is required")}, AppliedEvent{}
	}
	sid := strings.TrimSpace(req.SessionID)
	bid := strings.TrimSpace(req.BranchID)
	if bid == "" {
		bid = "main"
	}
	if strings.HasPrefix(sid, "runtime:") || strings.HasPrefix(sid, "mcp:") || strings.HasPrefix(sid, "subagent-") {
		return &applyResult{Err: conflict("cannot delete internal or subagent session %q via user delete", sid)}, AppliedEvent{}
	}
	key := branchKey(sid, bid)
	if _, exists := f.data.Sessions[key]; !exists {
		return &applyResult{DeleteSession: &DeleteSessionResult{Deleted: false, SessionID: sid, RemovedStages: 0}}, AppliedEvent{}
	}
	if f.slotIndex == nil {
		f.slotIndex = rebuildCommandSlotIndex(f.data.Stages)
	}
	if f.slotIndex.hasActiveBranch(key) {
		return &applyResult{Err: conflict("cannot delete session %q with active unfinished command slots", sid)}, AppliedEvent{}
	}
	b := f.data.Branches[key]
	if b != nil && (len(b.Queue.Steer) > 0 || len(b.Queue.FollowUp) > 0 || len(b.Queue.NextTurn) > 0 || len(b.Queue.Events) > 0) {
		return &applyResult{Err: conflict("cannot delete session %q with pending queued inputs", sid)}, AppliedEvent{}
	}
	if f.hasOpenToolInvocationLocked(key) {
		return &applyResult{Err: conflict("cannot delete session %q with open tool invocations", sid)}, AppliedEvent{}
	}
	if f.hasActiveRetentionHoldLocked(b, 0) {
		return &applyResult{Err: conflict("cannot delete session %q with active retention holds", sid)}, AppliedEvent{}
	}
	if f.hasNonRetiredChildSubagentLocked(sid) {
		return &applyResult{Err: conflict("cannot delete session %q with non-retired child subagents", sid)}, AppliedEvent{}
	}

	removed := 0
	if b != nil {
		for _, stageID := range b.StageIDs {
			if _, ok := f.data.Stages[stageID]; ok {
				delete(f.data.Stages, stageID)
				removed++
			}
		}
	}
	delete(f.data.Sessions, key)
	delete(f.data.InitialConfigs, key)
	delete(f.data.Branches, key)
	if f.precondIndex != nil {
		f.precondIndex.deleteBranch(key)
	}
	f.slotIndex.deleteBranch(key)
	f.data.CompactedIndex = log.Index

	res := &DeleteSessionResult{Deleted: true, SessionID: sid, RemovedStages: removed}
	event := AppliedEvent{
		Type:           "session_deleted",
		Index:          log.Index,
		Term:           log.Term,
		SessionID:      sid,
		CompactedIndex: f.data.CompactedIndex,
	}
	return &applyResult{DeleteSession: res}, event
}

func (f *FSM) applyCompactContextLocked(log *raft.Log, req *CompactContextRequest) (*applyResult, AppliedEvent) {
	if req == nil || strings.TrimSpace(req.SessionID) == "" {
		return &applyResult{Err: conflict("missing compact context request")}, AppliedEvent{}
	}
	sid := strings.TrimSpace(req.SessionID)
	bid := strings.TrimSpace(req.BranchID)
	if bid == "" {
		bid = "main"
	}
	s, err := normalizeStage(req.SummaryStage)
	if err != nil {
		return &applyResult{Err: err}, AppliedEvent{}
	}
	if s.SchemaVersion != 1 || s.StageID == "" || s.SessionID != sid || s.BranchID != bid || s.Kind != "compaction_checkpoint" {
		return &applyResult{Err: conflict("invalid compaction_checkpoint stage identity or kind")}, AppliedEvent{}
	}
	if len(s.HistoryDelta) > 0 {
		return &applyResult{Err: conflict("compaction_checkpoint must carry summaryMessage in payload, not historyDelta")}, AppliedEvent{}
	}
	hash, err := StageHash(s)
	if err != nil {
		return &applyResult{Err: err}, AppliedEvent{}
	}
	if hash != s.ContentHash {
		return &applyResult{Err: conflict("compaction_checkpoint content hash does not match payload")}, AppliedEvent{}
	}
	key := branchKey(sid, bid)
	// Idempotency by summaryStage.StageID (handles lost HTTP ACKs cleanly, P0-7).
	if old, ok := f.data.Stages[s.StageID]; ok {
		if old.Receipt.ContentHash != hash {
			return &applyResult{Err: conflict("compaction_checkpoint stageId reused with different content")}, AppliedEvent{}
		}
		var compBefore uint64
		if existingB := f.data.Branches[key]; existingB != nil {
			compBefore = existingB.CompactedBeforeIndex
		}
		return &applyResult{CompactContext: &CompactContextResult{
			Receipt:              cloneReceipt(old.Receipt),
			RemovedStages:        0,
			CompactedBeforeIndex: compBefore,
		}}, AppliedEvent{}
	}

	if _, exists := f.data.Sessions[key]; !exists {
		return &applyResult{Err: conflict("unknown session %q", sid)}, AppliedEvent{}
	}
	b := f.data.Branches[key]
	if b == nil {
		return &applyResult{Err: conflict("unknown branch for session %q", sid)}, AppliedEvent{}
	}
	if b.Head != req.ExpectedHead {
		return &applyResult{Err: conflict("branch head %d != expected %d", b.Head, req.ExpectedHead)}, AppliedEvent{}
	}
	if req.PruneUpToIndex <= b.CompactedBeforeIndex || req.PruneUpToIndex >= b.Head {
		return &applyResult{Err: conflict("pruneUpToIndex %d must lie strictly within (%d, %d)", req.PruneUpToIndex, b.CompactedBeforeIndex, b.Head)}, AppliedEvent{}
	}

	var payload map[string]json.RawMessage
	if json.Unmarshal(s.Payload, &payload) != nil || payload == nil {
		return &applyResult{Err: conflict("invalid compaction_checkpoint payload")}, AppliedEvent{}
	}
	var payloadPrune uint64
	if json.Unmarshal(payload["pruneUpToIndex"], &payloadPrune) != nil || payloadPrune != req.PruneUpToIndex {
		return &applyResult{Err: conflict("compaction_checkpoint payload pruneUpToIndex mismatch")}, AppliedEvent{}
	}
	summaryMsg := payload["summaryMessage"]
	if !isMessage(summaryMsg) {
		return &applyResult{Err: conflict("compaction_checkpoint requires a valid summaryMessage")}, AppliedEvent{}
	}

	// Gate 3: Zero active command slots on the branch.
	if f.slotIndex == nil {
		f.slotIndex = rebuildCommandSlotIndex(f.data.Stages)
	}
	if f.slotIndex.hasActiveBranch(key) {
		return &applyResult{Err: conflict("cannot compact session %q with active command slots", sid)}, AppliedEvent{}
	}

	// Gate 5: No queued item in b.Queue may come from a stage being pruned.
	queuedIDs := map[string]bool{}
	for _, lane := range [][]QueueEntry{b.Queue.Steer, b.Queue.FollowUp, b.Queue.NextTurn, b.Queue.Events} {
		for _, entry := range lane {
			queuedIDs[entry.ItemID] = true
		}
	}

	// Gate 6: No active retention hold acquired at <= pruneUpToIndex.
	if f.hasActiveRetentionHoldLocked(b, req.PruneUpToIndex) {
		return &applyResult{Err: conflict("cannot compact prefix containing active retention holds")}, AppliedEvent{}
	}

	// Gate 4: Full tool-invocation closure within <= pruneUpToIndex (including assistant_message declarations!).
	prefixPrecond := newPreconditionIndex()
	prunedStages := make([]CommittedStage, 0)
	retainedStages := make([]CommittedStage, 0, len(b.StageIDs))
	for _, stageID := range b.StageIDs {
		item, ok := f.data.Stages[stageID]
		if !ok {
			continue
		}
		if item.Receipt.Index <= req.PruneUpToIndex || item.Stage.Kind == "compaction_checkpoint" {
			if queuedIDs[item.Stage.StageID] {
				return &applyResult{Err: conflict("cannot prune stage %q still referenced in pending queue", item.Stage.StageID)}, AppliedEvent{}
			}
			prefixPrecond.observe(item.Stage)
			prunedStages = append(prunedStages, item)
		} else {
			retainedStages = append(retainedStages, item)
		}
	}
	if len(prunedStages) == 0 {
		return &applyResult{Err: conflict("no stages matched pruneUpToIndex <= %d", req.PruneUpToIndex)}, AppliedEvent{}
	}
	if bs := prefixPrecond.branches[key]; bs != nil {
		for _, st := range bs.instances {
			if !st.completed {
				return &applyResult{Err: conflict("cannot prune prefix containing unfinished or boundary-crossing tool invocation")}, AppliedEvent{}
			}
		}
	}

	// Fold pruned context_change stages into CompactedBaseConfig (preserving InitialConfigs[key] for create_session idempotency, P0-5).
	baseCfg := b.CompactedBaseConfig
	if len(baseCfg) == 0 {
		baseCfg = f.data.InitialConfigs[key]
	}
	if len(baseCfg) == 0 {
		baseCfg = json.RawMessage(`{}`)
	}
	folded := Session{SessionID: sid, BranchID: bid, Config: baseCfg}
	for _, item := range prunedStages {
		if item.Stage.Kind == "context_change" {
			if err := updateSessionConfig(&folded, item.Stage.Payload); err != nil {
				return &applyResult{Err: err}, AppliedEvent{}
			}
		}
	}

	// Physically delete pruned prefix stages from f.data.Stages (no cold archive).
	for _, item := range prunedStages {
		delete(f.data.Stages, item.Stage.StageID)
	}

	receipt := Receipt{
		StageID:     s.StageID,
		Index:       log.Index,
		Term:        log.Term,
		Head:        log.Index,
		ContentHash: hash,
	}
	checkpointItem := CommittedStage{Stage: s, Receipt: receipt}
	f.data.Stages[s.StageID] = checkpointItem

	// Rebuild retained StageIDs and History with summaryMessage ALWAYS at history[0] (P0-1).
	newStageIDs := make([]string, 0, len(retainedStages)+1)
	newHistory := make([]json.RawMessage, 0, len(retainedStages)+1)
	newHistory = append(newHistory, summaryMsg)
	for _, item := range retainedStages {
		newStageIDs = append(newStageIDs, item.Stage.StageID)
		if item.Stage.Kind == "compaction_checkpoint" {
			// Earlier checkpoint superseded by the newer checkpoint (already pruned if <= pruneUpToIndex,
			// but guard defensively if retained).
			continue
		}
		if len(item.Stage.HistoryDelta) > 0 {
			newHistory = append(newHistory, item.Stage.HistoryDelta)
		}
		if item.Receipt.QueueEffect != nil && item.Receipt.QueueEffect.Kind == "take" {
			for _, qItem := range item.Receipt.QueueEffect.Items {
				newHistory = append(newHistory, qItem.Message)
			}
		}
	}
	newStageIDs = append(newStageIDs, s.StageID)

	// CoW branch update (never mutate *b in place, P0-6).
	next := cloneBranch(*b)
	next.Head = log.Index
	next.Queue.Head = log.Index
	next.StageIDs = newStageIDs
	next.History = newHistory
	next.CompactedBeforeIndex = req.PruneUpToIndex
	next.CompactedBaseConfig = folded.Config
	f.data.Branches[key] = &next

	// Rebuild branch-scoped precondition & slot indexes cleanly (O(branch stages), not cluster-wide).
	if f.precondIndex != nil {
		f.precondIndex.deleteBranch(key)
		for _, id := range newStageIDs {
			if item, ok := f.data.Stages[id]; ok {
				f.precondIndex.observe(item.Stage)
			}
		}
	}
	if f.slotIndex != nil {
		f.slotIndex.deleteBranch(key)
		for _, id := range newStageIDs {
			if item, ok := f.data.Stages[id]; ok {
				f.slotIndex.observe(item.Stage)
			}
		}
	}

	res := &CompactContextResult{
		Receipt:              cloneReceipt(receipt),
		RemovedStages:        len(prunedStages),
		CompactedBeforeIndex: req.PruneUpToIndex,
	}
	event := AppliedEvent{
		Type:                 "session_compacted",
		Index:                log.Index,
		Term:                 log.Term,
		SessionID:            sid,
		Stage:                &s,
		Receipt:              &receipt,
		CompactedBeforeIndex: req.PruneUpToIndex,
	}
	return &applyResult{CompactContext: res}, event
}
