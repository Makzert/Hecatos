package brainservice

import (
	"bytes"
	"crypto/subtle"
	"encoding/json"
	"fmt"
	"io"
	"strings"
	"sync"

	"github.com/hashicorp/raft"
)

type branch struct {
	Head                 uint64            `json:"head"`
	History              []json.RawMessage `json:"history"`
	StageIDs             []string          `json:"stageIds"`
	Queue                QueueView         `json:"queue"`
	CreatedIndex         uint64            `json:"createdIndex,omitempty"`
	CompactedBeforeIndex uint64            `json:"compactedBeforeIndex,omitempty"`
	CompactedBaseConfig  json.RawMessage   `json:"compactedBaseConfig,omitempty"`
	RetentionHolds       map[string]uint64 `json:"retentionHolds,omitempty"`
}
type state struct {
	Cluster                 ClusterState                         `json:"cluster"`
	Version                 int                                  `json:"version"`
	HostActivation          *HostActivation                      `json:"hostActivation,omitempty"`
	LastLeaseNowUnixMs      int64                                `json:"lastLeaseNowUnixMs,omitempty"`
	CompactedIndex          uint64                               `json:"compactedIndex,omitempty"`
	LastEventIndex          uint64                               `json:"lastEventIndex,omitempty"`
	RetiredHostInstances    map[string]bool                      `json:"retiredHostInstances"`
	RetiredHostTerms        map[string]uint64                    `json:"retiredHostTerms,omitempty"`
	ClusterID               string                               `json:"clusterId"`
	Leadership              Leadership                           `json:"leadership"`
	Index                   uint64                               `json:"index"`
	Stages                  map[string]CommittedStage            `json:"stages"`
	Sessions                map[string]Session                   `json:"sessions"`
	InitialConfigs          map[string]json.RawMessage           `json:"initialConfigs"`
	Branches                map[string]*branch                   `json:"branches"`
	Events                  []AppliedEvent                       `json:"events"`
	Nodes                   map[string]ReplicatedNode            `json:"nodes,omitempty"`
	BootstrapInvites        []string                             `json:"bootstrapInvites,omitempty"`
	BootstrapInviteExpiries map[string]int64                     `json:"bootstrapInviteExpiries,omitempty"`
	BootstrapPort           int                                  `json:"bootstrapPort,omitempty"`
	NodesMigrated           bool                                 `json:"nodesMigrated,omitempty"`
	NodesVersion            uint64                               `json:"nodesVersion,omitempty"`
	Credentials             map[string]EncryptedCredentialRecord `json:"credentials,omitempty"`
	CredentialsVersion      uint64                               `json:"credentialsVersion,omitempty"`
	CredentialsMigrated     bool                                 `json:"credentialsMigrated,omitempty"`
}
type FSM struct {
	mu           sync.RWMutex
	data         state
	slotIndex    *commandSlotIndex
	precondIndex *preconditionIndex
	notify       chan struct{}
	eventLimit   int
}

func NewFSM(clusterID string) *FSM {
	f := &FSM{
		data: state{
			Version:        2,
			ClusterID:      clusterID,
			Stages:         map[string]CommittedStage{},
			Sessions:       map[string]Session{},
			InitialConfigs: map[string]json.RawMessage{},
			Branches:       map[string]*branch{},
			Events:         []AppliedEvent{},
		},
		slotIndex:    newCommandSlotIndex(),
		precondIndex: newPreconditionIndex(),
		notify:       make(chan struct{}),
		eventLimit:   1024,
	}
	f.data.Cluster.init()
	return f
}
func branchKey(session, branchID string) string {
	b, _ := json.Marshal([]string{session, branchID})
	return string(b)
}
func validSessionID(id string) bool {
	if id == "" || strings.TrimSpace(id) != id {
		return false
	}
	for i := 0; i < len(id); i++ {
		if id[i] < 0x20 || id[i] == 0x7f {
			return false
		}
	}
	return true
}

