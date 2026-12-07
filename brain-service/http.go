package brainservice

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"sort"
	"strconv"
	"strings"
	"time"
)

func (s *Service) Handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		expected := sha256.Sum256([]byte("Bearer " + s.cfg.BearerToken))
		actual := sha256.Sum256([]byte(r.Header.Get("Authorization")))
		if subtle.ConstantTimeCompare(expected[:], actual[:]) != 1 {
			writeJSON(w, 401, &ProtocolError{"UNAUTHORIZED", "bearer authentication required"})
			return
		}
		if r.URL.Path == "/v1/applied" && r.Method == "GET" {
			select {
			case s.streamSlots <- struct{}{}:
				defer func() { <-s.streamSlots }()
			default:
				writeJSON(w, 429, &ProtocolError{"OVERLOADED", "too many applied streams"})
				return
			}
			s.serveApplied(w, r)
			return
		}
		select {
		case s.requestSlots <- struct{}{}:
			defer func() { <-s.requestSlots }()
		default:
			writeJSON(w, 429, &ProtocolError{"OVERLOADED", "request concurrency limit reached"})
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), s.cfg.ApplyTimeout+time.Second)
		defer cancel()
		if err := s.route(ctx, w, r); err != nil {
			status := 503
			var pe *ProtocolError
			if errors.As(err, &pe) && pe.Code == "STAGE_COMMIT_CONFLICT" {
				status = 409
			}
			if errors.Is(err, os.ErrNotExist) {
				status = 404
			}
			var maxErr *http.MaxBytesError
			if errors.As(err, &maxErr) {
				status = 413
			}
			if errors.As(err, &pe) {
				writeJSON(w, status, pe)
			} else {
				writeJSON(w, status, &ProtocolError{"STAGE_COMMIT_UNAVAILABLE", err.Error()})
			}
		}
	})
}
func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	e := json.NewEncoder(w)
	e.SetEscapeHTML(false)
	_ = e.Encode(v)
}
func (s *Service) decode(w http.ResponseWriter, r *http.Request, v any) error {
	r.Body = http.MaxBytesReader(w, r.Body, s.cfg.MaxRequestBytes)
	b, err := io.ReadAll(r.Body)
	if err != nil {
		return err
	}
	if err = json.Unmarshal(b, v); err != nil {
		return conflict("invalid request JSON: %v", err)
	}
	return nil
}
func (s *Service) route(ctx context.Context, w http.ResponseWriter, r *http.Request) error {
	if handled, err := s.clusterRoute(ctx, w, r); handled {
		return err
	}
	if handled, err := s.routeActivation(ctx, w, r); handled {
		return err
	}
	if handled, err := s.routeNodesRegistry(ctx, w, r); handled {
		return err
	}
	if handled, err := s.routeCredentialsRegistry(ctx, w, r); handled {
		return err
	}
	if handled, err := s.routeSessions(ctx, w, r); handled {
		return err
	}
	path := r.URL.Path
	switch {
	case path == "/v1/replica/status" && r.Method == "GET":
		writeJSON(w, 200, s.ReplicaStatus())
		return nil
	case path == "/v1/cluster/leadership" && r.Method == "GET":
		view, err := s.Leadership(ctx)
		if err != nil {
			return err
		}
		writeJSON(w, 200, view)
		return nil
	case path == "/v1/stages" && r.Method == "POST":
		var in struct {
			Stage        Stage  `json:"stage"`
			ExpectedHead uint64 `json:"expectedHead"`
			OwnerToken   string `json:"ownerToken"`
		}
		if err := s.decode(w, r, &in); err != nil {
			return err
		}
		if in.ExpectedHead > MaxSafeInteger {
			return conflict("expectedHead exceeds JS safe integer range")
		}
		receipt, err := s.Commit(ctx, in.Stage, in.ExpectedHead, in.OwnerToken)
		if err != nil {
			return err
		}
		writeJSON(w, 200, map[string]any{"receipt": receipt})
		return nil
	case path == "/v1/compaction" && r.Method == "POST":
		var in struct {
			SessionIDs      []string `json:"sessionIds,omitempty"`
			MinRetainedTerm uint64   `json:"minRetainedTerm,omitempty"`
			OwnerToken      string   `json:"ownerToken"`
		}
		if err := s.decode(w, r, &in); err != nil {
			return err
		}
		if in.MinRetainedTerm > MaxSafeInteger {
			return conflict("minRetainedTerm exceeds JS safe integer range")
		}
		res, err := s.CompactHistory(ctx, CompactRequest{
			SessionIDs:      in.SessionIDs,
			MinRetainedTerm: in.MinRetainedTerm,
		}, in.OwnerToken)
		if err != nil {
			return err
		}
		writeJSON(w, 200, res)
		return nil
	case strings.HasPrefix(path, "/v1/stages/") && r.Method == "GET":
		if err := s.barrier(ctx); err != nil {
			return err
		}
		token := r.Header.Get("x-stage-owner-token")
		id := strings.TrimPrefix(path, "/v1/stages/")
		s.fsm.mu.RLock()
		if err := s.checkLeaderReadLocked(); err != nil {
			s.fsm.mu.RUnlock()
			return err
		}
		if token != "" && !s.fsm.validExecutionTokenLocked(token) {
			s.fsm.mu.RUnlock()
			return conflict("stale owner token")
		}
		stage, ok := s.fsm.data.Stages[id]
		if ok {
			stage = cloneCommittedStage(stage)
		}
		s.fsm.mu.RUnlock()
		if !ok {
			return os.ErrNotExist
		}
		writeJSON(w, 200, stage)
		return nil
	}
	return os.ErrNotExist
}

