package brainservice

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math/rand"
	"net"
	"net/http"
	"reflect"
	"runtime"
	"strings"
	"testing"
	"time"
)

type testCluster struct {
	t             *testing.T
	cfg           []Config
	nodes         []*Service
	servers       []*http.Server
	httpListeners []net.Listener
}

func freeAddress(t *testing.T) string {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	address := l.Addr().String()
	_ = l.Close()
	return address
}
func newCluster(t *testing.T) *testCluster {
	t.Helper()
	c := &testCluster{t: t, nodes: make([]*Service, 3), cfg: make([]Config, 3), servers: make([]*http.Server, 3), httpListeners: make([]net.Listener, 3)}
	peers := []Peer{}
	for i := 0; i < 3; i++ {
		listener, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		c.httpListeners[i] = listener
		peers = append(peers, Peer{ID: fmt.Sprintf("n%d", i), RaftAddress: freeAddress(t), HTTPURL: "http://" + listener.Addr().String()})
	}
	for i := 0; i < 3; i++ {
		mode := "join"
		if i == 0 {
			mode = "bootstrap"
		}
		c.cfg[i] = Config{ClusterID: "integration", ReplicaID: peers[i].ID, DataDir: t.TempDir(), RaftAddress: peers[i].RaftAddress, Peers: peers, BearerToken: "test-token", StartupMode: mode, Bootstrap: i == 0, HeartbeatTimeout: 250 * time.Millisecond, ElectionTimeout: 250 * time.Millisecond, LeaderLeaseTimeout: 200 * time.Millisecond, ApplyTimeout: 700 * time.Millisecond}
		c.start(i)
	}
	t.Cleanup(func() {
		for i := range c.nodes {
			c.stop(i)
		}
	})
	return c
}
func (c *testCluster) start(i int) {
	c.t.Helper()
	s, err := Open(c.cfg[i])
	if err != nil {
		c.t.Fatal(err)
	}
	c.nodes[i] = s
	if c.httpListeners[i] == nil {
		c.httpListeners[i], err = net.Listen("tcp", strings.TrimPrefix(c.cfg[i].Peers[i].HTTPURL, "http://"))
		if err != nil {
			c.t.Fatal(err)
		}
	}
	server := &http.Server{Handler: s.Handler(), ReadHeaderTimeout: time.Second}
	c.servers[i] = server
	listener := c.httpListeners[i]
	go func() { _ = server.Serve(listener) }()
}
func (c *testCluster) stop(i int) {
	if c.servers[i] != nil {
		_ = c.servers[i].Close()
		c.servers[i] = nil
		c.httpListeners[i] = nil
	}
	if c.nodes[i] != nil {
		_ = c.nodes[i].Close()
		c.nodes[i] = nil
	}
}
func (c *testCluster) leader() (int, LeadershipView) {
	c.t.Helper()
	deadline := time.Now().Add(8 * time.Second)
	for time.Now().Before(deadline) {
		for i, n := range c.nodes {
			if n == nil {
				continue
			}
			ctx, cancel := context.WithTimeout(context.Background(), time.Second)
			v, err := n.Leadership(ctx)
			cancel()
			if err == nil && v.Ready {
				a, bindErr := n.BindHost(context.Background(), ActivationRequest{ClusterID: v.ClusterID, ReplicaID: v.ReplicaID, HostInstanceID: fmt.Sprintf("test-%s-%d", v.ReplicaID, v.Term), BindNonce: strings.Repeat("test", 16), LeadershipIndex: v.Index, Term: v.Term})
				if bindErr != nil {
					continue
				}
				v.OwnerToken = a.OwnerToken
				return i, v
			}
		}
		time.Sleep(25 * time.Millisecond)
	}
	c.t.Fatal("no ready majority leader")
	return -1, LeadershipView{}
}
func TestThreeReplicaPersistenceElectionAndSnapshot(t *testing.T) {
	c := newCluster(t)
	i, l := c.leader()
	ctx := context.Background()
	s, err := c.nodes[i].CreateSession(ctx, Session{"s", "main", raw(map[string]any{"model": "pinned"})}, l.OwnerToken)
	if err != nil || s.SessionID != "s" {
		t.Fatal("session", err)
	}
	stage := makeStage(t, "accepted", "user_message", map[string]any{"text": "hello"}, map[string]any{"role": "user", "content": "hello"})
	receipt, err := c.nodes[i].Commit(ctx, stage, 0, l.OwnerToken)
	if err != nil {
		t.Fatal(err)
	}
	if receipt.Term != l.Term || receipt.Index <= l.Index {
		t.Fatal("receipt does not use real term/index")
	}
	if err = c.nodes[i].Snapshot(ctx); err != nil {
		t.Fatal(err)
	}
	oldLeader := i
	c.stop(i)
	i, l2 := c.leader()
	if l2.Term <= l.Term || l2.OwnerToken == l.OwnerToken {
		t.Fatal("leadership capability not renewed")
	}
	if _, err = c.nodes[i].Commit(ctx, stage, 0, l.OwnerToken); err == nil {
		t.Fatal("stale host accepted")
	}
	again, err := c.nodes[i].Commit(ctx, stage, 0, l2.OwnerToken)
	if err != nil || again != receipt {
		t.Fatal("original receipt changed across failover", again, receipt, err)
	}
	second := makeStage(t, "second", "assistant_message", map[string]any{"role": "assistant", "content": "answer"}, map[string]any{"role": "assistant", "content": "answer"})
	if _, err = c.nodes[i].Commit(ctx, second, receipt.Head, l2.OwnerToken); err != nil {
		t.Fatal(err)
	}
	c.cfg[oldLeader].StartupMode = "resume"
	c.start(oldLeader)
	for j := range c.nodes {
		c.stop(j)
		c.cfg[j].StartupMode = "resume"
	}
	for j := range c.nodes {
		c.start(j)
	}
	i, l3 := c.leader()
	view, err := c.nodes[i].Recovery(ctx, "s", "main")
	if err != nil || len(view.Stages) != 2 || len(view.History.Entries) != 2 || string(view.Config) != `{"model":"pinned"}` {
		t.Fatal("durable recovery failed", view, err)
	}
	if l3.Term <= l2.Term {
		t.Fatal("restart term did not advance")
	}
	again, err = c.nodes[i].Commit(ctx, stage, 0, l3.OwnerToken)
	if err != nil || again != receipt {
		t.Fatal("receipt lost after all-replica restart", err)
	}
}
func TestMinorityCannotAcknowledge(t *testing.T) {
	c := newCluster(t)
	leader, l := c.leader()
	for i := range c.nodes {
		if i != leader {
			c.stop(i)
		}
	}
	stage := makeStage(t, "minority", "user_message", map[string]any{"text": "must not be acknowledged"}, nil)
	ctx, cancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
	defer cancel()
	if _, err := c.nodes[leader].Commit(ctx, stage, 0, l.OwnerToken); err == nil {
		t.Fatal("minority acknowledged a new command")
	}
	c.nodes[leader].fsm.mu.RLock()
	_, ok := c.nodes[leader].fsm.data.Stages[stage.StageID]
	c.nodes[leader].fsm.mu.RUnlock()
	if ok {
		t.Fatal("minority applied uncommitted stage")
	}
}
func request(t *testing.T, url, method string, body any, token string) (int, json.RawMessage) {
	t.Helper()
	var reader *bytes.Reader
	if body == nil {
		reader = bytes.NewReader(nil)
	} else {
		reader = bytes.NewReader(raw(body))
	}
	r, err := http.NewRequest(method, url, reader)
	if err != nil {
		t.Fatal(err)
	}
	r.Header.Set("Authorization", "Bearer "+token)
	client := &http.Client{Timeout: 3 * time.Second}
	response, err := client.Do(r)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	var out json.RawMessage
	if err = json.NewDecoder(response.Body).Decode(&out); err != nil {
		t.Fatal(err)
	}
	return response.StatusCode, out
}
func TestHTTPContractAuthAndFollowerAppliedView(t *testing.T) {
	c := newCluster(t)
	i, l := c.leader()
	base := c.cfg[i].Peers[i].HTTPURL
	status, _ := request(t, base+"/v1/cluster/leadership", "GET", nil, "wrong")
	if status != 401 {
		t.Fatal("unauthenticated access", status)
	}
	stage := makeStage(t, "http-stage", "user_message", map[string]any{"text": "hi"}, map[string]any{"role": "user", "content": "hi"})
	status, body := request(t, base+"/v1/stages", "POST", map[string]any{"stage": stage, "expectedHead": 0, "ownerToken": l.OwnerToken}, "test-token")
	if status != 200 {
		t.Fatal("commit HTTP", status, string(body))
	}
	var response struct {
		Receipt Receipt `json:"receipt"`
	}
	_ = json.Unmarshal(body, &response)
	for _, path := range []string{"/v1/sessions", "/v1/sessions/s/recovery-view", "/v1/sessions/s/branches/main/history", "/v1/sessions/s/branches/main/stages", "/v1/sessions/s/branches/main/queue"} {
		status, body = request(t, base+path, "GET", nil, "test-token")
		if status != 200 {
			t.Fatal(path, status, string(body))
		}
	}
	follower := (i + 1) % 3
	fbase := c.cfg[follower].Peers[follower].HTTPURL
	status, body = request(t, fbase+"/v1/cluster/leadership", "GET", nil, "test-token")
	if status != 200 || strings.Contains(string(body), "ownerToken") {
		t.Fatal("follower exposed execution capability", string(body))
	}
	status, _ = request(t, fbase+"/v1/stages", "POST", map[string]any{"stage": stage, "expectedHead": 0, "ownerToken": l.OwnerToken}, "test-token")
	if status != 503 {
		t.Fatal("follower accepted or transparently proxied stage", status)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, "GET", fbase+"/v1/applied?after=0", nil)
	req.Header.Set("Authorization", "Bearer test-token")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	line, err := bufio.NewReader(resp.Body).ReadBytes('\n')
	if err != nil {
		t.Fatal(err)
	}
	var event AppliedEvent
	if err = json.Unmarshal(line, &event); err != nil || event.Type != "snapshot" {
		t.Fatal("applied snapshot", string(line), err)
	}
	if event.Leadership != nil && event.Leadership.OwnerToken != "" {
		t.Fatal("follower stream exposed execution capability")
	}
}

