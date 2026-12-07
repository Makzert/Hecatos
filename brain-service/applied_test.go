package brainservice

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

type firstFactRecorder struct {
	*httptest.ResponseRecorder
	cancel context.CancelFunc
	once   sync.Once
}

func (w *firstFactRecorder) Flush() {
	w.ResponseRecorder.Flush()
	w.once.Do(w.cancel)
}

func TestPublicAppliedSnapshotIncludesConfigurationWithoutExecutionSecrets(t *testing.T) {
	c := newCluster(t)
	leader, binding := c.leader()
	s := c.nodes[leader]
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	request := httptest.NewRequest("GET", "/v1/applied?after=0", nil).WithContext(ctx)
	writer := &firstFactRecorder{ResponseRecorder: httptest.NewRecorder(), cancel: cancel}
	s.serveApplied(writer, request)
	line, err := bufio.NewReader(writer.Body).ReadBytes('\n')
	if err != nil {
		t.Fatal(err)
	}
	var event AppliedEvent
	if err := json.Unmarshal(line, &event); err != nil {
		t.Fatal(err)
	}
	voters := 0
	for _, member := range event.Cluster.Members {
		if member.Suffrage == "voter" {
			voters++
		}
	}
	if event.Type != "snapshot" || event.Cluster == nil || event.Cluster.CommittedConfigIndex == 0 || voters != 3 || event.Index < event.Cluster.CommittedConfigIndex {
		t.Fatal("public snapshot lost its confirmed configuration cut", string(line))
	}
	if binding.OwnerToken == "" || strings.Contains(string(line), binding.OwnerToken) || event.Leadership == nil || event.Leadership.OwnerToken != "" {
		t.Fatal("applied snapshot exposed a Host execution credential")
	}
}

type countFlushRecorder struct {
	*httptest.ResponseRecorder
	cancel  context.CancelFunc
	target  int
	flushes int
	once    sync.Once
	mu      sync.Mutex
}

func (w *countFlushRecorder) Flush() {
	w.ResponseRecorder.Flush()
	w.mu.Lock()
	w.flushes++
	done := w.flushes >= w.target
	w.mu.Unlock()
	if done {
		w.once.Do(w.cancel)
	}
}

func TestServeAppliedNoDuplicateSnapshotOnIndexZeroHeartbeat(t *testing.T) {
	s := &Service{fsm: NewFSM("test"), done: make(chan struct{})}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	req := httptest.NewRequest("GET", "/v1/applied?after=0", nil).WithContext(ctx)
	writer := &countFlushRecorder{ResponseRecorder: httptest.NewRecorder(), cancel: cancel, target: 3}
	s.serveAppliedWithHeartbeat(writer, req, 15*time.Millisecond)

	lines := strings.Split(strings.TrimSuffix(writer.Body.String(), "\n"), "\n")
	var snapshots int
	var heartbeats int
	for _, line := range lines {
		if line == "" {
			heartbeats++
			continue
		}
		var ev AppliedEvent
		if err := json.Unmarshal([]byte(line), &ev); err != nil {
			t.Fatalf("invalid event JSON %q: %v", line, err)
		}
		if ev.Type != "snapshot" || ev.Index != 0 {
			t.Fatalf("unexpected event: %+v", ev)
		}
		snapshots++
	}
	if snapshots != 1 {
		t.Fatalf("expected exactly 1 snapshot on d.Index==0 across heartbeats, got %d (body=%q)", snapshots, writer.Body.String())
	}
	if heartbeats < 2 {
		t.Fatalf("expected at least 2 heartbeat lines, got %d", heartbeats)
	}
}

func TestServeAppliedEmptyEventsPostRestoreSendsSnapshot(t *testing.T) {
	h := newHarness(t)
	if r := h.apply(command{Type: "create_session", OwnerToken: h.token, Session: &Session{SessionID: "s1", BranchID: "main", Config: raw(map[string]any{"model": "m"})}}); r.Err != nil {
		t.Fatal(r.Err)
	}
	stage := makeStage(t, "st1", "user_message", map[string]any{"text": "hello"}, nil)
	stage.SessionID = "s1"
	stage.ContentHash, _ = StageHash(stage)
	if r := h.commit(stage, 0); r.Err != nil {
		t.Fatal(r.Err)
	}
	// Simulate post-restore snapshot whose retained Events buffer is empty while d.Index > 0.
	h.f.mu.Lock()
	h.f.data.Events = []AppliedEvent{}
	expectedIndex := h.f.data.Index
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
		t.Fatal(err)
	}
	s := &Service{fsm: restored, done: make(chan struct{})}

	for _, tc := range []struct {
		name  string
		after string
	}{
		{"stale_cursor_empty_events", "1"},
		{"ahead_cursor_empty_events", "9999"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer cancel()
			req := httptest.NewRequest("GET", "/v1/applied?after="+tc.after, nil).WithContext(ctx)
			writer := &firstFactRecorder{ResponseRecorder: httptest.NewRecorder(), cancel: cancel}
			s.serveAppliedWithHeartbeat(writer, req, time.Second)
			line, err := bufio.NewReader(writer.Body).ReadBytes('\n')
			if err != nil {
				t.Fatalf("expected snapshot line: %v", err)
			}
			var ev AppliedEvent
			if err := json.Unmarshal(line, &ev); err != nil {
				t.Fatalf("unmarshal snapshot: %v", err)
			}
			if ev.Type != "snapshot" || ev.Index != expectedIndex || len(ev.Sessions) != 1 || ev.Sessions[0].SessionID != "s1" {
				t.Fatalf("unexpected snapshot event: %+v", ev)
			}
		})
	}

	t.Run("exact_cursor_empty_events_waits_without_snapshot", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		req := httptest.NewRequest("GET", "/v1/applied?after="+strings.TrimSpace(string(raw(expectedIndex))), nil).WithContext(ctx)
		writer := &countFlushRecorder{ResponseRecorder: httptest.NewRecorder(), cancel: cancel, target: 2}
		s.serveAppliedWithHeartbeat(writer, req, 15*time.Millisecond)
		if strings.TrimSpace(writer.Body.String()) != "" {
			t.Fatalf("expected only heartbeats when cursor matches d.Index with empty events, got %q", writer.Body.String())
		}
	})
}
