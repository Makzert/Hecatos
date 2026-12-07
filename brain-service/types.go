package brainservice

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
)

const ProtocolVersion = 2
const MaxSafeInteger uint64 = 9007199254740991

type Stage struct {
	Raw           json.RawMessage `json:"-"`
	SchemaVersion int             `json:"schemaVersion"`
	StageID       string          `json:"stageId"`
	SessionID     string          `json:"sessionId"`
	BranchID      string          `json:"branchId"`
	Kind          string          `json:"kind"`
	ContentHash   string          `json:"contentHash"`
	Payload       json.RawMessage `json:"payload"`
	HistoryDelta  json.RawMessage `json:"historyDelta,omitempty"`
}

func (s Stage) MarshalJSON() ([]byte, error) {
	if len(s.Raw) > 0 {
		return s.Raw, nil
	}
	type plain Stage
	return marshalJSON(plain(s))
}
func (s *Stage) UnmarshalJSON(b []byte) error {
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(b, &fields); err != nil {
		return err
	}
	*s = Stage{}
	for name, target := range map[string]any{"schemaVersion": &s.SchemaVersion, "stageId": &s.StageID, "sessionId": &s.SessionID, "branchId": &s.BranchID, "kind": &s.Kind, "contentHash": &s.ContentHash} {
		if value, ok := fields[name]; ok {
			if err := json.Unmarshal(value, target); err != nil {
				return err
			}
		}
	}
	s.Payload = fields["payload"]
	s.HistoryDelta = fields["historyDelta"]
	s.Raw = append(json.RawMessage(nil), b...)
	return nil
}

type QueueEntry struct {
	ItemID  string          `json:"itemId"`
	Message json.RawMessage `json:"message"`
}
type QueueView struct {
	Head             uint64            `json:"head"`
	Steer            []QueueEntry      `json:"steer"`
	FollowUp         []QueueEntry      `json:"followUp"`
	NextTurn         []QueueEntry      `json:"nextTurn"`
	Events           []QueueEntry      `json:"events"`
	Modes            map[string]string `json:"modes"`
	ModesInitialized map[string]bool   `json:"modesInitialized"`
}

func emptyQueue() QueueView {
	return QueueView{Steer: []QueueEntry{}, FollowUp: []QueueEntry{}, NextTurn: []QueueEntry{}, Events: []QueueEntry{}, Modes: map[string]string{"steer": "one-at-a-time", "followUp": "one-at-a-time"}, ModesInitialized: map[string]bool{"steer": false, "followUp": false}}
}
func (q *QueueView) lane(l string) *[]QueueEntry {
	switch l {
	case "steer":
		return &q.Steer
	case "followUp":
		return &q.FollowUp
	case "nextTurn":
		return &q.NextTurn
	case "events":
		return &q.Events
	}
	return nil
}

type QueueEffect struct {
	Kind     string            `json:"kind"`
	Items    []QueueEntry      `json:"items,omitempty"`
	Steering []json.RawMessage `json:"steering,omitempty"`
	FollowUp []json.RawMessage `json:"followUp,omitempty"`
}

// Clear must encode empty arrays as arrays as required by the TS HTTP contract.
func (q QueueEffect) MarshalJSON() ([]byte, error) {
	if q.Kind == "clear" {
		return json.Marshal(struct {
			Kind     string            `json:"kind"`
			Steering []json.RawMessage `json:"steering"`
			FollowUp []json.RawMessage `json:"followUp"`
		}{q.Kind, q.Steering, q.FollowUp})
	}
	type plain QueueEffect
	return json.Marshal(plain(q))
}