func newBranch() *branch {
	return &branch{History: []json.RawMessage{}, StageIDs: []string{}, Queue: emptyQueue()}
}
func (f *FSM) Apply(log *raft.Log) interface{} {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.data.Index = log.Index
	var cmd command
	if err := json.Unmarshal(log.Data, &cmd); err != nil {
		return &applyResult{Err: conflict("invalid command: %v", err)}
	}
	if log.Index > MaxSafeInteger || log.Term > MaxSafeInteger {
		return &applyResult{Err: conflict("Raft index/term exceeds JS safe integer range")}
	}
	var event AppliedEvent
	result := &applyResult{}
	switch cmd.Type {
	case "bind_host":
		result = f.applyHostActivation(log, cmd.Activation)
		if result.Err != nil {
			return result
		}
		event = AppliedEvent{Type: "activation", Index: log.Index, Term: log.Term}
	case "renew_host":
		// Renewals advance HostActivation.LeaseExpiresUnixMs without churning the 1024-event applied ring.
		return f.applyHostRenewal(cmd.Renew)
	case "compact_history":
		if err := f.validExecutionTokenAtLocked(cmd.OwnerToken, cmd.NowUnixMs, true); err != nil {
			return &applyResult{Err: err}
		}
		result, event = f.applyCompactHistoryLocked(log, cmd.Compact)
		if result.Err != nil {
			return result
		}
	case "delete_session":
		if err := f.validExecutionTokenAtLocked(cmd.OwnerToken, cmd.NowUnixMs, true); err != nil {
			return &applyResult{Err: err}
		}
		result, event = f.applyDeleteSessionLocked(log, cmd.DeleteSession)
		if result.Err != nil {
			return result
		}
	case "compact_context":
		if err := f.validExecutionTokenAtLocked(cmd.OwnerToken, cmd.NowUnixMs, true); err != nil {
			return &applyResult{Err: err}
		}
		result, event = f.applyCompactContextLocked(log, cmd.CompactContext)
		if result.Err != nil {
			return result
		}
	case "import_credentials_if_empty":
		if err := f.validExecutionTokenAtLocked(cmd.OwnerToken, cmd.NowUnixMs, true); err != nil {
			return &applyResult{Err: err}
		}
		var changed bool
		result, changed = f.applyImportCredentialsIfEmptyLocked(cmd.CredentialsImport)
		if result.Err != nil {
			return result
		}
		if changed {
			event = AppliedEvent{Type: "credentials", Index: log.Index, Term: log.Term, CredentialsRegistry: cloneCredentialsRegistryView(result.CredentialsRegistry)}
		}
	case "upsert_credential":
		if err := f.validExecutionTokenAtLocked(cmd.OwnerToken, cmd.NowUnixMs, true); err != nil {
			return &applyResult{Err: err}
		}
		result = f.applyUpsertCredentialLocked(cmd.CredentialUpsert)
		if result.Err != nil {
			return result
		}
		event = AppliedEvent{Type: "credentials", Index: log.Index, Term: log.Term, CredentialsRegistry: cloneCredentialsRegistryView(result.CredentialsRegistry)}
	case "delete_credential":
		if err := f.validExecutionTokenAtLocked(cmd.OwnerToken, cmd.NowUnixMs, true); err != nil {
			return &applyResult{Err: err}
		}
		result = f.applyDeleteCredentialLocked(cmd.CredentialDelete)
		if result.Err != nil {
			return result
		}
		event = AppliedEvent{Type: "credentials", Index: log.Index, Term: log.Term, CredentialsRegistry: cloneCredentialsRegistryView(result.CredentialsRegistry)}
	case "upsert_node":
		if err := f.validExecutionTokenAtLocked(cmd.OwnerToken, cmd.NowUnixMs, true); err != nil {
			return &applyResult{Err: err}
		}
		result = f.applyUpsertNodeLocked(cmd.NodeUpsert)
		if result.Err != nil {
			return result
		}
		event = AppliedEvent{Type: "nodes", Index: log.Index, Term: log.Term, NodesRegistry: cloneNodesRegistryView(result.NodesRegistry)}
	case "delete_node":
		if err := f.validExecutionTokenAtLocked(cmd.OwnerToken, cmd.NowUnixMs, true); err != nil {
			return &applyResult{Err: err}
		}
		result = f.applyDeleteNodeLocked(cmd.NodeName)
		if result.Err != nil {
			return result
		}
		event = AppliedEvent{Type: "nodes", Index: log.Index, Term: log.Term, NodesRegistry: cloneNodesRegistryView(result.NodesRegistry)}
	case "set_invites":
		if err := f.validExecutionTokenAtLocked(cmd.OwnerToken, cmd.NowUnixMs, true); err != nil {
			return &applyResult{Err: err}
		}
		result = f.applySetInvitesLocked(cmd.BootstrapInvites)
		if result.Err != nil {
			return result
		}
		event = AppliedEvent{Type: "nodes", Index: log.Index, Term: log.Term, NodesRegistry: cloneNodesRegistryView(result.NodesRegistry)}
	case "import_nodes_if_empty":
		if err := f.validExecutionTokenAtLocked(cmd.OwnerToken, cmd.NowUnixMs, true); err != nil {
			return &applyResult{Err: err}
		}
		var changed bool
		result, changed = f.applyImportNodesIfEmptyLocked(cmd.NodesImport)
		if result.Err != nil {
			return result
		}
		if changed {
			event = AppliedEvent{Type: "nodes", Index: log.Index, Term: log.Term, NodesRegistry: cloneNodesRegistryView(result.NodesRegistry)}
		}
	case "replace_nodes_registry":
		if err := f.validExecutionTokenAtLocked(cmd.OwnerToken, cmd.NowUnixMs, true); err != nil {
			return &applyResult{Err: err}
		}
		result = f.applyReplaceNodesRegistryLocked(cmd.NodesReplace)
		if result.Err != nil {
			return result
		}
		event = AppliedEvent{Type: "nodes", Index: log.Index, Term: log.Term, NodesRegistry: cloneNodesRegistryView(result.NodesRegistry)}
	case "retire_host":
		l := f.data.Leadership
		if a := f.data.HostActivation; a != nil && a.Retired && a.Term == l.Term && a.LeadershipIndex == l.Index && a.ReplicaID == l.ReplicaID && cmd.OwnerToken != "" && subtle.ConstantTimeCompare([]byte(a.OwnerToken), []byte(cmd.OwnerToken)) == 1 {
			return result
		}
		if !f.validExecutionTokenLocked(cmd.OwnerToken) {
			return &applyResult{Err: conflict("stale execution token")}
		}
		retired := *f.data.HostActivation
		retired.Retired = true
		f.data.HostActivation = &retired
		f.recordRetiredHostLocked(retired.HostInstanceID, retired.Term)
		event = AppliedEvent{Type: "activation", Index: log.Index, Term: log.Term}
	case "begin_leadership":
		if cmd.ClusterID != f.data.ClusterID || cmd.ReplicaID == "" || cmd.ExpectedTerm != log.Term {
			return &applyResult{Err: conflict("invalid BeginLeadership")}
		}
		if log.Term <= f.data.Leadership.Term {
			return &applyResult{Err: conflict("leadership term already established")}
		}
		l := Leadership{ClusterID: cmd.ClusterID, ReplicaID: cmd.ReplicaID, Index: log.Index, Term: log.Term, OwnerToken: leadershipToken(cmd.ClusterID, cmd.ReplicaID, log.Term, log.Index)}
		if f.data.HostActivation != nil {
			retired := *f.data.HostActivation
			retired.Retired = true
			f.data.HostActivation = &retired
			f.recordRetiredHostLocked(retired.HostInstanceID, retired.Term)
		}
		f.data.Leadership = l
		f.data.LastLeaseNowUnixMs = 0
		result.Leadership = &l
		event = AppliedEvent{Type: "leadership", Index: log.Index, Term: log.Term, Leadership: &l}
	case "create_session":
		if err := f.validExecutionTokenAtLocked(cmd.OwnerToken, cmd.NowUnixMs, true); err != nil {
			return &applyResult{Err: err}
		}
		if cmd.Session == nil || !validSessionID(cmd.Session.SessionID) || cmd.Session.BranchID == "" {
			return &applyResult{Err: conflict("invalid session identity")}
		}
		s := *cmd.Session
		if len(s.Config) == 0 {
			s.Config = json.RawMessage(`{}`)
		}
		canonical, err := canonicalJSON(s.Config, false)
		if err != nil {
			return &applyResult{Err: err}
		}
		s.Config = canonical
		if len(s.Config) == 0 || s.Config[0] != '{' {
			return &applyResult{Err: conflict("session config must be an object")}
		}
		key := branchKey(s.SessionID, s.BranchID)
		if existing, ok := f.data.Sessions[key]; ok {
			if !bytes.Equal(f.data.InitialConfigs[key], s.Config) {
				return &applyResult{Err: conflict("session already exists with different config")}
			}
			result.Session = &existing
			return result
		}
		f.data.Sessions[key] = s
		f.data.InitialConfigs[key] = s.Config
		if f.data.Branches[key] == nil {
			br := newBranch()
			br.CreatedIndex = log.Index
			f.data.Branches[key] = br
		} else if f.data.Branches[key].CreatedIndex == 0 {
			br := cloneBranch(*f.data.Branches[key])
			br.CreatedIndex = log.Index
			f.data.Branches[key] = &br
		}
		result.Session = &s
		event = AppliedEvent{Type: "session", Index: log.Index, Term: log.Term, Session: &s}
	case "append_stage":
		if err := f.validExecutionTokenAtLocked(cmd.OwnerToken, cmd.NowUnixMs, true); err != nil {
			return &applyResult{Err: err}
		}
		if cmd.Stage == nil {
			return &applyResult{Err: conflict("missing stage")}
		}
		s, err := normalizeStage(*cmd.Stage)
		if err != nil {
			return &applyResult{Err: err}
		}
		if s.SchemaVersion != 1 || s.StageID == "" || !validSessionID(s.SessionID) || s.BranchID == "" || !validKind(s.Kind) {
			return &applyResult{Err: conflict("invalid stage identity or kind")}
		}
		hash, err := StageHash(s)
		if err != nil {
			return &applyResult{Err: err}
		}
		if hash != s.ContentHash {
			return &applyResult{Err: conflict("stage content hash does not match payload")}
		}
		if old, ok := f.data.Stages[s.StageID]; ok {
			if old.Receipt.ContentHash != hash {
				return &applyResult{Err: conflict("stageId reused with different content")}
			}
			r := cloneReceipt(old.Receipt)
			result.Receipt = &r
			return result
		}
		key := branchKey(s.SessionID, s.BranchID)
		b := f.data.Branches[key]
		if b == nil {
			b = newBranch()
		}
		if b.Head != cmd.ExpectedHead {
			return &applyResult{Err: conflict("branch head %d != expected %d", b.Head, cmd.ExpectedHead)}
		}
		if err := f.validateStagePreconditionsLocked(s, b); err != nil {
			return &applyResult{Err: err}
		}
		if err := f.validateCommandSlotLocked(s); err != nil {
			return &applyResult{Err: err}
		}
		next := cloneBranch(*b)
		if s.Kind == "context_change" {
			if err := applyRetentionHold(&next, s.Payload, log.Index); err != nil {
				return &applyResult{Err: err}
			}
		}
		effect, err := applyQueue(&next, s)
		if err != nil {
			return &applyResult{Err: err}
		}
		if len(s.HistoryDelta) > 0 {
			next.History = append(next.History, append(json.RawMessage(nil), s.HistoryDelta...))
		}
		session, exists := f.data.Sessions[key]
		if !exists {
			session = Session{s.SessionID, s.BranchID, json.RawMessage(`{}`)}
			if next.CreatedIndex == 0 {
				next.CreatedIndex = log.Index
			}
		}
		if s.Kind == "context_change" {
			if err := updateSessionConfig(&session, s.Payload); err != nil {
				return &applyResult{Err: err}
			}
		}
		next.Head = log.Index
		next.Queue.Head = log.Index
		next.StageIDs = append(next.StageIDs, s.StageID)
		receipt := Receipt{StageID: s.StageID, Index: log.Index, Term: log.Term, Head: log.Index, ContentHash: hash, QueueEffect: effect}
		item := CommittedStage{Stage: s, Receipt: receipt}
		f.data.Branches[key] = &next
		f.data.Stages[s.StageID] = item
		if f.slotIndex == nil {
			f.slotIndex = rebuildCommandSlotIndex(f.data.Stages)
		} else {
			f.slotIndex.observe(item.Stage)
		}
		if f.precondIndex == nil {
			f.precondIndex = rebuildPreconditionIndex(f.data.Branches, f.data.Stages)
		} else {
			f.precondIndex.observe(item.Stage)
		}
		if !exists {
			f.data.InitialConfigs[key] = json.RawMessage(`{}`)
		}
		f.data.Sessions[key] = session
		result.Receipt = &receipt
		event = AppliedEvent{Type: "stage", Index: log.Index, Term: log.Term, Stage: &s, Receipt: &receipt}
	default:
		return &applyResult{Err: conflict("unknown command type")}
	}
	if event.Type != "" {
		f.publishAppliedLocked(event)
	}
	return result
}
func validKind(k string) bool {
	switch k {
	case "queued_input", "queue_take", "queue_clear", "queue_mode", "queue_migrate_events", "user_message", "assistant_message", "tool_call", "node_request", "tool_result", "context_change", "external_event", "generation_context", "transfer_file":
		return true
	}
	return false
}
func applyQueue(b *branch, s Stage) (*QueueEffect, error) {
	if !strings.HasPrefix(s.Kind, "queue_") && s.Kind != "queued_input" {
		return nil, nil
	}
	if len(s.HistoryDelta) > 0 {
		return nil, conflict("queue transaction cannot carry separate history delta")
	}
	var p map[string]json.RawMessage
	if err := json.Unmarshal(s.Payload, &p); err != nil || p == nil {
		return nil, conflict("invalid queue payload")
	}
	var lane, mode, scope string
	_ = json.Unmarshal(p["lane"], &lane)
	_ = json.Unmarshal(p["mode"], &mode)
	_ = json.Unmarshal(p["scope"], &scope)
	q := &b.Queue
	switch s.Kind {
	case "queued_input":
		target := q.lane(lane)
		if target == nil || !isMessage(p["message"]) {
			return nil, conflict("invalid queued input")
		}
		*target = append(*target, QueueEntry{s.StageID, p["message"]})
	case "queue_take":
		target := q.lane(lane)
		var ids []string
		if json.Unmarshal(p["itemIds"], &ids) != nil || len(ids) == 0 || target == nil {
			return nil, conflict("invalid queue take")
		}
		if (lane == "followUp" || lane == "events") && len(q.Steer) > 0 {
			return nil, conflict("steer queue has priority over follow-up")
		}
		max := 1
		if lane == "events" {
			max = eventBatchSize(q.Events)
		} else if lane == "nextTurn" || q.Modes[lane] == "all" {
			max = len(*target)
		}
		if len(ids) != max || len(*target) < len(ids) {
			return nil, conflict("queue take does not match committed queue head")
		}
		for i, id := range ids {
			if (*target)[i].ItemID != id {
				return nil, conflict("queue take does not match committed queue head")
			}
		}
		items := append([]QueueEntry{}, (*target)[:len(ids)]...)
		*target = append([]QueueEntry{}, (*target)[len(ids):]...)
		for _, item := range items {
			b.History = append(b.History, item.Message)
		}
		return &QueueEffect{Kind: "take", Items: items}, nil
	case "queue_migrate_events":
		var ids []string
		if json.Unmarshal(p["itemIds"], &ids) != nil || len(ids) == 0 {
			return nil, conflict("invalid event migration")
		}
		wanted := map[string]bool{}
		for _, id := range ids {
			wanted[id] = true
		}
		moving := []QueueEntry{}
		kept := []QueueEntry{}
		for _, entry := range q.FollowUp {
			if !wanted[entry.ItemID] {
				kept = append(kept, entry)
				continue
			}
			var msg map[string]json.RawMessage
			_ = json.Unmarshal(entry.Message, &msg)
			if jsonString(msg["role"]) != "custom" || !watcherType(jsonString(msg["customType"])) {
				return nil, conflict("event migration does not match pending watcher events")
			}
			moving = append(moving, entry)
		}
		if len(moving) != len(ids) {
			return nil, conflict("invalid migration item ids")
		}
		for i, item := range moving {
			if item.ItemID != ids[i] {
				return nil, conflict("migration order mismatch")
			}
		}
		q.FollowUp = kept
		q.Events = append(q.Events, moving...)
		return &QueueEffect{Kind: "migrate_events", Items: moving}, nil
	case "queue_clear":
		if scope != "pending_user" {
			return nil, conflict("invalid queue clear scope")
		}
		effect := &QueueEffect{Kind: "clear", Steering: []json.RawMessage{}, FollowUp: []json.RawMessage{}}
		for _, name := range []string{"steer", "followUp"} {
			target := q.lane(name)
			kept := []QueueEntry{}
			for _, item := range *target {
				var msg map[string]json.RawMessage
				_ = json.Unmarshal(item.Message, &msg)
				if jsonString(msg["role"]) != "user" {
					kept = append(kept, item)
					continue
				}
				text := queueMessageText(msg["content"])
				if name == "steer" {
					effect.Steering = append(effect.Steering, text)
				} else {
					effect.FollowUp = append(effect.FollowUp, text)
				}
			}
			*target = kept
		}
		return effect, nil
	case "queue_mode":
		if (lane != "steer" && lane != "followUp") || (mode != "all" && mode != "one-at-a-time") {
			return nil, conflict("invalid queue mode")
		}
		q.Modes[lane] = mode
		q.ModesInitialized[lane] = true
	}
	return nil, nil
}
func isMessage(raw json.RawMessage) bool {
	var m map[string]json.RawMessage
	if json.Unmarshal(raw, &m) != nil || m == nil {
		return false
	}
	var role string
	return len(m["role"]) > 0 && m["role"][0] == '"' && json.Unmarshal(m["role"], &role) == nil
}
func watcherType(s string) bool {
	return s == "node-bg-result" || s == "node-worker-result" || s == "node-worker-input-required" || s == "node-watcher-progress"
}
func jsonString(raw json.RawMessage) string { var s string; _ = json.Unmarshal(raw, &s); return s }
func eventBatchSize(items []QueueEntry) int {
	bytes, count := 0, 0
	for _, item := range items {
		size := len(item.Message)
		if count >= 16 || (count > 0 && bytes+size > 32768) {
			break
		}
		bytes += size
		count++
	}
	return count
}
func messageText(raw json.RawMessage) string {
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return s
	}
	var parts []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	}
	if json.Unmarshal(raw, &parts) != nil {
		return ""
	}
	texts := []string{}
	for _, p := range parts {
		if p.Type == "text" {
			texts = append(texts, p.Text)
		}
	}
	return strings.Join(texts, "\n")
}
func applyRetentionHold(b *branch, payload json.RawMessage, logIndex uint64) error {
	if !json.Valid(payload) {
		return conflict("invalid context_change payload JSON")
	}
	var p map[string]json.RawMessage
	if err := json.Unmarshal(payload, &p); err != nil || p == nil {
		return nil
	}
	var action string
	if rawAction, ok := p["action"]; ok {
		_ = json.Unmarshal(rawAction, &action)
	}
	if action != "retention_hold" {
		return nil
	}
	rawHoldID, hasHoldID := p["holdId"]
	var holdID *string
	if !hasHoldID || json.Unmarshal(rawHoldID, &holdID) != nil || holdID == nil || strings.TrimSpace(*holdID) == "" {
		return conflict("retention_hold requires non-empty string holdId")
	}
	rawActive, hasActive := p["active"]
	var active *bool
	if !hasActive || json.Unmarshal(rawActive, &active) != nil || active == nil {
		return conflict("retention_hold requires boolean active")
	}
	if *active {
		if b.RetentionHolds == nil {
			b.RetentionHolds = map[string]uint64{}
		}
		if _, exists := b.RetentionHolds[*holdID]; !exists {
			b.RetentionHolds[*holdID] = logIndex
		}
	} else if b.RetentionHolds != nil {
		delete(b.RetentionHolds, *holdID)
		if len(b.RetentionHolds) == 0 {
			b.RetentionHolds = nil
		}
	}
	return nil
}
func updateSessionConfig(s *Session, payload json.RawMessage) error {
	if !json.Valid(payload) {
		return conflict("invalid context_change payload JSON")
	}
	var p map[string]json.RawMessage
	if err := json.Unmarshal(payload, &p); err != nil || p == nil {
		return nil
	}
	var action string
	if rawAction, ok := p["action"]; ok {
		_ = json.Unmarshal(rawAction, &action)
	}
	switch action {
	case "set_config":
		if len(p["config"]) == 0 {
			return conflict("set_config needs a config object")
		}
		canonical, err := canonicalJSON(p["config"], false)
		if err != nil {
			return conflict("invalid set_config payload: %v", err)
		}
		if len(canonical) == 0 || canonical[0] != '{' {
			return conflict("set_config needs a config object")
		}
		s.Config = canonical
	case "set_model", "cycle_model":
		var cfg map[string]json.RawMessage
		if len(s.Config) > 0 {
			if err := json.Unmarshal(s.Config, &cfg); err != nil {
				return conflict("invalid session config: %v", err)
			}
		}
		if cfg == nil {
			cfg = map[string]json.RawMessage{}
		}
		if len(p["model"]) > 0 {
			model, err := canonicalJSON(p["model"], false)
			if err != nil {
				return conflict("invalid %s model: %v", action, err)
			}
			cfg["model"] = model
		} else {
			cfg["model"] = json.RawMessage("null")
		}
		if x := p["thinkingLevel"]; len(x) > 0 {
			level, err := canonicalJSON(x, false)
			if err != nil {
				return conflict("invalid %s thinkingLevel: %v", action, err)
			}
			cfg["thinkingLevel"] = level
		}
		encoded, err := marshalJSON(cfg)
		if err != nil {
			return conflict("invalid %s config: %v", action, err)
		}
		canonical, err := canonicalJSON(encoded, false)
		if err != nil {
			return conflict("invalid %s config: %v", action, err)
		}
		s.Config = canonical
	case "set_thinking_level":
		var cfg map[string]json.RawMessage
		if len(s.Config) > 0 {
			if err := json.Unmarshal(s.Config, &cfg); err != nil {
				return conflict("invalid session config: %v", err)
			}
		}
		if cfg == nil {
			cfg = map[string]json.RawMessage{}
		}
		if x := p["thinkingLevel"]; len(x) > 0 {
			level, err := canonicalJSON(x, false)
			if err != nil {
				return conflict("invalid set_thinking_level thinkingLevel: %v", err)
			}
			cfg["thinkingLevel"] = level
		} else {
			delete(cfg, "thinkingLevel")
		}
		encoded, err := marshalJSON(cfg)
		if err != nil {
			return conflict("invalid set_thinking_level config: %v", err)
		}
		canonical, err := canonicalJSON(encoded, false)
		if err != nil {
			return conflict("invalid set_thinking_level config: %v", err)
		}
		s.Config = canonical
	}
	return nil
}

