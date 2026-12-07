package brainservice

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"
)

func newStableThreeNodeCluster(t *testing.T) *testCluster {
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
		c.cfg[i] = Config{
			ClusterID:          "integration",
			ReplicaID:          peers[i].ID,
			DataDir:            t.TempDir(),
			RaftAddress:        peers[i].RaftAddress,
			Peers:              peers,
			BearerToken:        "test-token",
			StartupMode:        mode,
			Bootstrap:          i == 0,
			HeartbeatTimeout:   500 * time.Millisecond,
			ElectionTimeout:    500 * time.Millisecond,
			LeaderLeaseTimeout: 300 * time.Millisecond,
			ApplyTimeout:       3 * time.Second,
		}
		c.start(i)
	}
	t.Cleanup(func() {
		for i := range c.nodes {
			c.stop(i)
		}
	})
	return c
}

func httpJSONRequest(t *testing.T, method, endpoint string, body any) (*http.Response, []byte) {
	t.Helper()
	var reader io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		reader = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, endpoint, reader)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer test-token")
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	return resp, data
}

func makeSessionStage(t *testing.T, sid, id, kind string, payload, delta any) Stage {
	t.Helper()
	s := Stage{
		SchemaVersion: 1,
		StageID:       id,
		SessionID:     sid,
		BranchID:      "main",
		Kind:          kind,
		Payload:       raw(payload),
	}
	if delta != nil {
		s.HistoryDelta = raw(delta)
	}
	h, err := StageHash(s)
	if err != nil {
		t.Fatal(err)
	}
	s.ContentHash = h
	return s
}

func TestAMinusLockFreeAppliedSnapshotAndConcurrentWritesRace(t *testing.T) {
	c := newStableThreeNodeCluster(t)
	i, l := c.leader()
	baseURL := c.cfg[i].Peers[i].HTTPURL
	ctx := context.Background()

	// Verify clusterSize and capabilities on /v1/cluster/leadership and /v1/replica/status.
	resp, data := httpJSONRequest(t, "GET", baseURL+"/v1/cluster/leadership", nil)
	if resp.StatusCode != 200 {
		t.Fatalf("GET /v1/cluster/leadership status=%d body=%s", resp.StatusCode, string(data))
	}
	var lv LeadershipView
	if err := json.Unmarshal(data, &lv); err != nil {
		t.Fatal(err)
	}
	if lv.ClusterSize != 3 {
		t.Fatalf("expected leadership.clusterSize=3, got %d", lv.ClusterSize)
	}
	resp, data = httpJSONRequest(t, "GET", baseURL+"/v1/replica/status", nil)
	if resp.StatusCode != 200 {
		t.Fatalf("GET /v1/replica/status status=%d body=%s", resp.StatusCode, string(data))
	}
	var rs ReplicaStatusView
	if err := json.Unmarshal(data, &rs); err != nil {
		t.Fatal(err)
	}
	if rs.ClusterSize != 3 {
		t.Fatalf("expected replicaStatus.clusterSize=3, got %d", rs.ClusterSize)
	}
	hasCompactionCap := false
	hasMcpCtrlCompactionCap := false
	hasCredsCap := false
	for _, capName := range rs.Capabilities {
		if capName == ContextCompactionCapability {
			hasCompactionCap = true
		}
		if capName == McpCtrlCompactionCapability {
			hasMcpCtrlCompactionCap = true
		}
		if capName == CredentialsRegistryCapability {
			hasCredsCap = true
		}
	}
	if !hasCompactionCap || !hasMcpCtrlCompactionCap || !hasCredsCap {
		t.Fatalf("missing capabilities: got %v", rs.Capabilities)
	}

	// Create 3 sessions so snapshot assembly exercises multi-session views.
	for sIdx := 0; sIdx < 3; sIdx++ {
		sid := fmt.Sprintf("sess-%d", sIdx)
		if _, err := c.nodes[i].CreateSession(ctx, Session{sid, "main", raw(map[string]any{"model": map[string]any{"provider": "anthropic", "id": "claude"}})}, l.OwnerToken); err != nil {
			t.Fatal(err)
		}
	}

	// Concurrent /v1/applied snapshot & incremental readers racing against writers under -race.
	streamCtx, cancelStream := context.WithCancel(context.Background())
	defer cancelStream()
	var wg sync.WaitGroup
	errCh := make(chan error, 8)
	for rIdx := 0; rIdx < 3; rIdx++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			req, _ := http.NewRequestWithContext(streamCtx, "GET", baseURL+"/v1/applied?after=0", nil)
			req.Header.Set("Authorization", "Bearer test-token")
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				if streamCtx.Err() != nil {
					return
				}
				errCh <- err
				return
			}
			defer resp.Body.Close()
			scanner := bufio.NewScanner(resp.Body)
			scanner.Buffer(make([]byte, 0, 64*1024), 4*1024*1024)
			seen := 0
			for scanner.Scan() {
				line := strings.TrimSpace(scanner.Text())
				if line == "" {
					continue
				}
				var ev AppliedEvent
				if err := json.Unmarshal([]byte(line), &ev); err != nil {
					errCh <- err
					return
				}
				if ev.Leadership != nil && ev.Leadership.OwnerToken != "" {
					errCh <- fmt.Errorf("reader %d observed non-empty OwnerToken in %s", idx, ev.Type)
					return
				}
				for _, sv := range ev.Sessions {
					if sv.Leadership.OwnerToken != "" {
						errCh <- fmt.Errorf("reader %d observed non-empty session OwnerToken", idx)
						return
					}
				}
				seen++
				if seen >= 8 {
					return
				}
			}
		}(rIdx)
	}

	// Concurrent writes: stages + credential upserts.
	var head uint64
	for step := 0; step < 12; step++ {
		st := makeSessionStage(t, "sess-0", fmt.Sprintf("race-st-%d", step), "user_message",
			map[string]any{"text": fmt.Sprintf("msg-%d", step)},
			map[string]any{"role": "user", "content": fmt.Sprintf("msg-%d", step), "timestamp": int64(1000 + step)})
		rec, err := c.nodes[i].Commit(ctx, st, head, l.OwnerToken)
		if err != nil {
			t.Fatal(err)
		}
		head = rec.Head
		_, err = c.nodes[i].UpsertCredential(ctx, CredentialUpsertRequest{
			ExpectedRecordVersion: uint64(step),
			Record: EncryptedCredentialRecord{
				ProviderID: "anthropic",
				KeyID:      "k1",
				NonceB64:   "bm9uY2UxMjM0NTY=",
				CipherB64:  fmt.Sprintf("Y2lwaGVy-%d", step),
				UpdatedAt:  int64(2000 + step),
			},
		}, l.OwnerToken)
		if err != nil {
			t.Fatal(err)
		}
	}

	cancelStream()
	wg.Wait()
	close(errCh)
	for err := range errCh {
		t.Fatal(err)
	}
}