type Receipt struct {
	StageID     string       `json:"stageId"`
	Index       uint64       `json:"index"`
	Term        uint64       `json:"term"`
	Head        uint64       `json:"head"`
	ContentHash string       `json:"contentHash"`
	QueueEffect *QueueEffect `json:"queueEffect,omitempty"`
}
type CommittedStage struct {
	Stage   Stage   `json:"stage"`
	Receipt Receipt `json:"receipt"`
}
type HistoryView struct {
	Head    uint64            `json:"head"`
	Entries []json.RawMessage `json:"entries"`
}
type SessionSummary struct {
	HasPendingQueue      bool   `json:"hasPendingQueue"`
	HasOpenToolCall      bool   `json:"hasOpenToolCall"`
	NeedsContinuation    bool   `json:"needsContinuation"`
	HasActiveBgWatcher   bool   `json:"hasActiveBgWatcher"`
	HasActiveHold        bool   `json:"hasActiveHold,omitempty"`
	StageCount           int    `json:"stageCount"`
	Head                 uint64 `json:"head"`
	CompactedBeforeIndex uint64 `json:"compactedBeforeIndex,omitempty"`
	MessageCount         int    `json:"messageCount"`
	FirstMessage         string `json:"firstMessage,omitempty"`
	CreatedAt            int64  `json:"createdAt,omitempty"`
	UpdatedAt            int64  `json:"updatedAt,omitempty"`
}

type SessionInfo struct {
	SessionID string          `json:"sessionId"`
	BranchID  string          `json:"branchId"`
	Config    json.RawMessage `json:"config"`
	Summary   *SessionSummary `json:"summary,omitempty"`
}

type Session struct {
	SessionID string          `json:"sessionId"`
	BranchID  string          `json:"branchId"`
	Config    json.RawMessage `json:"config"`
}
type Leadership struct {
	ClusterID  string `json:"clusterId"`
	ReplicaID  string `json:"replicaId"`
	Index      uint64 `json:"index"`
	Term       uint64 `json:"term"`
	OwnerToken string `json:"ownerToken,omitempty"`
}

func leadershipToken(cluster, replica string, term, index uint64) string {
	b, _ := json.Marshal([]any{cluster, replica, term, index})
	return base64.RawURLEncoding.EncodeToString(b)
}

type RecoveryView struct {
	SessionID            string           `json:"sessionId"`
	BranchID             string           `json:"branchId"`
	Config               json.RawMessage  `json:"config"`
	CreatedIndex         uint64           `json:"createdIndex,omitempty"`
	CompactedBaseConfig  json.RawMessage  `json:"compactedBaseConfig,omitempty"`
	CompactedBeforeIndex uint64           `json:"compactedBeforeIndex,omitempty"`
	Index                uint64           `json:"index"`
	History              HistoryView      `json:"history"`
	Stages               []CommittedStage `json:"stages"`
	Queue                QueueView        `json:"queue"`
	Leadership           Leadership       `json:"leadership"`
}
type AppliedEvent struct {
	Cluster              *ClusterState            `json:"cluster,omitempty"`
	Type                 string                   `json:"type"`
	Index                uint64                   `json:"index"`
	Term                 uint64                   `json:"term"`
	SessionID            string                   `json:"sessionId,omitempty"`
	Stage                *Stage                   `json:"stage,omitempty"`
	Receipt              *Receipt                 `json:"receipt,omitempty"`
	Session              *Session                 `json:"session,omitempty"`
	Leadership           *Leadership              `json:"leadership,omitempty"`
	Sessions             []RecoveryView           `json:"sessions,omitempty"`
	CompactedSessionIDs  []string                 `json:"compactedSessionIds,omitempty"`
	CompactedIndex       uint64                   `json:"compactedIndex,omitempty"`
	CompactedBeforeIndex uint64                   `json:"compactedBeforeIndex,omitempty"`
	NodesRegistry        *NodesRegistryView       `json:"nodesRegistry,omitempty"`
	CredentialsRegistry  *CredentialsRegistryView `json:"credentialsRegistry,omitempty"`
}