func (s *Service) routeNodesRegistry(ctx context.Context, w http.ResponseWriter, r *http.Request) (bool, error) {
	path := r.URL.Path
	switch {
	case path == "/v1/nodes-registry" && r.Method == "GET":
		view, err := s.NodesRegistry(ctx)
		if err != nil {
			return true, err
		}
		writeJSON(w, 200, view)
		return true, nil
	case path == "/v1/nodes-registry/upsert" && r.Method == "POST":
		var in struct {
			Node              ReplicatedNode `json:"node"`
			PreserveApproval  bool           `json:"preserveApproval,omitempty"`
			RequireTokenMatch bool           `json:"requireTokenMatch,omitempty"`
			OwnerToken        string         `json:"ownerToken"`
		}
		if err := s.decode(w, r, &in); err != nil {
			return true, err
		}
		view, err := s.UpsertNode(ctx, NodeUpsertRequest{
			Node:              in.Node,
			PreserveApproval:  in.PreserveApproval,
			RequireTokenMatch: in.RequireTokenMatch,
		}, in.OwnerToken)
		if err != nil {
			return true, err
		}
		writeJSON(w, 200, view)
		return true, nil
	case path == "/v1/nodes-registry/delete" && r.Method == "POST":
		var in struct {
			Name       string `json:"name"`
			OwnerToken string `json:"ownerToken"`
		}
		if err := s.decode(w, r, &in); err != nil {
			return true, err
		}
		view, err := s.DeleteNode(ctx, in.Name, in.OwnerToken)
		if err != nil {
			return true, err
		}
		writeJSON(w, 200, view)
		return true, nil
	case path == "/v1/nodes-registry/invites" && r.Method == "POST":
		var in struct {
			BootstrapInvites []string `json:"bootstrapInvites"`
			OwnerToken       string   `json:"ownerToken"`
		}
		if err := s.decode(w, r, &in); err != nil {
			return true, err
		}
		view, err := s.SetBootstrapInvites(ctx, in.BootstrapInvites, in.OwnerToken)
		if err != nil {
			return true, err
		}
		writeJSON(w, 200, view)
		return true, nil
	case path == "/v1/nodes-registry/import" && r.Method == "POST":
		var in struct {
			Nodes                   []ReplicatedNode `json:"nodes,omitempty"`
			BootstrapInvites        []string         `json:"bootstrapInvites,omitempty"`
			BootstrapInviteExpiries map[string]int64 `json:"bootstrapInviteExpiries,omitempty"`
			BootstrapPort           int              `json:"bootstrapPort,omitempty"`
			OwnerToken              string           `json:"ownerToken"`
		}
		if err := s.decode(w, r, &in); err != nil {
			return true, err
		}
		view, err := s.ImportNodesIfEmpty(ctx, NodesImportRequest{
			Nodes:                   in.Nodes,
			BootstrapInvites:        in.BootstrapInvites,
			BootstrapInviteExpiries: in.BootstrapInviteExpiries,
			BootstrapPort:           in.BootstrapPort,
		}, in.OwnerToken)
		if err != nil {
			return true, err
		}
		writeJSON(w, 200, view)
		return true, nil
	case path == "/v1/nodes-registry/replace" && r.Method == "POST":
		var in struct {
			ExpectedNodesVersion    uint64           `json:"expectedNodesVersion"`
			Nodes                   []ReplicatedNode `json:"nodes"`
			BootstrapInvites        []string         `json:"bootstrapInvites"`
			BootstrapInviteExpiries map[string]int64 `json:"bootstrapInviteExpiries,omitempty"`
			BootstrapPort           int              `json:"bootstrapPort,omitempty"`
			OwnerToken              string           `json:"ownerToken"`
		}
		if err := s.decode(w, r, &in); err != nil {
			return true, err
		}
		if in.ExpectedNodesVersion > MaxSafeInteger {
			return true, conflict("expectedNodesVersion exceeds JS safe integer range")
		}
		view, err := s.ReplaceNodesRegistry(ctx, ReplaceNodesRegistryRequest{
			ExpectedNodesVersion:    in.ExpectedNodesVersion,
			Nodes:                   in.Nodes,
			BootstrapInvites:        in.BootstrapInvites,
			BootstrapInviteExpiries: in.BootstrapInviteExpiries,
			BootstrapPort:           in.BootstrapPort,
		}, in.OwnerToken)
		if err != nil {
			return true, err
		}
		writeJSON(w, 200, view)
		return true, nil
	}
	return false, nil
}

