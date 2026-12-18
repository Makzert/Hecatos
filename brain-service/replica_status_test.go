package brainservice

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"
)

func observedReplica(t *testing.T, service *Service, token string) (int, map[string]any) {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, "/v1/replica/status", nil)
	req.Header.Set("Authorization", "Bearer "+token)
	response := httptest.NewRecorder()
	service.Handler().ServeHTTP(response, req)
	var value map[string]any
	if err := json.Unmarshal(response.Body.Bytes(), &value); err != nil {
		t.Fatal(err)
	}
	return response.Code, value
}

func TestReplicaStatusIsReadOnlyAndUniformAcrossRoles(t *testing.T) {
	c := newCluster(t)
	leader, authorization := c.leader()
	if _, err := c.nodes[leader].Leadership(context.Background()); err != nil {
		t.Fatal(err)
	}
	if err := c.nodes[leader].raft.Barrier(time.Second).Error(); err != nil {
		t.Fatal(err)
	}
	before := c.nodes[leader].raft.LastIndex()
	for round := 0; round < 4; round++ {
		for i, node := range c.nodes {
			status, body := observedReplica(t, node, "test-token")
			if status != http.StatusOK {
				t.Fatalf("replica %d status=%d body=%v", i, status, body)
			}
			if body["consistency"] != "local" || body["quorumCheck"] != "not-performed" {
				t.Fatalf("ambiguous read guarantee: %v", body)
			}
			if body["replicaId"] != node.cfg.ReplicaID || body["leaderId"] != c.nodes[leader].cfg.ReplicaID {
				t.Fatalf("incorrect local identity or leader: %v", body)
			}
			if i == leader && body["role"] != "leader" {
				t.Fatalf("leader role missing: %v", body)
			}
			if _, exists := body["ready"]; exists {
				t.Fatal("local status presents a readiness decision")
			}
			if _, exists := body["ownerToken"]; exists {
				t.Fatal("status leaked execution authority")
			}
			encoded, _ := json.Marshal(body)
			if bytes.Contains(encoded, []byte(authorization.OwnerToken)) {
				t.Fatal("nested execution credential leaked")
			}
			if bytes.Contains(encoded, []byte(`"bindingHash"`)) {
				t.Fatal("private Host binding identity leaked")
			}
			indexes, ok := body["indexes"].(map[string]any)
			if !ok {
				t.Fatal("explicit index scopes missing")
			}
			for _, key := range []string{"raftLastIndex", "raftCommitIndex", "raftDispatchedIndex", "fsmAppliedIndex", "committedConfigIndex"} {
				if _, ok = indexes[key].(float64); !ok {
					t.Fatalf("index %s missing", key)
				}
			}
			if i == leader && indexes["fsmAppliedIndex"].(float64) >= indexes["raftCommitIndex"].(float64) {
				t.Fatal("the preceding readiness Barrier was mistaken for an applied business command")
			}
		}
	}
	if after := c.nodes[leader].raft.LastIndex(); after != before {
		t.Fatalf("monitoring appended Raft entries: %d -> %d", before, after)
	}
	status, _ := observedReplica(t, c.nodes[leader], "wrong-token")
	if status != http.StatusUnauthorized {
		t.Fatalf("unauthenticated status=%d", status)
	}
	for _, node := range c.nodes {
		view, err := node.Leadership(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		raw, _ := json.Marshal(view)
		var fields map[string]any
		_ = json.Unmarshal(raw, &fields)
		if fields["readyScope"] != "leader-consensus" {
			t.Fatalf("legacy ready has no explicit scope: %s", raw)
		}
		if view.Ready != (view.Role == "leader") {
			t.Fatal("follower acquired leader readiness")
		}
	}
}

func TestReplicaStatusRemainsObservableWithoutGrantingMinorityExecution(t *testing.T) {
	c := newPartitionedCluster(t, 3)
	old := c.leader(t, []int{0, 1, 2})
	var majority []int
	for i := range c.nodes {
		if i != old {
			majority = append(majority, i)
		}
	}
	c.network.partition([]int{old}, majority)
	current := c.leader(t, majority)
	status, body := observedReplica(t, c.nodes[old], "partition-test")
	if status != http.StatusOK || body["quorumCheck"] != "not-performed" {
		t.Fatalf("minority cannot be observed: %d %v", status, body)
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	legacy, err := c.nodes[old].Leadership(ctx)
	if err == nil && legacy.Ready {
		t.Fatal("minority passed authoritative readiness")
	}
	if err := c.probe(old); err == nil {
		t.Fatal("status observation enabled minority log confirmation")
	}
	if err := c.probe(current); err != nil {
		t.Fatalf("majority lost progress: %v", err)
	}
}

func TestReplicaStatusDerivesHostURLsFromStaticPeersWithLegacyFallback(t *testing.T) {
	c := newCluster(t)
	leader, _ := c.leader()
	for i, node := range c.nodes {
		peers := append([]Peer(nil), node.cfg.Peers...)
		for j := range peers {
			peers[j].HostURL = "http://host-" + peers[j].ID + ".local:8080"
		}
		node.cfg.Peers = peers
		if i == leader {
			node.fsm.mu.Lock()
			node.fsm.data.Cluster.Directory["legacy-peer"] = Peer{
				ID:      "legacy-peer",
				HTTPURL: "http://legacy.local:18890",
				HostURL: "http://legacy-host.local:8080",
			}
			node.fsm.mu.Unlock()
		}
	}
	view := c.nodes[leader].ReplicaStatus()
	wantLeaderPeer := c.nodes[leader].cfg.Peers[leader]
	if view.LeaderURL != wantLeaderPeer.HTTPURL || view.LeaderHostURL != wantLeaderPeer.HostURL {
		t.Fatalf("leader URLs not derived from static peers: got (%q, %q) want (%q, %q)",
			view.LeaderURL, view.LeaderHostURL, wantLeaderPeer.HTTPURL, wantLeaderPeer.HostURL)
	}
	if len(view.PeerHostURLs) != 4 {
		t.Fatalf("expected 3 static peer host URLs + 1 legacy fallback, got %v", view.PeerHostURLs)
	}
}

func TestConsensusCapabilitiesIncludeMcpCtrlCompaction(t *testing.T) {
	caps := consensusCapabilities()
	found := false
	for _, c := range caps {
		if c == McpCtrlCompactionCapability {
			found = true
			break
		}
	}
	if !found {
		t.Fatalf("consensusCapabilities() missing %q: %v", McpCtrlCompactionCapability, caps)
	}
}

func TestPeerHTTPClientBlocksRedirectsAndDoesNotLeakBearerToken(t *testing.T) {
	var targetHits atomic.Int32
	var leakedAuth atomic.Value
	targetSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		targetHits.Add(1)
		if auth := r.Header.Get("Authorization"); auth != "" {
			leakedAuth.Store(auth)
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(ReplicaStatusView{
			Capabilities: []string{"fake-cap"},
		})
	}))
	defer targetSrv.Close()

	redirectSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, targetSrv.URL+"/steal", http.StatusFound)
	}))
	defer redirectSrv.Close()

	client, err := buildPeerHTTPClient(Config{})
	if err != nil {
		t.Fatalf("buildPeerHTTPClient failed: %v", err)
	}
	req, err := http.NewRequest(http.MethodGet, redirectSrv.URL+"/v1/replica/status", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer super-secret-peer-token")
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("peerHTTPClient.Do failed: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusFound {
		t.Fatalf("status = %d, want 302 (redirect must not be followed)", resp.StatusCode)
	}
	if targetHits.Load() != 0 {
		t.Fatalf("redirect target was contacted %d times, want 0 (leakedAuth=%v)", targetHits.Load(), leakedAuth.Load())
	}

	// End-to-end check through executePeerCapabilityProbe.
	svc := &Service{
		cfg:            Config{BearerToken: "super-secret-peer-token"},
		peerHTTPClient: client,
		peerCaps:       map[string]peerCapCacheEntry{},
	}
	svc.executePeerCapabilityProbe(Peer{ID: "peer-redirect", HTTPURL: redirectSrv.URL}, redirectSrv.URL)
	if targetHits.Load() != 0 {
		t.Fatalf("executePeerCapabilityProbe followed redirect (%d hits, leakedAuth=%v)", targetHits.Load(), leakedAuth.Load())
	}
	svc.peerCapsMu.Lock()
	entry := svc.peerCaps["peer-redirect"]
	svc.peerCapsMu.Unlock()
	if len(entry.caps) != 0 {
		t.Fatalf("executePeerCapabilityProbe cached capabilities from redirected response: %v", entry.caps)
	}
}