func (e AppliedEvent) MarshalJSON() ([]byte, error) {
	type plain AppliedEvent
	if e.Type == "snapshot" {
		if e.Sessions == nil {
			e.Sessions = []RecoveryView{}
		}
		return marshalJSON(struct {
			plain
			Sessions []RecoveryView `json:"sessions"`
		}{plain(e), e.Sessions})
	}
	return marshalJSON(plain(e))
}

type ProtocolError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

func (e *ProtocolError) Error() string { return e.Message }
func conflict(format string, args ...any) *ProtocolError {
	return &ProtocolError{"STAGE_COMMIT_CONFLICT", fmt.Sprintf(format, args...)}
}

type CompactRequest struct {
	SessionIDs      []string `json:"sessionIds,omitempty"`
	MinRetainedTerm uint64   `json:"minRetainedTerm,omitempty"`
}

type CompactResult struct {
	CompactedSessionIDs []string `json:"compactedSessionIds"`
	PrunedRetiredHosts  int      `json:"prunedRetiredHosts"`
	RemovedStages       int      `json:"removedStages"`
}

type DeleteSessionRequest struct {
	SessionID string `json:"sessionId"`
	BranchID  string `json:"branchId,omitempty"`
}

type DeleteSessionResult struct {
	Deleted       bool   `json:"deleted"`
	SessionID     string `json:"sessionId"`
	RemovedStages int    `json:"removedStages"`
}

type CompactContextRequest struct {
	SessionID      string `json:"sessionId"`
	BranchID       string `json:"branchId,omitempty"`
	ExpectedHead   uint64 `json:"expectedHead"`
	PruneUpToIndex uint64 `json:"pruneUpToIndex"`
	SummaryStage   Stage  `json:"summaryStage"`
}

type CompactContextResult struct {
	Receipt              Receipt `json:"receipt"`
	RemovedStages        int     `json:"removedStages"`
	CompactedBeforeIndex uint64  `json:"compactedBeforeIndex"`
}

type command struct {
	Type              string                       `json:"type"`
	Activation        *ActivationRequest           `json:"activation,omitempty"`
	Renew             *RenewRequest                `json:"renew,omitempty"`
	Compact           *CompactRequest              `json:"compact,omitempty"`
	DeleteSession     *DeleteSessionRequest        `json:"deleteSession,omitempty"`
	CompactContext    *CompactContextRequest       `json:"compactContext,omitempty"`
	NodeUpsert        *NodeUpsertRequest           `json:"nodeUpsert,omitempty"`
	NodeName          string                       `json:"nodeName,omitempty"`
	BootstrapInvites  []string                     `json:"bootstrapInvites,omitempty"`
	NodesImport       *NodesImportRequest          `json:"nodesImport,omitempty"`
	NodesReplace      *ReplaceNodesRegistryRequest `json:"nodesReplace,omitempty"`
	CredentialsImport *CredentialsImportRequest    `json:"credentialsImport,omitempty"`
	CredentialUpsert  *CredentialUpsertRequest     `json:"credentialUpsert,omitempty"`
	CredentialDelete  *CredentialDeleteRequest     `json:"credentialDelete,omitempty"`
	ClusterID         string                       `json:"clusterId,omitempty"`
	ReplicaID         string                       `json:"replicaId,omitempty"`
	ExpectedTerm      uint64                       `json:"expectedTerm,omitempty"`
	Stage             *Stage                       `json:"stage,omitempty"`
	ExpectedHead      uint64                       `json:"expectedHead,omitempty"`
	OwnerToken        string                       `json:"ownerToken,omitempty"`
	NowUnixMs         int64                        `json:"nowUnixMs,omitempty"`
	Session           *Session                     `json:"session,omitempty"`
}
type applyResult struct {
	Activation          *HostActivation
	Receipt             *Receipt
	Session             *Session
	Leadership          *Leadership
	Compact             *CompactResult
	DeleteSession       *DeleteSessionResult
	CompactContext      *CompactContextResult
	NodesRegistry       *NodesRegistryView
	CredentialsRegistry *CredentialsRegistryView
	Err                 error
}