func (s *Service) routeCredentialsRegistry(ctx context.Context, w http.ResponseWriter, r *http.Request) (bool, error) {
	path := r.URL.Path
	switch {
	case path == "/v1/credentials-registry" && r.Method == "GET":
		view, err := s.CredentialsRegistry(ctx)
		if err != nil {
			return true, err
		}
		writeJSON(w, 200, view)
		return true, nil
	case path == "/v1/credentials-registry/import" && r.Method == "POST":
		var in struct {
			Credentials []EncryptedCredentialRecord `json:"credentials,omitempty"`
			OwnerToken  string                      `json:"ownerToken"`
		}
		if err := s.decode(w, r, &in); err != nil {
			return true, err
		}
		view, err := s.ImportCredentialsIfEmpty(ctx, CredentialsImportRequest{
			Credentials: in.Credentials,
		}, in.OwnerToken)
		if err != nil {
			return true, err
		}
		writeJSON(w, 200, view)
		return true, nil
	case path == "/v1/credentials-registry/upsert" && r.Method == "POST":
		var in struct {
			ExpectedRecordVersion uint64                    `json:"expectedRecordVersion"`
			Record                EncryptedCredentialRecord `json:"record"`
			OwnerToken            string                    `json:"ownerToken"`
		}
		if err := s.decode(w, r, &in); err != nil {
			return true, err
		}
		if in.ExpectedRecordVersion > MaxSafeInteger {
			return true, conflict("expectedRecordVersion exceeds JS safe integer range")
		}
		view, err := s.UpsertCredential(ctx, CredentialUpsertRequest{
			ExpectedRecordVersion: in.ExpectedRecordVersion,
			Record:                in.Record,
		}, in.OwnerToken)
		if err != nil {
			return true, err
		}
		writeJSON(w, 200, view)
		return true, nil
	case path == "/v1/credentials-registry/delete" && r.Method == "POST":
		var in struct {
			ProviderID            string `json:"providerId"`
			ExpectedRecordVersion uint64 `json:"expectedRecordVersion"`
			OwnerToken            string `json:"ownerToken"`
		}
		if err := s.decode(w, r, &in); err != nil {
			return true, err
		}
		if in.ExpectedRecordVersion > MaxSafeInteger {
			return true, conflict("expectedRecordVersion exceeds JS safe integer range")
		}
		view, err := s.DeleteCredential(ctx, CredentialDeleteRequest{
			ProviderID:            in.ProviderID,
			ExpectedRecordVersion: in.ExpectedRecordVersion,
		}, in.OwnerToken)
		if err != nil {
			return true, err
		}
		writeJSON(w, 200, view)
		return true, nil
	}
	return false, nil
}