func TestAMinusSessionSummaryAndDeleteSafety(t *testing.T) {
	c := newStableThreeNodeCluster(t)
	i, l := c.leader()
	baseURL := c.cfg[i].Peers[i].HTTPURL
	ctx := context.Background()

	// Create user session + internal runtime/subagent sessions.
	for _, s := range []Session{
		{"user-1", "main", raw(map[string]any{})},
		{"runtime:system", "main", raw(map[string]any{})},
		{"subagent-child", "main", raw(map[string]any{"subagent": map[string]any{"parentSessionId": "user-1", "state": "running", "parentToolCallId": "tc-sub"}})},
	} {
		if _, err := c.nodes[i].CreateSession(ctx, s, l.OwnerToken); err != nil {
			t.Fatal(err)
		}
	}

	// Reject deleting internal & subagent sessions via user delete endpoint.
	for _, forbidden := range []string{"runtime:system", "subagent-child"} {
		resp, _ := httpJSONRequest(t, "POST", baseURL+"/v1/sessions/"+url.PathEscape(forbidden)+"/delete", map[string]any{"ownerToken": l.OwnerToken})
		if resp.StatusCode != 409 {
			t.Fatalf("expected 409 deleting %s, got %d", forbidden, resp.StatusCode)
		}
	}

	// Reject deleting parent while child subagent is non-retired.
	resp, _ := httpJSONRequest(t, "POST", baseURL+"/v1/sessions/user-1/delete", map[string]any{"ownerToken": l.OwnerToken})
	if resp.StatusCode != 409 {
		t.Fatalf("expected 409 deleting parent with active child subagent, got %d", resp.StatusCode)
	}

	// Retire child subagent via set_config.
	retireStage := makeSessionStage(t, "subagent-child", "retire-child", "context_change",
		map[string]any{"action": "set_config", "config": map[string]any{"subagent": map[string]any{"parentSessionId": "user-1", "state": "retired", "parentToolCallId": "tc-sub"}}},
		nil)
	if _, err := c.nodes[i].Commit(ctx, retireStage, 0, l.OwnerToken); err != nil {
		t.Fatal(err)
	}

	// Enqueue input on user-1 -> HasPendingQueue=true -> delete must fail 409.
	qStage := makeSessionStage(t, "user-1", "q-1", "queued_input",
		map[string]any{"lane": "followUp", "message": map[string]any{"role": "user", "content": "queued hello", "timestamp": 100}},
		nil)
	rec, err := c.nodes[i].Commit(ctx, qStage, 0, l.OwnerToken)
	if err != nil {
		t.Fatal(err)
	}
	head := rec.Head

	sessions, err := c.nodes[i].Sessions(ctx)
	if err != nil {
		t.Fatal(err)
	}
	findSummary := func(list []SessionInfo, id string) *SessionSummary {
		for _, item := range list {
			if item.SessionID == id {
				return item.Summary
			}
		}
		return nil
	}
	sum := findSummary(sessions, "user-1")
	if sum == nil || !sum.HasPendingQueue {
		t.Fatalf("expected HasPendingQueue=true, got %+v", sum)
	}
	resp, _ = httpJSONRequest(t, "POST", baseURL+"/v1/sessions/user-1/delete", map[string]any{"ownerToken": l.OwnerToken})
	if resp.StatusCode != 409 {
		t.Fatalf("expected 409 deleting session with pending queue, got %d", resp.StatusCode)
	}

	// Take queue -> NeedsContinuation=true, FirstMessage="queued hello".
	takeStage := makeSessionStage(t, "user-1", "take-1", "queue_take", map[string]any{"lane": "followUp", "itemIds": []string{"q-1"}}, nil)
	rec, err = c.nodes[i].Commit(ctx, takeStage, head, l.OwnerToken)
	if err != nil {
		t.Fatal(err)
	}
	head = rec.Head
	sessions, _ = c.nodes[i].Sessions(ctx)
	sum = findSummary(sessions, "user-1")
	if sum == nil || sum.HasPendingQueue || !sum.NeedsContinuation || sum.FirstMessage != "queued hello" || sum.MessageCount != 1 {
		t.Fatalf("unexpected summary after queue_take: %+v", sum)
	}

	// Commit assistant_message with toolCall -> HasOpenToolCall=true -> delete must fail 409.
	asstTool := makeSessionStage(t, "user-1", "asst-tool", "assistant_message",
		map[string]any{"role": "assistant", "content": []any{map[string]any{"type": "toolCall", "id": "tc-bg", "name": "node_exec", "arguments": map[string]any{}}}},
		map[string]any{"role": "assistant", "content": []any{map[string]any{"type": "toolCall", "id": "tc-bg", "name": "node_exec", "arguments": map[string]any{}}}, "timestamp": 110})
	rec, err = c.nodes[i].Commit(ctx, asstTool, head, l.OwnerToken)
	if err != nil {
		t.Fatal(err)
	}
	head = rec.Head
	sessions, _ = c.nodes[i].Sessions(ctx)
	sum = findSummary(sessions, "user-1")
	if sum == nil || !sum.HasOpenToolCall {
		t.Fatalf("expected HasOpenToolCall=true, got %+v", sum)
	}
	resp, _ = httpJSONRequest(t, "POST", baseURL+"/v1/sessions/user-1/delete", map[string]any{"ownerToken": l.OwnerToken})
	if resp.StatusCode != 409 {
		t.Fatalf("expected 409 deleting session with open tool call, got %d", resp.StatusCode)
	}

	// Close open tool call and acquire a generic retention_hold -> HasActiveHold=true & HasActiveBgWatcher=true -> delete must fail 409.
	bgRes := makeSessionStage(t, "user-1", "bg-res", "tool_result",
		map[string]any{"toolCallId": "tc-bg", "details": map[string]any{"backgrounded": true, "node": "mac-1", "bgId": "bg-1"}},
		map[string]any{"role": "toolResult", "toolCallId": "tc-bg", "content": []any{map[string]any{"type": "text", "text": "running"}}, "timestamp": 120})
	rec, err = c.nodes[i].Commit(ctx, bgRes, head, l.OwnerToken)
	if err != nil {
		t.Fatal(err)
	}
	head = rec.Head
	// Malformed retention_hold payloads must be rejected with 409.
	for _, bad := range []struct {
		id      string
		payload map[string]any
	}{
		{"bad-hold-empty-id", map[string]any{"action": "retention_hold", "holdId": "", "active": true}},
		{"bad-hold-missing-active", map[string]any{"action": "retention_hold", "holdId": "bg:mac-1:bg-1"}},
		{"bad-hold-null-active", map[string]any{"action": "retention_hold", "holdId": "bg:mac-1:bg-1", "active": nil}},
		{"bad-hold-string-active", map[string]any{"action": "retention_hold", "holdId": "bg:mac-1:bg-1", "active": "true"}},
	} {
		badStage := makeSessionStage(t, "user-1", bad.id, "context_change", bad.payload, nil)
		if _, err := c.nodes[i].Commit(ctx, badStage, head, l.OwnerToken); err == nil {
			t.Fatalf("expected 409 conflict for malformed retention_hold %s", bad.id)
		}
	}
	holdAcquire := makeSessionStage(t, "user-1", "hold-acquire", "context_change",
		map[string]any{"action": "retention_hold", "holdId": "bg:mac-1:bg-1", "active": true}, nil)
	rec, err = c.nodes[i].Commit(ctx, holdAcquire, head, l.OwnerToken)
	if err != nil {
		t.Fatal(err)
	}
	head = rec.Head
	sessions, _ = c.nodes[i].Sessions(ctx)
	sum = findSummary(sessions, "user-1")
	if sum == nil || sum.HasOpenToolCall || !sum.HasActiveHold || !sum.HasActiveBgWatcher {
		t.Fatalf("expected HasOpenToolCall=false, HasActiveHold=true, HasActiveBgWatcher=true, got %+v", sum)
	}
	resp, _ = httpJSONRequest(t, "POST", baseURL+"/v1/sessions/user-1/delete", map[string]any{"ownerToken": l.OwnerToken})
	if resp.StatusCode != 409 {
		t.Fatalf("expected 409 deleting session with active retention hold, got %d", resp.StatusCode)
	}

	// Release retention_hold + commit final assistant reply -> clean idle summary.
	holdRelease := makeSessionStage(t, "user-1", "hold-release", "context_change",
		map[string]any{"action": "retention_hold", "holdId": "bg:mac-1:bg-1", "active": false}, nil)
	rec, err = c.nodes[i].Commit(ctx, holdRelease, head, l.OwnerToken)
	if err != nil {
		t.Fatal(err)
	}
	head = rec.Head
	finalAsst := makeSessionStage(t, "user-1", "final-asst", "assistant_message",
		map[string]any{"role": "assistant", "content": []any{map[string]any{"type": "text", "text": "all done"}}},
		map[string]any{"role": "assistant", "content": []any{map[string]any{"type": "text", "text": "all done"}}, "timestamp": 130})
	rec, err = c.nodes[i].Commit(ctx, finalAsst, head, l.OwnerToken)
	if err != nil {
		t.Fatal(err)
	}
	sessions, _ = c.nodes[i].Sessions(ctx)
	sum = findSummary(sessions, "user-1")
	if sum == nil || sum.HasActiveHold || sum.HasActiveBgWatcher || sum.NeedsContinuation || sum.UpdatedAt != 130 {
		t.Fatalf("expected clean idle summary, got %+v", sum)
	}

	// Delete now succeeds!
	resp, data := httpJSONRequest(t, "POST", baseURL+"/v1/sessions/user-1/delete", map[string]any{"ownerToken": l.OwnerToken})
	if resp.StatusCode != 200 {
		t.Fatalf("expected 200 deleting idle user-1, got %d body=%s", resp.StatusCode, string(data))
	}
	var delRes DeleteSessionResult
	if err := json.Unmarshal(data, &delRes); err != nil {
		t.Fatal(err)
	}
	if !delRes.Deleted || delRes.RemovedStages == 0 {
		t.Fatalf("expected Deleted=true and RemovedStages>0, got %+v", delRes)
	}
	// Second delete is idempotent.
	resp, data = httpJSONRequest(t, "POST", baseURL+"/v1/sessions/user-1/delete", map[string]any{"ownerToken": l.OwnerToken})
	if resp.StatusCode != 200 {
		t.Fatalf("expected 200 on second delete, got %d", resp.StatusCode)
	}
	var delRes2 DeleteSessionResult
	_ = json.Unmarshal(data, &delRes2)
	if delRes2.Deleted {
		t.Fatalf("expected second delete Deleted=false, got %+v", delRes2)
	}
}