func waitSingleLeader(t *testing.T, s *Service, timeout time.Duration) LeadershipView {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
		v, err := s.Leadership(ctx)
		cancel()
		if err == nil && v.Ready {
			a, err := s.BindHost(context.Background(), ActivationRequest{
				ClusterID:       v.ClusterID,
				ReplicaID:       v.ReplicaID,
				HostInstanceID:  fmt.Sprintf("single-%d-%d", v.Term, time.Now().UnixNano()),
				BindNonce:       strings.Repeat("single", 10),
				LeadershipIndex: v.Index,
				Term:            v.Term,
			})
			if err == nil {
				v.OwnerToken = a.OwnerToken
				return v
			}
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatalf("single-node leader not ready within %v", timeout)
	return LeadershipView{}
}

func TestSingleNodeEphemeralPortRestartAndFastElection(t *testing.T) {
	// Reject :0 outside single-node mode.
	if _, err := Open(Config{
		ClusterID:   "bad",
		ReplicaID:   "n1",
		DataDir:     t.TempDir(),
		RaftAddress: "127.0.0.1:0",
		BearerToken: "tok",
		StartupMode: "bootstrap",
		Peers: []Peer{
			{ID: "n1", RaftAddress: "127.0.0.1:0", HTTPURL: "http://127.0.0.1:18891"},
			{ID: "n2", RaftAddress: "127.0.0.1:18892", HTTPURL: "http://127.0.0.1:18893"},
		},
	}); err == nil {
		t.Fatal("expected :0 raftAddress to be rejected in multi-node mode")
	}

	dataDir := t.TempDir()
	makeCfg := func() Config {
		return Config{
			ClusterID:       "hecatos-local",
			ReplicaID:       "local-1",
			DataDir:         dataDir,
			RaftAddress:     "127.0.0.1:0",
			BearerToken:     "ephemeral-token",
			StartupMode:     "bootstrap",
			AllowSingleNode: true,
			Peers:           []Peer{{ID: "local-1", RaftAddress: "127.0.0.1:0", HTTPURL: "http://127.0.0.1:18890"}},
		}
	}

	start1 := time.Now()
	s1, err := Open(makeCfg())
	if err != nil {
		t.Fatal(err)
	}
	addr1 := s1.RaftAddress()
	_, port1, err := net.SplitHostPort(addr1)
	if err != nil || port1 == "" || port1 == "0" {
		_ = s1.Close()
		t.Fatalf("expected non-zero bound raft port, got %q (%v)", addr1, err)
	}
	l1 := waitSingleLeader(t, s1, 3*time.Second)
	if elapsed := time.Since(start1); elapsed > 2*time.Second {
		_ = s1.Close()
		t.Fatalf("single-node election took too long: %v", elapsed)
	}
	stage1 := makeStage(t, "ephemeral-1", "user_message", map[string]any{"text": "first"}, map[string]any{"role": "user", "content": "first"})
	r1, err := s1.Commit(context.Background(), stage1, 0, l1.OwnerToken)
	if err != nil {
		_ = s1.Close()
		t.Fatal(err)
	}
	if err := s1.Close(); err != nil {
		t.Fatal(err)
	}

	// Restart on the same DataDir with a fresh :0 ephemeral port.
	start2 := time.Now()
	s2, err := Open(makeCfg())
	if err != nil {
		t.Fatal(err)
	}
	defer s2.Close()
	addr2 := s2.RaftAddress()
	_, port2, err := net.SplitHostPort(addr2)
	if err != nil || port2 == "" || port2 == "0" {
		t.Fatalf("expected non-zero bound raft port on restart, got %q (%v)", addr2, err)
	}
	l2 := waitSingleLeader(t, s2, 3*time.Second)
	if elapsed := time.Since(start2); elapsed > 2*time.Second {
		t.Fatalf("single-node restart election took too long: %v", elapsed)
	}
	stage2 := makeStage(t, "ephemeral-2", "assistant_message", map[string]any{"role": "assistant", "content": "second"}, map[string]any{"role": "assistant", "content": "second"})
	if _, err := s2.Commit(context.Background(), stage2, r1.Head, l2.OwnerToken); err != nil {
		t.Fatalf("commit after restart failed: %v", err)
	}
	view, err := s2.Recovery(context.Background(), "s", "main")
	if err != nil || len(view.Stages) != 2 {
		t.Fatalf("expected 2 stages after restart, got %+v (%v)", view.Stages, err)
	}
}

func TestFSMRandomizedCallLifecycleAndServiceCloseGoroutines(t *testing.T) {
	// Part 1: deterministic-seed randomized FSM property test.
	rng := rand.New(rand.NewSource(20261204))
	h := newHarness(t)
	toolIDs := []string{"tc-1", "tc-2", "tc-3"}
	type callRecord struct {
		toolID     string
		instanceID string
		requested  bool
		terminal   bool
	}
	var instances []*callRecord
	var committed []struct {
		stage   Stage
		receipt Receipt
	}
	var head uint64
	seqCounter := uint64(0)
	stageNum := 0
	nextID := func(prefix string) string {
		stageNum++
		return fmt.Sprintf("%s-%d", prefix, stageNum)
	}

	for step := 0; step < 200; step++ {
		action := rng.Intn(7)
		switch action {
		case 0: // assistant_message declaring 1-2 tool calls
			id := nextID("asst")
			t1 := toolIDs[rng.Intn(len(toolIDs))]
			parts := []any{map[string]any{"type": "toolCall", "id": t1}}
			declared := []string{t1}
			if rng.Intn(2) == 0 {
				t2 := toolIDs[rng.Intn(len(toolIDs))]
				if t2 != t1 {
					parts = append(parts, map[string]any{"type": "toolCall", "id": t2})
					declared = append(declared, t2)
				}
			}
			st := makeStage(t, id, "assistant_message", map[string]any{"role": "assistant", "content": parts}, nil)
			r := h.commit(st, head)
			if r.Err != nil {
				t.Fatalf("step %d assistant_message failed: %v", step, r.Err)
			}
			head = r.Receipt.Head
			committed = append(committed, struct {
				stage   Stage
				receipt Receipt
			}{st, *r.Receipt})
			for _, tc := range declared {
				instID := fmt.Sprintf(`["call",%q,%q]`, id, tc)
				instances = append(instances, &callRecord{toolID: tc, instanceID: instID})
			}
		case 1: // tool_call (potentially out-of-order / late after request or result)
			if len(instances) == 0 {
				continue
			}
			rec := instances[rng.Intn(len(instances))]
			payload := map[string]any{"toolCallId": rec.toolID}
			if rng.Intn(2) == 0 {
				payload["callInstanceId"] = rec.instanceID
			}
			st := makeStage(t, nextID("tc"), "tool_call", payload, nil)
			if r := h.commit(st, head); r.Err == nil {
				head = r.Receipt.Head
				committed = append(committed, struct {
					stage   Stage
					receipt Receipt
				}{st, *r.Receipt})
			}
		case 2, 3: // node_request with journal slot
			if len(instances) == 0 {
				continue
			}
			rec := instances[rng.Intn(len(instances))]
			seqCounter++
			st := makeStage(t, nextID("req"), "node_request", map[string]any{
				"toolCallId":     rec.toolID,
				"callInstanceId": rec.instanceID,
				"node":           "node-1",
				"journalEpoch":   "ep-1",
				"serializedBody": string(raw(map[string]any{"commandId": fmt.Sprintf("cmd-%d", seqCounter), "streamId": "st-1", "commandSeq": seqCounter})),
			}, nil)
			r := h.commit(st, head)
			if rec.terminal && r.Err == nil {
				t.Fatalf("step %d: terminal instance %s accepted new node_request", step, rec.instanceID)
			}
			if r.Err == nil {
				rec.requested = true
				head = r.Receipt.Head
				committed = append(committed, struct {
					stage   Stage
					receipt Receipt
				}{st, *r.Receipt})
			}
		case 4: // normal tool_result
			if len(instances) == 0 {
				continue
			}
			rec := instances[rng.Intn(len(instances))]
			st := makeStage(t, nextID("res"), "tool_result", map[string]any{
				"toolCallId":     rec.toolID,
				"callInstanceId": rec.instanceID,
			}, nil)
			if r := h.commit(st, head); r.Err == nil {
				rec.terminal = true
				head = r.Receipt.Head
				committed = append(committed, struct {
					stage   Stage
					receipt Receipt
				}{st, *r.Receipt})
			}
		case 5: // beforeDispatchCancel
			if len(instances) == 0 {
				continue
			}
			rec := instances[rng.Intn(len(instances))]
			st := makeStage(t, nextID("cancel"), "tool_result", map[string]any{
				"toolCallId":     rec.toolID,
				"callInstanceId": rec.instanceID,
				"details":        map[string]any{"operationRef": "op", "decision": "cancel", "dispatchState": "not_dispatched"},
			}, nil)
			r := h.commit(st, head)
			if (rec.requested || rec.terminal) && r.Err == nil {
				t.Fatalf("step %d: instance %s (requested=%v terminal=%v) accepted beforeDispatchCancel", step, rec.instanceID, rec.requested, rec.terminal)
			}
			if !rec.requested && !rec.terminal && r.Err != nil {
				t.Fatalf("step %d: clean instance %s rejected valid beforeDispatchCancel: %v", step, rec.instanceID, r.Err)
			}
			if r.Err == nil {
				rec.terminal = true
				head = r.Receipt.Head
				committed = append(committed, struct {
					stage   Stage
					receipt Receipt
				}{st, *r.Receipt})
			}
		case 6: // duplicate retry of an already-committed stage
			if len(committed) == 0 {
				continue
			}
			prev := committed[rng.Intn(len(committed))]
			r := h.commit(prev.stage, 0)
			if r.Err != nil || !reflect.DeepEqual(*r.Receipt, prev.receipt) {
				t.Fatalf("step %d: duplicate stage retry altered receipt: got (%+v, %v) want %+v", step, r.Receipt, r.Err, prev.receipt)
			}
		}
	}

	// Complete all remaining open instances and verify terminal immutability + zero slot leaks.
	for _, rec := range instances {
		if !rec.terminal {
			st := makeStage(t, nextID("finish"), "tool_result", map[string]any{
				"toolCallId":     rec.toolID,
				"callInstanceId": rec.instanceID,
			}, nil)
			r := h.commit(st, head)
			if r.Err != nil {
				t.Fatalf("failed to terminate %s: %v", rec.instanceID, r.Err)
			}
			rec.terminal = true
			head = r.Receipt.Head
		}
		// Terminal immutability probe: neither node_request nor beforeDispatchCancel may pass.
		seqCounter++
		lateReq := makeStage(t, nextID("late-req"), "node_request", map[string]any{
			"toolCallId":     rec.toolID,
			"callInstanceId": rec.instanceID,
			"node":           "node-1",
			"journalEpoch":   "ep-1",
			"serializedBody": string(raw(map[string]any{"commandId": fmt.Sprintf("late-%d", seqCounter), "streamId": "st-1", "commandSeq": seqCounter})),
		}, nil)
		if r := h.commit(lateReq, head); r.Err == nil {
			t.Fatalf("terminal instance %s accepted late node_request", rec.instanceID)
		}
		lateCancel := makeStage(t, nextID("late-cancel"), "tool_result", map[string]any{
			"toolCallId":     rec.toolID,
			"callInstanceId": rec.instanceID,
			"details":        map[string]any{"operationRef": "op", "decision": "cancel", "dispatchState": "not_dispatched"},
		}, nil)
		if r := h.commit(lateCancel, head); r.Err == nil {
			t.Fatalf("terminal instance %s accepted late beforeDispatchCancel", rec.instanceID)
		}
	}
	if len(h.f.slotIndex.active) != 0 {
		t.Fatalf("leaked active command slots after all calls terminated: %+v", h.f.slotIndex.active)
	}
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
	if len(restored.slotIndex.active) != 0 {
		t.Fatalf("leaked active command slots after snapshot restore: %+v", restored.slotIndex.active)
	}

	// Part 2: verify no leaked goroutines after Service.Close().
	if tr, ok := http.DefaultTransport.(*http.Transport); ok {
		tr.CloseIdleConnections()
	}
	runtime.GC()
	time.Sleep(50 * time.Millisecond)
	baseline := runtime.NumGoroutine()

	s, err := Open(Config{
		ClusterID:       "leak-check",
		ReplicaID:       "local-1",
		DataDir:         t.TempDir(),
		RaftAddress:     "127.0.0.1:0",
		BearerToken:     "leak-token",
		StartupMode:     "bootstrap",
		AllowSingleNode: true,
		Peers:           []Peer{{ID: "local-1", RaftAddress: "127.0.0.1:0", HTTPURL: "http://127.0.0.1:18890"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	l := waitSingleLeader(t, s, 3*time.Second)
	st := makeStage(t, "leak-stage", "user_message", map[string]any{"text": "hi"}, nil)
	if _, err := s.Commit(context.Background(), st, 0, l.OwnerToken); err != nil {
		_ = s.Close()
		t.Fatal(err)
	}
	// Exercise waitFuture with an already-cancelled context before closing.
	cancelledCtx, cancel := context.WithCancel(context.Background())
	cancel()
	_, _ = s.Leadership(cancelledCtx)

	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		runtime.GC()
		if runtime.NumGoroutine() <= baseline {
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("goroutine leak after Service.Close(): baseline=%d after=%d", baseline, runtime.NumGoroutine())
}

func TestFastBarrierAvoidsIdleLogAppendsAndPreservesMultiNodeReadBarrier(t *testing.T) {
	// 1. Single-voter node: Leadership, Sessions, and Recovery take the zero-write fast path when FSM is caught up.
	single, err := Open(Config{
		ClusterID:       "fast-barrier-single",
		ReplicaID:       "local-1",
		DataDir:         t.TempDir(),
		RaftAddress:     "127.0.0.1:0",
		BearerToken:     "fast-token",
		StartupMode:     "bootstrap",
		AllowSingleNode: true,
		Peers:           []Peer{{ID: "local-1", RaftAddress: "127.0.0.1:0", HTTPURL: "http://127.0.0.1:18890"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer single.Close()
	l := waitSingleLeader(t, single, 3*time.Second)
	if _, err := single.CreateSession(context.Background(), Session{SessionID: "s1", BranchID: "main", Config: raw(map[string]any{})}, l.OwnerToken); err != nil {
		t.Fatal(err)
	}
	if _, err := single.Leadership(context.Background()); err != nil {
		t.Fatal(err)
	}
	idleIdx := single.raft.LastIndex()
	for i := 0; i < 8; i++ {
		view, err := single.Leadership(context.Background())
		if err != nil || !view.Ready {
			t.Fatalf("idle single-node Leadership round %d failed: view=%+v err=%v", i, view, err)
		}
		if _, err := single.Sessions(context.Background()); err != nil {
			t.Fatalf("idle single-node Sessions round %d failed: %v", i, err)
		}
		if _, err := single.Recovery(context.Background(), "s1", "main"); err != nil {
			t.Fatalf("idle single-node Recovery round %d failed: %v", i, err)
		}
	}
	if after := single.raft.LastIndex(); after != idleIdx {
		t.Fatalf("single-node idle reads/polls appended Raft entries: %d -> %d", idleIdx, after)
	}

	// 2. Committed-but-unapplied slow-path trigger (without holding fsm.mu):
	// Directly append a Raft Barrier so CommitIndex > max(fsm.data.Index, lastBarrierIndex).
	if err := single.raft.Barrier(time.Second).Error(); err != nil {
		t.Fatal(err)
	}
	afterDirectBarrier := single.raft.LastIndex()
	if afterDirectBarrier <= idleIdx {
		t.Fatalf("expected direct raft.Barrier to advance LastIndex: %d -> %d", idleIdx, afterDirectBarrier)
	}
	// First Leadership() must see drainedIdx < commitIdx, execute slow-path Barrier (+1 log), and cache lastBarrierIndex.
	if view, err := single.Leadership(context.Background()); err != nil || !view.Ready {
		t.Fatalf("slow-path Leadership failed: view=%+v err=%v", view, err)
	}
	afterSlowPath := single.raft.LastIndex()
	if afterSlowPath != afterDirectBarrier+1 {
		t.Fatalf("expected fastBarrier slow-path to append exactly 1 LogBarrier: %d -> %d", afterDirectBarrier, afterSlowPath)
	}
	// Subsequent Leadership() polls must stay on the fast path with zero additional Raft log entries.
	for i := 0; i < 5; i++ {
		if view, err := single.Leadership(context.Background()); err != nil || !view.Ready {
			t.Fatalf("post-slow-path Leadership round %d failed: view=%+v err=%v", i, view, err)
		}
	}
	if after := single.raft.LastIndex(); after != afterSlowPath {
		t.Fatalf("post-slow-path idle Leadership appended Raft entries: %d -> %d", afterSlowPath, after)
	}

	// 3. Multi-voter cluster: idle Leadership() polls append zero Raft logs, while authoritative reads
	// (Sessions/Recovery) preserve strict multi-node raft.Barrier() linearizability.
	c := newCluster(t)
	leaderIdx, auth := c.leader()
	leader := c.nodes[leaderIdx]
	if _, err := leader.CreateSession(context.Background(), Session{SessionID: "m1", BranchID: "main", Config: raw(map[string]any{})}, auth.OwnerToken); err != nil {
		t.Fatal(err)
	}
	if _, err := leader.Leadership(context.Background()); err != nil {
		t.Fatal(err)
	}
	multiIdleIdx := leader.raft.LastIndex()
	for i := 0; i < 8; i++ {
		view, err := leader.Leadership(context.Background())
		if err != nil || !view.Ready {
			t.Fatalf("multi-node Leadership round %d failed: view=%+v err=%v", i, view, err)
		}
	}
	if after := leader.raft.LastIndex(); after != multiIdleIdx {
		t.Fatalf("multi-node idle Leadership polls appended Raft entries: %d -> %d", multiIdleIdx, after)
	}
	// Authoritative multi-node read must still run strict raft.Barrier().
	if _, err := leader.Sessions(context.Background()); err != nil {
		t.Fatal(err)
	}
	if afterRead := leader.raft.LastIndex(); afterRead <= multiIdleIdx {
		t.Fatalf("expected multi-node authoritative Sessions read to run strict Barrier: %d -> %d", multiIdleIdx, afterRead)
	}
}