func (s *Service) routeSessions(ctx context.Context, w http.ResponseWriter, r *http.Request) (bool, error) {
	path := r.URL.Path
	switch {
	case path == "/v1/sessions" && r.Method == "POST":
		var in struct {
			SessionID  string          `json:"sessionId"`
			BranchID   string          `json:"branchId"`
			Config     json.RawMessage `json:"config"`
			OwnerToken string          `json:"ownerToken"`
		}
		if err := s.decode(w, r, &in); err != nil {
			return true, err
		}
		if in.BranchID == "" {
			in.BranchID = "main"
		}
		session, err := s.CreateSession(ctx, Session{in.SessionID, in.BranchID, in.Config}, in.OwnerToken)
		if err != nil {
			return true, err
		}
		writeJSON(w, 200, map[string]any{"session": session})
		return true, nil
	case path == "/v1/sessions" && r.Method == "GET":
		sessions, err := s.Sessions(ctx)
		if err != nil {
			return true, err
		}
		writeJSON(w, 200, map[string]any{"sessions": sessions})
		return true, nil
	case strings.HasPrefix(r.URL.EscapedPath(), "/v1/sessions/") && r.Method == "POST":
		return true, s.routeSessionAction(ctx, w, r)
	case strings.HasPrefix(path, "/v1/sessions/") && r.Method == "GET":
		return true, s.routeSessionRead(ctx, w, r)
	}
	return false, nil
}

func (s *Service) routeSessionAction(ctx context.Context, w http.ResponseWriter, r *http.Request) error {
	parts := strings.Split(strings.TrimPrefix(r.URL.EscapedPath(), "/v1/sessions/"), "/")
	if len(parts) != 2 || parts[0] == "" {
		return os.ErrNotExist
	}
	sid, err := url.PathUnescape(parts[0])
	if err != nil {
		return conflict("invalid URL path")
	}
	switch parts[1] {
	case "delete":
		var in struct {
			BranchID   string `json:"branchId,omitempty"`
			OwnerToken string `json:"ownerToken"`
		}
		if err := s.decode(w, r, &in); err != nil {
			return err
		}
		res, err := s.DeleteSession(ctx, DeleteSessionRequest{SessionID: sid, BranchID: in.BranchID}, in.OwnerToken)
		if err != nil {
			return err
		}
		writeJSON(w, 200, res)
		return nil
	case "compact-context":
		var in struct {
			BranchID       string `json:"branchId,omitempty"`
			ExpectedHead   uint64 `json:"expectedHead"`
			PruneUpToIndex uint64 `json:"pruneUpToIndex"`
			SummaryStage   Stage  `json:"summaryStage"`
			OwnerToken     string `json:"ownerToken"`
		}
		if err := s.decode(w, r, &in); err != nil {
			return err
		}
		if in.ExpectedHead > MaxSafeInteger || in.PruneUpToIndex > MaxSafeInteger {
			return conflict("expectedHead or pruneUpToIndex exceeds JS safe integer range")
		}
		res, err := s.CompactContext(ctx, CompactContextRequest{
			SessionID:      sid,
			BranchID:       in.BranchID,
			ExpectedHead:   in.ExpectedHead,
			PruneUpToIndex: in.PruneUpToIndex,
			SummaryStage:   in.SummaryStage,
		}, in.OwnerToken)
		if err != nil {
			return err
		}
		writeJSON(w, 200, res)
		return nil
	default:
		return os.ErrNotExist
	}
}