func TestAMinusCompactContextPhysicalPruneSafetyAndSnapshotRestore(t *testing.T) {
	c := newStableThreeNodeCluster(t)
	i, l := c.leader()
	baseURL := c.cfg[i].Peers[i].HTTPURL
	ctx := context.Background()

	sid := "compact-sess"
	if _, err := c.nodes[i].CreateSession(ctx, Session{sid, "main", raw(map[string]any{"model": map[string]any{"provider": "openai", "id": "gpt-4o"}})}, l.OwnerToken); err != nil {
		t.Fatal(err)
	}
	var head uint64
	commit := func(st Stage) Receipt {
		t.Helper()
		rec, err := c.nodes[i].Commit(ctx, st, head, l.OwnerToken)
		if err != nil {
			t.Fatal(err)
		}
		head = rec.Head
		return rec
	}

	// 1) Context changes in prefix: set_model + set_thinking_level (P0-5).
	commit(makeSessionStage(t, sid, "cfg-model", "context_change",
		map[string]any{"action": "set_model", "model": map[string]any{"provider": "anthropic", "id": "claude-sonnet"}}, nil))
	commit(makeSessionStage(t, sid, "cfg-think", "context_change",
		map[string]any{"action": "set_thinking_level", "thinkingLevel": "high"}, nil))

	// 2) Turn 1 with a completed tool call (including a retired child subagent referencing it).
	commit(makeSessionStage(t, sid, "u1", "user_message", map[string]any{"text": "turn 1"}, map[string]any{"role": "user", "content": "turn 1", "timestamp": 100}))
	asst1 := commit(makeSessionStage(t, sid, "a1", "assistant_message",
		map[string]any{"role": "assistant", "content": []any{map[string]any{"type": "toolCall", "id": "tc-1", "name": "subagent", "arguments": map[string]any{}}}},
		map[string]any{"role": "assistant", "content": []any{map[string]any{"type": "toolCall", "id": "tc-1", "name": "subagent", "arguments": map[string]any{}}}, "timestamp": 110}))
	res1 := commit(makeSessionStage(t, sid, "r1", "tool_result",
		map[string]any{"toolCallId": "tc-1", "details": map[string]any{"ok": true}},
		map[string]any{"role": "toolResult", "toolCallId": "tc-1", "content": []any{map[string]any{"type": "text", "text": "done 1"}}, "timestamp": 120}))
	commit(makeSessionStage(t, sid, "a1-final", "assistant_message",
		map[string]any{"role": "assistant", "content": []any{map[string]any{"type": "text", "text": "reply 1"}}},
		map[string]any{"role": "assistant", "content": []any{map[string]any{"type": "text", "text": "reply 1"}}, "timestamp": 130}))
	cut1 := head

	// Spawn a retired child subagent referencing tc-1 so we verify parent compaction doesn't strand it.
	if _, err := c.nodes[i].CreateSession(ctx, Session{"subagent-done", "main", raw(map[string]any{
		"subagent": map[string]any{"parentSessionId": sid, "parentToolCallId": "tc-1", "state": "retired"},
	})}, l.OwnerToken); err != nil {
		t.Fatal(err)
	}

	// 3) Turn 2 retained tail.
	commit(makeSessionStage(t, sid, "u2", "user_message", map[string]any{"text": "turn 2"}, map[string]any{"role": "user", "content": "turn 2", "timestamp": 200}))
	commit(makeSessionStage(t, sid, "a2", "assistant_message",
		map[string]any{"role": "assistant", "content": []any{map[string]any{"type": "text", "text": "reply 2"}}},
		map[string]any{"role": "assistant", "content": []any{map[string]any{"type": "text", "text": "reply 2"}}, "timestamp": 210}))

	summaryMsg1 := map[string]any{
		"role":       "custom",
		"customType": "context-compaction",
		"content":    "Summary of turn 1",
		"display":    true,
		"timestamp":  220,
	}

	// Reject boundary-crossing cut right after asst1 (before res1)!
	badCrossStage := makeSessionStage(t, sid, "cp-bad-cross", "compaction_checkpoint",
		map[string]any{"pruneUpToIndex": asst1.Index, "summaryMessage": summaryMsg1}, nil)
	resp, _ := httpJSONRequest(t, "POST", baseURL+"/v1/sessions/"+sid+"/compact-context", map[string]any{
		"expectedHead":   head,
		"pruneUpToIndex": asst1.Index,
		"summaryStage":   badCrossStage,
		"ownerToken":     l.OwnerToken,
	})
	if resp.StatusCode != 409 {
		t.Fatalf("expected 409 for boundary-crossing toolCall cut at %d (res1=%d), got %d", asst1.Index, res1.Index, resp.StatusCode)
	}

	// Reject compaction_checkpoint with non-empty historyDelta.
	badDeltaStage := makeSessionStage(t, sid, "cp-bad-delta", "compaction_checkpoint",
		map[string]any{"pruneUpToIndex": cut1, "summaryMessage": summaryMsg1}, summaryMsg1)
	resp, _ = httpJSONRequest(t, "POST", baseURL+"/v1/sessions/"+sid+"/compact-context", map[string]any{
		"expectedHead":   head,
		"pruneUpToIndex": cut1,
		"summaryStage":   badDeltaStage,
		"ownerToken":     l.OwnerToken,
	})
	if resp.StatusCode != 409 {
		t.Fatalf("expected 409 for historyDelta on compaction_checkpoint, got %d", resp.StatusCode)
	}

	// Valid compaction at cut1!
	cp1Stage := makeSessionStage(t, sid, "cp-1", "compaction_checkpoint",
		map[string]any{"pruneUpToIndex": cut1, "summaryMessage": summaryMsg1}, nil)
	resp, data := httpJSONRequest(t, "POST", baseURL+"/v1/sessions/"+sid+"/compact-context", map[string]any{
		"expectedHead":   head,
		"pruneUpToIndex": cut1,
		"summaryStage":   cp1Stage,
		"ownerToken":     l.OwnerToken,
	})
	if resp.StatusCode != 200 {
		t.Fatalf("expected 200 for valid compact-context, got %d body=%s", resp.StatusCode, string(data))
	}
	var cp1Res CompactContextResult
	if err := json.Unmarshal(data, &cp1Res); err != nil {
		t.Fatal(err)
	}
	if cp1Res.RemovedStages != 6 || cp1Res.CompactedBeforeIndex != cut1 || cp1Res.Receipt.Head <= head {
		t.Fatalf("unexpected cp1Res: %+v", cp1Res)
	}
	head = cp1Res.Receipt.Head

	// Idempotent retry by StageID returns same receipt cleanly.
	resp, data = httpJSONRequest(t, "POST", baseURL+"/v1/sessions/"+sid+"/compact-context", map[string]any{
		"expectedHead":   0,
		"pruneUpToIndex": cut1,
		"summaryStage":   cp1Stage,
		"ownerToken":     l.OwnerToken,
	})
	if resp.StatusCode != 200 {
		t.Fatalf("expected 200 on idempotent compaction retry, got %d body=%s", resp.StatusCode, string(data))
	}
	var cp1Retry CompactContextResult
	_ = json.Unmarshal(data, &cp1Retry)
	if cp1Retry.Receipt != cp1Res.Receipt {
		t.Fatalf("idempotent receipt mismatch: %+v vs %+v", cp1Retry.Receipt, cp1Res.Receipt)
	}

	// Pruned stages are physically deleted (404 on /v1/stages/:id).
	for _, goneID := range []string{"cfg-model", "cfg-think", "u1", "a1", "r1", "a1-final"} {
		rGone, _ := httpJSONRequest(t, "GET", baseURL+"/v1/stages/"+goneID, nil)
		if rGone.StatusCode != 404 {
			t.Fatalf("expected pruned stage %s to be physically deleted (404), got %d", goneID, rGone.StatusCode)
		}
	}

	// Verify RecoveryView: summaryMessage at History[0], retained u2/a2 after, CompactedBaseConfig preserves thinkingLevel="high".
	view, err := c.nodes[i].Recovery(ctx, sid, "main")
	if err != nil {
		t.Fatal(err)
	}
	if view.CompactedBeforeIndex != cut1 {
		t.Fatalf("expected CompactedBeforeIndex=%d, got %d", cut1, view.CompactedBeforeIndex)
	}
	if view.Queue.Head != cp1Res.Receipt.Head {
		t.Fatalf("expected view.Queue.Head (%d) == Receipt.Head (%d)", view.Queue.Head, cp1Res.Receipt.Head)
	}
	if len(view.History.Entries) != 3 {
		t.Fatalf("expected 3 history messages (summary + u2 + a2), got %d", len(view.History.Entries))
	}
	var h0, h1 map[string]any
	_ = json.Unmarshal(view.History.Entries[0], &h0)
	_ = json.Unmarshal(view.History.Entries[1], &h1)
	if h0["customType"] != "context-compaction" || h0["content"] != "Summary of turn 1" {
		t.Fatalf("expected summaryMessage at History[0], got %+v", h0)
	}
	if h1["content"] != "turn 2" {
		t.Fatalf("expected retained turn 2 at History[1], got %+v", h1)
	}
	var baseCfg map[string]any
	if err := json.Unmarshal(view.CompactedBaseConfig, &baseCfg); err != nil {
		t.Fatal(err)
	}
	if baseCfg["thinkingLevel"] != "high" {
		t.Fatalf("expected CompactedBaseConfig to preserve thinkingLevel=high, got %s", string(view.CompactedBaseConfig))
	}
	if modelObj, _ := baseCfg["model"].(map[string]any); modelObj["id"] != "claude-sonnet" {
		t.Fatalf("expected CompactedBaseConfig to preserve model=claude-sonnet, got %s", string(view.CompactedBaseConfig))
	}

	// Verify retired child subagent whose parent call tc-1 was pruned can still be compacted!
	compactRes, err := c.nodes[i].CompactHistory(ctx, CompactRequest{SessionIDs: []string{"subagent-done"}}, l.OwnerToken)
	if err != nil {
		t.Fatal(err)
	}
	if len(compactRes.CompactedSessionIDs) != 1 || compactRes.CompactedSessionIDs[0] != "subagent-done" {
		t.Fatalf("expected subagent-done to be compactable after parent compaction, got %+v", compactRes)
	}

	// Add Turn 3 and run a SECOND compaction that supersedes cp-1 (even with cut2 < cp-1.Index? Here cut2 is u2/a2 which has index < cp-1.Index!).
	cut2 := view.Stages[1].Receipt.Index // a2 index (which is < cp-1.Index!)
	commit(makeSessionStage(t, sid, "u3", "user_message", map[string]any{"text": "turn 3"}, map[string]any{"role": "user", "content": "turn 3", "timestamp": 300}))
	commit(makeSessionStage(t, sid, "a3", "assistant_message",
		map[string]any{"role": "assistant", "content": []any{map[string]any{"type": "text", "text": "reply 3"}}},
		map[string]any{"role": "assistant", "content": []any{map[string]any{"type": "text", "text": "reply 3"}}, "timestamp": 310}))

	summaryMsg2 := map[string]any{"role": "custom", "customType": "context-compaction", "content": "Summary of turns 1+2", "display": true, "timestamp": 320}
	cp2Stage := makeSessionStage(t, sid, "cp-2", "compaction_checkpoint",
		map[string]any{"pruneUpToIndex": cut2, "summaryMessage": summaryMsg2}, nil)
	cp2Res, err := c.nodes[i].CompactContext(ctx, CompactContextRequest{
		SessionID:      sid,
		ExpectedHead:   head,
		PruneUpToIndex: cut2,
		SummaryStage:   cp2Stage,
	}, l.OwnerToken)
	if err != nil {
		t.Fatal(err)
	}
	if cp2Res.RemovedStages != 3 { // u2, a2, AND superseded cp-1!
		t.Fatalf("expected 3 removed stages (u2, a2, superseded cp-1), got %d", cp2Res.RemovedStages)
	}
	rOldCP, _ := httpJSONRequest(t, "GET", baseURL+"/v1/stages/cp-1", nil)
	if rOldCP.StatusCode != 404 {
		t.Fatalf("expected superseded cp-1 to be physically deleted, got %d", rOldCP.StatusCode)
	}

	// Snapshot + full cluster restart -> verify exact persistence!
	if err := c.nodes[i].Snapshot(ctx); err != nil {
		t.Fatal(err)
	}
	for j := range c.nodes {
		c.stop(j)
		c.cfg[j].StartupMode = "resume"
	}
	for j := range c.nodes {
		c.start(j)
	}
	i2, _ := c.leader()
	restored, err := c.nodes[i2].Recovery(ctx, sid, "main")
	if err != nil {
		t.Fatal(err)
	}
	if restored.CompactedBeforeIndex != cut2 || len(restored.History.Entries) != 3 {
		t.Fatalf("restored view mismatch: compactedBefore=%d historyLen=%d", restored.CompactedBeforeIndex, len(restored.History.Entries))
	}
	var rh0 map[string]any
	_ = json.Unmarshal(restored.History.Entries[0], &rh0)
	if rh0["content"] != "Summary of turns 1+2" {
		t.Fatalf("restored History[0] mismatch: %+v", rh0)
	}
	var rBase map[string]any
	_ = json.Unmarshal(restored.CompactedBaseConfig, &rBase)
	if rBase["thinkingLevel"] != "high" {
		t.Fatalf("restored CompactedBaseConfig lost thinkingLevel: %s", string(restored.CompactedBaseConfig))
	}
}