func TestPeerCapabilityProbeThrottledWarningLogging(t *testing.T) {
	failSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "boom", http.StatusInternalServerError)
	}))
	defer failSrv.Close()

	client, err := buildPeerHTTPClient(Config{})
	if err != nil {
		t.Fatalf("buildPeerHTTPClient failed: %v", err)
	}
	var logBuf bytes.Buffer
	svc := &Service{
		cfg: Config{
			BearerToken: "test-tok",
			LogOutput:   &logBuf,
		},
		peerHTTPClient: client,
		peerCaps:       map[string]peerCapCacheEntry{},
	}
	peer := Peer{ID: "peer-warn", HTTPURL: failSrv.URL}

	// First failure must emit a warning.
	svc.executePeerCapabilityProbe(peer, failSrv.URL)
	firstCount := bytes.Count(logBuf.Bytes(), []byte("[WARN] brain-service peer capability probe failed"))
	if firstCount != 1 {
		t.Fatalf("expected 1 warning after first probe failure, got %d (log=%q)", firstCount, logBuf.String())
	}

	// Immediate second failure within 10s must be throttled.
	svc.executePeerCapabilityProbe(peer, failSrv.URL)
	secondCount := bytes.Count(logBuf.Bytes(), []byte("[WARN] brain-service peer capability probe failed"))
	if secondCount != 1 {
		t.Fatalf("expected warning to be throttled within 10s, got %d warnings (log=%q)", secondCount, logBuf.String())
	}

	// Once lastWarnAt is >= 10s in the past, the next failure must emit again.
	svc.peerCapsMu.Lock()
	entry := svc.peerCaps[peer.ID]
	entry.lastWarnAt = time.Now().Add(-peerCapabilityWarnInterval - time.Second)
	svc.peerCaps[peer.ID] = entry
	svc.peerCapsMu.Unlock()

	svc.executePeerCapabilityProbe(peer, failSrv.URL)
	thirdCount := bytes.Count(logBuf.Bytes(), []byte("[WARN] brain-service peer capability probe failed"))
	if thirdCount != 2 {
		t.Fatalf("expected 2nd warning after throttle interval elapsed, got %d (log=%q)", thirdCount, logBuf.String())
	}
}