func (s *Service) routeSessionRead(ctx context.Context, w http.ResponseWriter, r *http.Request) error {
	parts := strings.Split(strings.TrimPrefix(r.URL.EscapedPath(), "/v1/sessions/"), "/")
	for i := range parts {
		decoded, err := url.PathUnescape(parts[i])
		if err != nil {
			return conflict("invalid URL path")
		}
		parts[i] = decoded
	}
	if len(parts) == 2 && parts[1] == "recovery-view" {
		branchID := r.URL.Query().Get("branchId")
		if branchID == "" {
			branchID = "main"
		}
		view, err := s.Recovery(ctx, parts[0], branchID)
		if err != nil {
			return err
		}
		writeJSON(w, 200, view)
		return nil
	}
	if len(parts) == 4 && parts[1] == "branches" {
		if err := s.barrier(ctx); err != nil {
			return err
		}
		s.fsm.mu.RLock()
		if err := s.checkLeaderReadLocked(); err != nil {
			s.fsm.mu.RUnlock()
			return err
		}
		b := s.fsm.data.Branches[branchKey(parts[0], parts[2])]
		if b == nil {
			b = newBranch()
		}
		var historyView HistoryView
		var queueView QueueView
		var stages []CommittedStage
		switch parts[3] {
		case "history":
			historyView = HistoryView{b.Head, cloneRawSlice(b.History)}
		case "queue":
			queueView = cloneQueueView(b.Queue)
		case "stages":
			stages = make([]CommittedStage, 0, len(b.StageIDs))
			for _, id := range b.StageIDs {
				stages = append(stages, cloneCommittedStage(s.fsm.data.Stages[id]))
			}
		}
		s.fsm.mu.RUnlock()
		switch parts[3] {
		case "history":
			writeJSON(w, 200, historyView)
		case "queue":
			writeJSON(w, 200, queueView)
		case "stages":
			writeJSON(w, 200, map[string]any{"stages": stages})
		default:
			return os.ErrNotExist
		}
		return nil
	}
	return os.ErrNotExist
}
func (s *Service) serveApplied(w http.ResponseWriter, r *http.Request) {
	s.serveAppliedWithHeartbeat(w, r, 10*time.Second)
}
func (s *Service) serveAppliedWithHeartbeat(w http.ResponseWriter, r *http.Request, heartbeatInterval time.Duration) {
	after, err := strconv.ParseUint(defaultString(r.URL.Query().Get("after"), "0"), 10, 64)
	if err != nil || after > MaxSafeInteger {
		writeJSON(w, 400, &ProtocolError{"INVALID_CURSOR", "invalid applied cursor"})
		return
	}
	if _, ok := w.(http.Flusher); !ok {
		writeJSON(w, 500, &ProtocolError{"STREAM_UNAVAILABLE", "HTTP flush unavailable"})
		return
	}
	w.Header().Set("Content-Type", "application/x-ndjson")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(200)
	encoder := json.NewEncoder(w)
	encoder.SetEscapeHTML(false)
	controller := http.NewResponseController(w)
	heartbeat := time.NewTicker(heartbeatInterval)
	defer heartbeat.Stop()
	send := func(event AppliedEvent) bool {
		_ = controller.SetWriteDeadline(time.Now().Add(15 * time.Second))
		if err := encoder.Encode(event); err != nil {
			return false
		}
		return controller.Flush() == nil
	}
	sentInitial := false
	for {
		s.fsm.mu.RLock()
		d := &s.fsm.data
		notify := s.fsm.notify
		lastEventIndex := d.LastEventIndex
		if lastEventIndex == 0 && len(d.Events) > 0 {
			lastEventIndex = d.Events[len(d.Events)-1].Index
		}
		needSnapshot := (after == 0 && !sentInitial) ||
			after > d.Index ||
			(len(d.Events) == 0 && after < lastEventIndex) ||
			(len(d.Events) > 0 && after < d.Events[0].Index)
		var snap state
		var events []AppliedEvent
		if needSnapshot {
			// CoW shallow capture under RLock (O(map-entries)), then immediately unlock
			// before assembling RecoveryViews or encoding JSON (eliminates RLock stalls!).
			snap = s.fsm.shallowStateLocked()
		} else {
			for _, event := range d.Events {
				if event.Index > after {
					events = append(events, event)
				}
			}
		}
		s.fsm.mu.RUnlock()
		if needSnapshot {
			views := make([]RecoveryView, 0, len(snap.Sessions))
			for _, session := range snap.Sessions {
				views = append(views, buildRecoveryViewFromState(&snap, session))
			}
			sort.Slice(views, func(i, j int) bool {
				return branchKey(views[i].SessionID, views[i].BranchID) < branchKey(views[j].SessionID, views[j].BranchID)
			})
			l := snap.Leadership
			l.OwnerToken = ""
			cluster := snap.Cluster
			nodesView := nodesRegistryViewFromState(&snap)
			credsView := credentialsRegistryViewFromState(&snap)
			events = []AppliedEvent{{
				Type:                "snapshot",
				Index:               snap.Index,
				Term:                l.Term,
				Sessions:            views,
				Leadership:          &l,
				Cluster:             &cluster,
				CompactedIndex:      snap.CompactedIndex,
				NodesRegistry:       &nodesView,
				CredentialsRegistry: &credsView,
			}}
		}
		for _, event := range events {
			if !send(event) {
				return
			}
			if event.Type == "snapshot" {
				sentInitial = true
			}
			after = event.Index
		}
		select {
		case <-r.Context().Done():
			return
		case <-s.done:
			return
		case <-notify:
		case <-heartbeat.C:
			_ = controller.SetWriteDeadline(time.Now().Add(15 * time.Second))
			if _, err := io.WriteString(w, "\n"); err != nil {
				return
			}
			if controller.Flush() != nil {
				return
			}
		}
	}
}
func defaultString(s, otherwise string) string {
	if s == "" {
		return otherwise
	}
	return s
}