// shallowStateLocked takes an O(map-entries) CoW snapshot of top-level map pointers
// and slice headers under RLock. Safe because FSM.Apply replaces *branch pointers via
// cloneBranch and stores immutable json.RawMessage payloads.
func (f *FSM) shallowStateLocked() state {
	snap := state{
		Cluster:                 cloneClusterState(f.data.Cluster),
		Version:                 f.data.Version,
		LastLeaseNowUnixMs:      f.data.LastLeaseNowUnixMs,
		CompactedIndex:          f.data.CompactedIndex,
		LastEventIndex:          f.data.LastEventIndex,
		ClusterID:               f.data.ClusterID,
		Leadership:              f.data.Leadership,
		Index:                   f.data.Index,
		Stages:                  make(map[string]CommittedStage, len(f.data.Stages)),
		Sessions:                make(map[string]Session, len(f.data.Sessions)),
		InitialConfigs:          make(map[string]json.RawMessage, len(f.data.InitialConfigs)),
		Branches:                make(map[string]*branch, len(f.data.Branches)),
		Events:                  shallowSlice(f.data.Events),
		BootstrapInvites:        shallowSlice(f.data.BootstrapInvites),
		BootstrapInviteExpiries: cloneInviteExpiries(f.data.BootstrapInviteExpiries),
		BootstrapPort:           f.data.BootstrapPort,
		NodesMigrated:           f.data.NodesMigrated,
		NodesVersion:            f.data.NodesVersion,
		CredentialsVersion:      f.data.CredentialsVersion,
		CredentialsMigrated:     f.data.CredentialsMigrated,
	}
	if len(f.data.Nodes) > 0 {
		snap.Nodes = make(map[string]ReplicatedNode, len(f.data.Nodes))
		for k, v := range f.data.Nodes {
			snap.Nodes[k] = v
		}
	}
	if len(f.data.Credentials) > 0 {
		snap.Credentials = make(map[string]EncryptedCredentialRecord, len(f.data.Credentials))
		for k, v := range f.data.Credentials {
			snap.Credentials[k] = v
		}
	}
	if f.data.HostActivation != nil {
		a := *f.data.HostActivation
		snap.HostActivation = &a
	}
	if f.data.RetiredHostInstances != nil {
		snap.RetiredHostInstances = make(map[string]bool, len(f.data.RetiredHostInstances))
		for k, v := range f.data.RetiredHostInstances {
			snap.RetiredHostInstances[k] = v
		}
	}
	if len(f.data.RetiredHostTerms) > 0 {
		snap.RetiredHostTerms = make(map[string]uint64, len(f.data.RetiredHostTerms))
		for k, v := range f.data.RetiredHostTerms {
			snap.RetiredHostTerms[k] = v
		}
	}
	for k, v := range f.data.Stages {
		snap.Stages[k] = v
	}
	for k, v := range f.data.Sessions {
		snap.Sessions[k] = v
	}
	for k, v := range f.data.InitialConfigs {
		snap.InitialConfigs[k] = v
	}
	for k, v := range f.data.Branches {
		snap.Branches[k] = v
	}
	return snap
}