func TestAMinusCredentialsRegistryCASAndThreeNodeReplication(t *testing.T) {
	c := newStableThreeNodeCluster(t)
	i, l := c.leader()
	baseURL := c.cfg[i].Peers[i].HTTPURL
	ctx := context.Background()

	// 1) Initial GET returns empty, unmigrated registry.
	resp, data := httpJSONRequest(t, "GET", baseURL+"/v1/credentials-registry", nil)
	if resp.StatusCode != 200 {
		t.Fatalf("GET /v1/credentials-registry status=%d body=%s", resp.StatusCode, string(data))
	}
	var view CredentialsRegistryView
	if err := json.Unmarshal(data, &view); err != nil {
		t.Fatal(err)
	}
	if view.CredentialsMigrated || len(view.Credentials) != 0 || view.CredentialsVersion != 0 {
		t.Fatalf("unexpected initial registry: %+v", view)
	}

	// 1b) Partial-invalid import MUST be atomic (no partial records, CredentialsMigrated stays false)
	// and duplicate providerIds MUST be rejected.
	resp, _ = httpJSONRequest(t, "POST", baseURL+"/v1/credentials-registry/import", map[string]any{
		"ownerToken": l.OwnerToken,
		"credentials": []EncryptedCredentialRecord{
			{ProviderID: "anthropic", KeyID: "k1", NonceB64: "n1", CipherB64: "c1", UpdatedAt: 100},
			{ProviderID: "broken", KeyID: "k1", NonceB64: "", CipherB64: "c2", UpdatedAt: 101},
		},
	})
	if resp.StatusCode != 409 {
		t.Fatalf("expected 409 on partial-invalid import, got %d", resp.StatusCode)
	}
	resp, _ = httpJSONRequest(t, "POST", baseURL+"/v1/credentials-registry/import", map[string]any{
		"ownerToken": l.OwnerToken,
		"credentials": []EncryptedCredentialRecord{
			{ProviderID: "anthropic", KeyID: "k1", NonceB64: "n1", CipherB64: "c1", UpdatedAt: 100},
			{ProviderID: "anthropic", KeyID: "k1", NonceB64: "n2", CipherB64: "c2", UpdatedAt: 101},
		},
	})
	if resp.StatusCode != 409 {
		t.Fatalf("expected 409 on duplicate providerId import, got %d", resp.StatusCode)
	}
	resp, data = httpJSONRequest(t, "GET", baseURL+"/v1/credentials-registry", nil)
	_ = json.Unmarshal(data, &view)
	if view.CredentialsMigrated || len(view.Credentials) != 0 || view.CredentialsVersion != 0 {
		t.Fatalf("failed imports must not mutate credentials state: %+v", view)
	}

	// 2) One-shot import migrates records and sets RecordVersion=1.
	resp, data = httpJSONRequest(t, "POST", baseURL+"/v1/credentials-registry/import", map[string]any{
		"ownerToken": l.OwnerToken,
		"credentials": []EncryptedCredentialRecord{
			{ProviderID: "anthropic", KeyID: "k1", NonceB64: "n1", CipherB64: "c1", UpdatedAt: 100},
		},
	})
	if resp.StatusCode != 200 {
		t.Fatalf("import failed status=%d body=%s", resp.StatusCode, string(data))
	}
	_ = json.Unmarshal(data, &view)
	if !view.CredentialsMigrated || view.CredentialsVersion != 1 || len(view.Credentials) != 1 || view.Credentials[0].RecordVersion != 1 {
		t.Fatalf("unexpected post-import registry: %+v", view)
	}

	// 3) Second import is a silent no-op (even with different credentials).
	resp, data = httpJSONRequest(t, "POST", baseURL+"/v1/credentials-registry/import", map[string]any{
		"ownerToken": l.OwnerToken,
		"credentials": []EncryptedCredentialRecord{
			{ProviderID: "openai", KeyID: "k1", NonceB64: "n2", CipherB64: "c2", UpdatedAt: 101},
		},
	})
	if resp.StatusCode != 200 {
		t.Fatalf("second import failed status=%d body=%s", resp.StatusCode, string(data))
	}
	_ = json.Unmarshal(data, &view)
	if view.CredentialsVersion != 1 || len(view.Credentials) != 1 {
		t.Fatalf("second import mutated registry: %+v", view)
	}

	// 4) Per-provider CAS: adding openai (expectedRecordVersion=0) succeeds without conflicting with anthropic (recordVersion=1)!
	resp, data = httpJSONRequest(t, "POST", baseURL+"/v1/credentials-registry/upsert", map[string]any{
		"ownerToken":            l.OwnerToken,
		"expectedRecordVersion": 0,
		"record": EncryptedCredentialRecord{
			ProviderID: "openai", KeyID: "k1", NonceB64: "n-oai", CipherB64: "c-oai", UpdatedAt: 105,
		},
	})
	if resp.StatusCode != 200 {
		t.Fatalf("upsert openai failed status=%d body=%s", resp.StatusCode, string(data))
	}
	// Updating anthropic with expectedRecordVersion=1 STILL succeeds even though openai bumped CredentialsVersion to 2!
	resp, data = httpJSONRequest(t, "POST", baseURL+"/v1/credentials-registry/upsert", map[string]any{
		"ownerToken":            l.OwnerToken,
		"expectedRecordVersion": 1,
		"record": EncryptedCredentialRecord{
			ProviderID: "anthropic", KeyID: "k1", NonceB64: "n-ant2", CipherB64: "c-ant2", UpdatedAt: 110,
		},
	})
	if resp.StatusCode != 200 {
		t.Fatalf("independent provider upsert anthropic should not conflict, got %d body=%s", resp.StatusCode, string(data))
	}
	// Stale expectedRecordVersion=1 for anthropic (now at 2) MUST fail with 409!
	resp, _ = httpJSONRequest(t, "POST", baseURL+"/v1/credentials-registry/upsert", map[string]any{
		"ownerToken":            l.OwnerToken,
		"expectedRecordVersion": 1,
		"record": EncryptedCredentialRecord{
			ProviderID: "anthropic", KeyID: "k1", NonceB64: "n-stale", CipherB64: "c-stale", UpdatedAt: 111,
		},
	})
	if resp.StatusCode != 409 {
		t.Fatalf("expected 409 on stale per-provider CAS, got %d", resp.StatusCode)
	}

	// 5) Delete openai with stale version fails 409; with version=1 succeeds.
	resp, _ = httpJSONRequest(t, "POST", baseURL+"/v1/credentials-registry/delete", map[string]any{
		"ownerToken":            l.OwnerToken,
		"providerId":            "openai",
		"expectedRecordVersion": 99,
	})
	if resp.StatusCode != 409 {
		t.Fatalf("expected 409 deleting openai with stale version, got %d", resp.StatusCode)
	}
	resp, data = httpJSONRequest(t, "POST", baseURL+"/v1/credentials-registry/delete", map[string]any{
		"ownerToken":            l.OwnerToken,
		"providerId":            "openai",
		"expectedRecordVersion": 1,
	})
	if resp.StatusCode != 200 {
		t.Fatalf("expected 200 deleting openai, got %d body=%s", resp.StatusCode, string(data))
	}

	// 6) Snapshot + leader failover -> new leader serves exact replicated ciphertext records!
	if err := c.nodes[i].Snapshot(ctx); err != nil {
		t.Fatal(err)
	}
	c.stop(i)
	i2, _ := c.leader()
	view2, err := c.nodes[i2].CredentialsRegistry(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if !view2.CredentialsMigrated || len(view2.Credentials) != 1 || view2.Credentials[0].ProviderID != "anthropic" || view2.Credentials[0].RecordVersion != 2 || view2.Credentials[0].CipherB64 != "c-ant2" {
		t.Fatalf("replicated credentials mismatch after failover: %+v", view2)
	}
}

func TestAMinusCompactContextQueueAndBgWatcherGates(t *testing.T) {
	c := newStableThreeNodeCluster(t)
	i, l := c.leader()
	baseURL := c.cfg[i].Peers[i].HTTPURL
	ctx := context.Background()

	// Case A: Pending queued_input in pruned prefix MUST be rejected (Gate 5).
	sidQ := "gate-queue"
	if _, err := c.nodes[i].CreateSession(ctx, Session{sidQ, "main", raw(map[string]any{})}, l.OwnerToken); err != nil {
		t.Fatal(err)
	}
	var headQ uint64
	qRec, err := c.nodes[i].Commit(ctx, makeSessionStage(t, sidQ, "q-pending", "queued_input",
		map[string]any{"lane": "followUp", "message": map[string]any{"role": "user", "content": "still queued"}}, nil), headQ, l.OwnerToken)
	if err != nil {
		t.Fatal(err)
	}
	headQ = qRec.Head
	uRec, err := c.nodes[i].Commit(ctx, makeSessionStage(t, sidQ, "u-after-q", "user_message",
		map[string]any{"text": "later"}, map[string]any{"role": "user", "content": "later"}), headQ, l.OwnerToken)
	if err != nil {
		t.Fatal(err)
	}
	headQ = uRec.Head
	sumMsg := map[string]any{"role": "custom", "customType": "context-compaction", "content": "sum", "display": true, "timestamp": 500}
	badQStage := makeSessionStage(t, sidQ, "cp-bad-q", "compaction_checkpoint",
		map[string]any{"pruneUpToIndex": qRec.Index, "summaryMessage": sumMsg}, nil)
	resp, _ := httpJSONRequest(t, "POST", baseURL+"/v1/sessions/"+sidQ+"/compact-context", map[string]any{
		"expectedHead":   headQ,
		"pruneUpToIndex": qRec.Index,
		"summaryStage":   badQStage,
		"ownerToken":     l.OwnerToken,
	})
	if resp.StatusCode != 409 {
		t.Fatalf("expected 409 pruning stage referenced in pending queue, got %d", resp.StatusCode)
	}

	// Case B: Active retention_hold acquired at <= pruneUpToIndex MUST block prefix compaction (Gate 6),
	// and duplicate active:true MUST preserve the earliest acquiredAt index.
	sidBg := "gate-hold"
	if _, err := c.nodes[i].CreateSession(ctx, Session{sidBg, "main", raw(map[string]any{})}, l.OwnerToken); err != nil {
		t.Fatal(err)
	}
	var headBg uint64
	commitBg := func(st Stage) Receipt {
		t.Helper()
		r, err := c.nodes[i].Commit(ctx, st, headBg, l.OwnerToken)
		if err != nil {
			t.Fatal(err)
		}
		headBg = r.Head
		return r
	}
	holdRec := commitBg(makeSessionStage(t, sidBg, "hold-on-1", "context_change",
		map[string]any{"action": "retention_hold", "holdId": "bg:mac-2:bg-2", "active": true}, nil))
	commitBg(makeSessionStage(t, sidBg, "hold-msg", "user_message",
		map[string]any{"text": "still waiting"}, map[string]any{"role": "user", "content": "still waiting"}))
	// Re-declaring active:true later MUST preserve earliest acquiredAt index (holdRec.Index).
	commitBg(makeSessionStage(t, sidBg, "hold-on-dup", "context_change",
		map[string]any{"action": "retention_hold", "holdId": "bg:mac-2:bg-2", "active": true}, nil))

	badBgStage := makeSessionStage(t, sidBg, "cp-bad-hold", "compaction_checkpoint",
		map[string]any{"pruneUpToIndex": holdRec.Index, "summaryMessage": sumMsg}, nil)
	resp, _ = httpJSONRequest(t, "POST", baseURL+"/v1/sessions/"+sidBg+"/compact-context", map[string]any{
		"expectedHead":   headBg,
		"pruneUpToIndex": holdRec.Index,
		"summaryStage":   badBgStage,
		"ownerToken":     l.OwnerToken,
	})
	if resp.StatusCode != 409 {
		t.Fatalf("expected 409 pruning prefix with active retention hold, got %d", resp.StatusCode)
	}

	// Case C: active:false clears hold -> allows prefix compaction -> re-acquire active:true -> blocks delete again.
	commitBg(makeSessionStage(t, sidBg, "hold-off", "context_change",
		map[string]any{"action": "retention_hold", "holdId": "bg:mac-2:bg-2", "active": false}, nil))
	sessions, _ := c.nodes[i].Sessions(ctx)
	for _, sInfo := range sessions {
		if sInfo.SessionID == sidBg && sInfo.Summary != nil && (sInfo.Summary.HasActiveHold || sInfo.Summary.HasActiveBgWatcher) {
			t.Fatalf("expected HasActiveHold=false after retention_hold active:false, got %+v", sInfo.Summary)
		}
	}
	okStage := makeSessionStage(t, sidBg, "cp-ok-after-hold-release", "compaction_checkpoint",
		map[string]any{"pruneUpToIndex": holdRec.Index, "summaryMessage": sumMsg}, nil)
	resp, cpBody := httpJSONRequest(t, "POST", baseURL+"/v1/sessions/"+sidBg+"/compact-context", map[string]any{
		"expectedHead":   headBg,
		"pruneUpToIndex": holdRec.Index,
		"summaryStage":   okStage,
		"ownerToken":     l.OwnerToken,
	})
	if resp.StatusCode != 200 {
		t.Fatalf("expected 200 compacting prefix after retention_hold release, got %d body=%s", resp.StatusCode, string(cpBody))
	}
	var cpRes CompactContextResult
	if err := json.Unmarshal(cpBody, &cpRes); err != nil {
		t.Fatal(err)
	}
	headBg = cpRes.Receipt.Head

	// Re-acquire active:true -> summary reports active hold and delete is rejected again with 409.
	commitBg(makeSessionStage(t, sidBg, "hold-reacquire", "context_change",
		map[string]any{"action": "retention_hold", "holdId": "bg:mac-2:bg-2", "active": true}, nil))
	sessions, _ = c.nodes[i].Sessions(ctx)
	resumedActive := false
	for _, sInfo := range sessions {
		if sInfo.SessionID == sidBg && sInfo.Summary != nil && sInfo.Summary.HasActiveHold && sInfo.Summary.HasActiveBgWatcher {
			resumedActive = true
		}
	}
	if !resumedActive {
		t.Fatalf("expected HasActiveHold=true & HasActiveBgWatcher=true after re-acquiring retention_hold")
	}
	resp, _ = httpJSONRequest(t, "POST", baseURL+"/v1/sessions/"+sidBg+"/delete", map[string]any{"ownerToken": l.OwnerToken})
	if resp.StatusCode != 409 {
		t.Fatalf("expected 409 deleting session with re-acquired retention hold, got %d", resp.StatusCode)
	}

	// Case D: Malformed session POST routes return 404 (not routed as sessionId="delete" or "foo/delete").
	for _, badPath := range []string{"/v1/sessions/delete", "/v1/sessions/compact-context", "/v1/sessions/foo%2Fdelete", "/v1/sessions/a/b/delete"} {
		rBad, _ := httpJSONRequest(t, "POST", baseURL+badPath, map[string]any{"ownerToken": l.OwnerToken})
		if rBad.StatusCode != 404 {
			t.Fatalf("expected 404 for malformed path %s, got %d", badPath, rBad.StatusCode)
		}
	}

	// Case E: Multi-byte UTF-8 Chinese firstMessage truncation preserves valid UTF-8 and 120 runes.
	sidCN := "utf8-cn"
	if _, err := c.nodes[i].CreateSession(ctx, Session{sidCN, "main", raw(map[string]any{})}, l.OwnerToken); err != nil {
		t.Fatal(err)
	}
	longCN := strings.Repeat("中文消息测试", 30) // 180 runes, 540 bytes
	if _, err := c.nodes[i].Commit(ctx, makeSessionStage(t, sidCN, "u-cn", "user_message",
		map[string]any{"text": longCN}, map[string]any{"role": "user", "content": longCN}), 0, l.OwnerToken); err != nil {
		t.Fatal(err)
	}
	sessions, _ = c.nodes[i].Sessions(ctx)
	checkedCN := false
	for _, sInfo := range sessions {
		if sInfo.SessionID == sidCN && sInfo.Summary != nil {
			checkedCN = true
			if !utf8.ValidString(sInfo.Summary.FirstMessage) {
				t.Fatalf("FirstMessage is invalid UTF-8: %q", sInfo.Summary.FirstMessage)
			}
			if utf8.RuneCountInString(sInfo.Summary.FirstMessage) != 120 {
				t.Fatalf("expected 120 runes in FirstMessage, got %d", utf8.RuneCountInString(sInfo.Summary.FirstMessage))
			}
		}
	}
	if !checkedCN {
		t.Fatalf("missing summary for %s", sidCN)
	}
}

func TestAMinusRetentionHoldLegacySnapshotRestoreAndCompactableDefense(t *testing.T) {
	// 1. Construct a legacy v2 snapshot whose branch JSON omits "retentionHolds".
	f, token, logIdx := setupTestFSMWithHost(t, "c-legacy-hold")
	logIdx++
	if res := applyTestCmd(t, f, logIdx, 1, command{
		Type:       "create_session",
		OwnerToken: token,
		Session:    &Session{SessionID: "runtime:mcp-exec:1", BranchID: "main", Config: raw(map[string]any{})},
	}); res.Err != nil {
		t.Fatalf("create_session: %v", res.Err)
	}
	logIdx++
	st1 := makeSessionStage(t, "runtime:mcp-exec:1", "m1", "user_message",
		map[string]any{"text": "hi"}, map[string]any{"role": "user", "content": "hi"})
	if res := applyTestCmd(t, f, logIdx, 1, command{
		Type: "append_stage", Stage: &st1, ExpectedHead: 0, OwnerToken: token,
	}); res.Err != nil {
		t.Fatalf("append_stage m1: %v", res.Err)
	}
	head := logIdx

	snap, err := f.Snapshot()
	if err != nil {
		t.Fatalf("snapshot: %v", err)
	}
	sink := &memSnapshotSink{id: "legacy-snap"}
	if err := snap.Persist(sink); err != nil {
		t.Fatalf("persist: %v", err)
	}
	if strings.Contains(sink.buf.String(), "retentionHolds") {
		t.Fatalf("expected legacy-compatible snapshot without retentionHolds key, got: %s", sink.buf.String())
	}

	// 2. Restore into a fresh FSM cleanly.
	restored := NewFSM("c-legacy-hold")
	if err := restored.Restore(io.NopCloser(bytes.NewReader(sink.buf.Bytes()))); err != nil {
		t.Fatalf("restore legacy snapshot: %v", err)
	}
	restored.mu.RLock()
	if !restored.isSessionCompactableLocked("runtime:mcp-exec:1") {
		restored.mu.RUnlock()
		t.Fatal("expected idle runtime:mcp-exec:1 without holds to be compactable after legacy snapshot restore")
	}
	restored.mu.RUnlock()

	// 3. Acquire a retention_hold -> blocks isSessionCompactableLocked (defense-in-depth).
	logIdx++
	holdOn := makeSessionStage(t, "runtime:mcp-exec:1", "h-on", "context_change",
		map[string]any{"action": "retention_hold", "holdId": "custom:1", "active": true}, nil)
	if res := applyTestCmd(t, restored, logIdx, 1, command{
		Type: "append_stage", Stage: &holdOn, ExpectedHead: head, OwnerToken: token,
	}); res.Err != nil {
		t.Fatalf("acquire retention_hold: %v", res.Err)
	}
	head = logIdx
	restored.mu.RLock()
	if restored.isSessionCompactableLocked("runtime:mcp-exec:1") {
		restored.mu.RUnlock()
		t.Fatal("expected isSessionCompactableLocked=false while retention_hold is active")
	}
	restored.mu.RUnlock()

	// 4. Snapshot + restore WITH active retention_hold preserves the hold!
	snap2, err := restored.Snapshot()
	if err != nil {
		t.Fatalf("snapshot2: %v", err)
	}
	sink2 := &memSnapshotSink{id: "hold-snap"}
	if err := snap2.Persist(sink2); err != nil {
		t.Fatalf("persist2: %v", err)
	}
	restored2 := NewFSM("c-legacy-hold")
	if err := restored2.Restore(io.NopCloser(bytes.NewReader(sink2.buf.Bytes()))); err != nil {
		t.Fatalf("restore2: %v", err)
	}
	restored2.mu.RLock()
	if restored2.isSessionCompactableLocked("runtime:mcp-exec:1") {
		restored2.mu.RUnlock()
		t.Fatal("expected active retention_hold to survive snapshot/restore")
	}
	restored2.mu.RUnlock()

	// 5. Release hold -> compactable again.
	logIdx++
	holdOff := makeSessionStage(t, "runtime:mcp-exec:1", "h-off", "context_change",
		map[string]any{"action": "retention_hold", "holdId": "custom:1", "active": false}, nil)
	if res := applyTestCmd(t, restored2, logIdx, 1, command{
		Type: "append_stage", Stage: &holdOff, ExpectedHead: head, OwnerToken: token,
	}); res.Err != nil {
		t.Fatalf("release retention_hold: %v", res.Err)
	}
	restored2.mu.RLock()
	if !restored2.isSessionCompactableLocked("runtime:mcp-exec:1") {
		restored2.mu.RUnlock()
		t.Fatal("expected runtime:mcp-exec:1 to be compactable after hold release")
	}
	restored2.mu.RUnlock()
}