func (f *FSM) Snapshot() (raft.FSMSnapshot, error) {
	f.mu.RLock()
	snap := f.shallowStateLocked()
	f.mu.RUnlock()
	return &fsmSnapshot{data: snap}, nil
}

type fsmSnapshot struct{ data state }

func (s *fsmSnapshot) Persist(sink raft.SnapshotSink) error {
	enc := json.NewEncoder(sink)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(s.data); err != nil {
		_ = sink.Cancel()
		return err
	}
	if err := sink.Close(); err != nil {
		_ = sink.Cancel()
		return err
	}
	return nil
}
func (s *fsmSnapshot) Release() {}
func (f *FSM) Restore(reader io.ReadCloser) error {
	defer reader.Close()
	var d state
	if err := json.NewDecoder(reader).Decode(&d); err != nil {
		return err
	}
	f.mu.RLock()
	clusterID := f.data.ClusterID
	f.mu.RUnlock()
	if d.Version != 2 || d.ClusterID != clusterID || d.Stages == nil || d.Branches == nil || d.Sessions == nil || d.InitialConfigs == nil {
		return fmt.Errorf("invalid snapshot schema or cluster identity")
	}
	slotIndex := rebuildCommandSlotIndex(d.Stages)
	precondIndex := rebuildPreconditionIndex(d.Branches, d.Stages)
	f.mu.Lock()
	defer f.mu.Unlock()
	d.Cluster.init()
	d.BootstrapInviteExpiries = sanitizeInviteExpiries(d.BootstrapInvites, d.BootstrapInviteExpiries)
	if d.LastEventIndex == 0 {
		if len(d.Events) > 0 {
			d.LastEventIndex = d.Events[len(d.Events)-1].Index
		} else {
			d.LastEventIndex = d.Index
		}
	}
	if len(d.RetiredHostInstances) > 0 {
		if d.RetiredHostTerms == nil {
			d.RetiredHostTerms = map[string]uint64{}
		}
		fallbackTerm := d.Leadership.Term
		if fallbackTerm == 0 {
			fallbackTerm = 1
		}
		for id := range d.RetiredHostInstances {
			if d.RetiredHostTerms[id] == 0 {
				d.RetiredHostTerms[id] = fallbackTerm
			}
		}
	}
	for i := range d.Events {
		if d.Events[i].Leadership != nil && d.Events[i].Leadership.OwnerToken != "" {
			l := *d.Events[i].Leadership
			l.OwnerToken = ""
			d.Events[i].Leadership = &l
		}
		for j := range d.Events[i].Sessions {
			d.Events[i].Sessions[j].Leadership.OwnerToken = ""
		}
	}
	f.data = d
	f.slotIndex = slotIndex
	f.precondIndex = precondIndex
	close(f.notify)
	f.notify = make(chan struct{})
	return nil
}
func buildRecoveryViewFromState(d *state, s Session) RecoveryView {
	b := d.Branches[branchKey(s.SessionID, s.BranchID)]
	if b == nil {
		b = newBranch()
	}
	stages := make([]CommittedStage, 0, len(b.StageIDs))
	for _, id := range b.StageIDs {
		stages = append(stages, d.Stages[id])
	}
	l := d.Leadership
	l.OwnerToken = ""
	return RecoveryView{
		SessionID:            s.SessionID,
		BranchID:             s.BranchID,
		Config:               s.Config,
		CreatedIndex:         b.CreatedIndex,
		CompactedBaseConfig:  b.CompactedBaseConfig,
		CompactedBeforeIndex: b.CompactedBeforeIndex,
		Index:                d.Index,
		History:              HistoryView{b.Head, b.History},
		Stages:               stages,
		Queue:                b.Queue,
		Leadership:           l,
	}
}

func (f *FSM) recoveryLocked(s Session) RecoveryView {
	return buildRecoveryViewFromState(&f.data, s)
}
