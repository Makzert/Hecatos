package brainservice

import (
	"context"
	"fmt"
	"io"
	"net"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/hashicorp/raft"
)

// These layers use real TCP and retain every replica's storage. Cutting an
// edge closes established sockets as well, so a pooled Raft connection cannot
// accidentally bypass a partition introduced after election.
type partitionNetwork struct {
	mu      sync.Mutex
	blocked map[[2]int]bool
	conns   map[*partitionConn]bool
}

type partitionLayer struct {
	net.Listener
	network *partitionNetwork
	id      int
}

type partitionConn struct {
	net.Conn
	network *partitionNetwork
	local   int
	remote  int
}

func newPartitionNetwork(t *testing.T, count int) (*partitionNetwork, []*partitionLayer) {
	t.Helper()
	n := &partitionNetwork{blocked: map[[2]int]bool{}, conns: map[*partitionConn]bool{}}
	layers := make([]*partitionLayer, count)
	for i := range layers {
		listener, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		layers[i] = &partitionLayer{Listener: listener, network: n, id: i}
		t.Cleanup(func() { _ = listener.Close() })
	}
	return n, layers
}

func (n *partitionNetwork) denies(from, to int) bool {
	n.mu.Lock()
	defer n.mu.Unlock()
	return n.blocked[[2]int{from, to}]
}

func (n *partitionNetwork) track(conn net.Conn, local, remote int) *partitionConn {
	c := &partitionConn{Conn: conn, network: n, local: local, remote: remote}
	n.mu.Lock()
	n.conns[c] = true
	n.mu.Unlock()
	return c
}

func (n *partitionNetwork) setLinks(blocked map[[2]int]bool) {
	n.mu.Lock()
	n.blocked = blocked
	var cut []*partitionConn
	for c := range n.conns {
		if blocked[[2]int{c.local, c.remote}] || blocked[[2]int{c.remote, c.local}] {
			cut = append(cut, c)
		}
	}
	n.mu.Unlock()
	for _, c := range cut {
		_ = c.Close()
	}
}

func (n *partitionNetwork) partition(groups ...[]int) {
	groupOf := map[int]int{}
	for g, members := range groups {
		for _, member := range members {
			groupOf[member] = g
		}
	}
	blocked := map[[2]int]bool{}
	for a, ga := range groupOf {
		for b, gb := range groupOf {
			if ga != gb {
				blocked[[2]int{a, b}] = true
			}
		}
	}
	n.setLinks(blocked)
}

func (l *partitionLayer) Dial(address raft.ServerAddress, timeout time.Duration) (net.Conn, error) {
	c, err := net.DialTimeout("tcp", string(address), timeout)
	if err != nil {
		return nil, err
	}
	// Carry the source identity outside the Raft wire protocol. The accepting
	// stream layer consumes it before handing the socket to NetworkTransport.
	if err = c.SetWriteDeadline(time.Now().Add(timeout)); err == nil {
		_, err = c.Write([]byte{byte(l.id)})
	}
	_ = c.SetWriteDeadline(time.Time{})
	if err != nil {
		_ = c.Close()
		return nil, err
	}
	// The target ID is sent back by the accepting layer, so no address parsing
	// or assumption about the operating system's ephemeral source port is used.
	_ = c.SetReadDeadline(time.Now().Add(timeout))
	var peer [1]byte
	_, err = io.ReadFull(c, peer[:])
	_ = c.SetReadDeadline(time.Time{})
	if err != nil || l.network.denies(l.id, int(peer[0])) {
		_ = c.Close()
		return nil, fmt.Errorf("partitioned dial %d: %v", l.id, err)
	}
	return l.network.track(c, l.id, int(peer[0])), nil
}

func (l *partitionLayer) Accept() (net.Conn, error) {
	for {
		c, err := l.Listener.Accept()
		if err != nil {
			return nil, err
		}
		_ = c.SetDeadline(time.Now().Add(time.Second))
		var peer [1]byte
		_, err = io.ReadFull(c, peer[:])
		if err == nil && !l.network.denies(int(peer[0]), l.id) {
			_, err = c.Write([]byte{byte(l.id)})
			if err == nil {
				_ = c.SetDeadline(time.Time{})
				return l.network.track(c, l.id, int(peer[0])), nil
			}
		}
		_ = c.Close()
	}
}

func (c *partitionConn) Write(p []byte) (int, error) {
	if c.network.denies(c.local, c.remote) {
		return 0, io.ErrClosedPipe
	}
	return c.Conn.Write(p)
}

func (c *partitionConn) Read(p []byte) (int, error) {
	if c.network.denies(c.remote, c.local) {
		return 0, io.ErrClosedPipe
	}
	return c.Conn.Read(p)
}

func (c *partitionConn) Close() error {
	c.network.mu.Lock()
	delete(c.network.conns, c)
	c.network.mu.Unlock()
	return c.Conn.Close()
}

type partitionedCluster struct {
	network *partitionNetwork
	nodes   []*Service
}

func newPartitionedCluster(t *testing.T, size int) *partitionedCluster {
	t.Helper()
	network, layers := newPartitionNetwork(t, size)
	peers := make([]Peer, size)
	for i, layer := range layers {
		peers[i] = Peer{ID: fmt.Sprintf("p%d", i), RaftAddress: layer.Addr().String(), HTTPURL: "http://" + freeAddress(t)}
	}
	c := &partitionedCluster{network: network, nodes: make([]*Service, size)}
	for i := range c.nodes {
		mode := "join"
		if i == 0 {
			mode = "bootstrap"
		}
		cfg := Config{ClusterID: "partitions", ReplicaID: peers[i].ID, DataDir: t.TempDir(),
			RaftAddress: peers[i].RaftAddress, Peers: peers, BearerToken: "partition-test",
			StartupMode: mode, Bootstrap: i == 0, AllowSingleNode: size == 1, streamLayer: layers[i],
			HeartbeatTimeout: 250 * time.Millisecond, ElectionTimeout: 250 * time.Millisecond,
			LeaderLeaseTimeout: 200 * time.Millisecond, ApplyTimeout: 800 * time.Millisecond}
		s, err := Open(cfg)
		if err != nil {
			t.Fatal(err)
		}
		c.nodes[i] = s
		t.Cleanup(func() { _ = s.Close() })
	}
	return c
}

func (c *partitionedCluster) leader(t *testing.T, group []int) int {
	t.Helper()
	deadline := time.Now().Add(8 * time.Second)
	for time.Now().Before(deadline) {
		for _, i := range group {
			if c.nodes[i].raft.State() != raft.Leader {
				continue
			}
			ctx, cancel := context.WithTimeout(context.Background(), 400*time.Millisecond)
			view, err := c.nodes[i].Leadership(ctx)
			cancel()
			if err == nil && view.Ready {
				return i
			}
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("no majority leader in %v", group)
	return -1
}

// A rejected business command is deliberately used as the probe: its future
// proves consensus/application only, never business acceptance or execution.
func (c *partitionedCluster) probe(index int) error {
	ctx, cancel := context.WithTimeout(context.Background(), 700*time.Millisecond)
	defer cancel()
	future := c.nodes[index].raft.Apply([]byte(`{"type":"partition_probe"}`), 400*time.Millisecond)
	return c.nodes[index].waitFuture(ctx, future)
}

type boundHost struct {
	leader int
	term   uint64
	token  string
}

func (c *partitionedCluster) bindLeaderHost(t *testing.T, group []int, tag string, prev *boundHost) boundHost {
	t.Helper()
	deadline := time.Now().Add(8 * time.Second)
	for time.Now().Before(deadline) {
		idx := c.leader(t, group)
		ctx, cancel := context.WithTimeout(context.Background(), 600*time.Millisecond)
		v, err := c.nodes[idx].Leadership(ctx)
		cancel()
		if err != nil || !v.Ready {
			time.Sleep(25 * time.Millisecond)
			continue
		}
		if prev != nil && prev.leader == idx && prev.term == v.Term && v.Activation != nil && v.Activation.Term == v.Term && !v.Activation.Retired {
			return *prev
		}
		bindCtx, bindCancel := context.WithTimeout(context.Background(), time.Second)
		a, err := c.nodes[idx].BindHost(bindCtx, ActivationRequest{
			ClusterID:       v.ClusterID,
			ReplicaID:       v.ReplicaID,
			HostInstanceID:  fmt.Sprintf("host-%s-%s-%d", tag, v.ReplicaID, v.Term),
			BindNonce:       strings.Repeat("n", 48) + tag,
			LeadershipIndex: v.Index,
			Term:            v.Term,
		})
		bindCancel()
		if err == nil {
			return boundHost{leader: idx, term: v.Term, token: a.OwnerToken}
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("failed to bind host activation in group %v (%s)", group, tag)
	return boundHost{}
}

func (c *partitionedCluster) commitWithHost(t *testing.T, group []int, tag string, host *boundHost, stage Stage, expectedHead uint64) (Receipt, boundHost) {
	t.Helper()
	deadline := time.Now().Add(8 * time.Second)
	cur := *host
	for time.Now().Before(deadline) {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		receipt, err := c.nodes[cur.leader].Commit(ctx, stage, expectedHead, cur.token)
		cancel()
		if err == nil {
			return receipt, cur
		}
		// After healing, a returning replica may bump term once; re-bind on the stabilized leader.
		cur = c.bindLeaderHost(t, group, tag, &cur)
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("failed to commit stage %s on group %v", stage.StageID, group)
	return Receipt{}, cur
}

func (c *partitionedCluster) branchHead(idx int) uint64 {
	f := c.nodes[idx].fsm
	f.mu.RLock()
	defer f.mu.RUnlock()
	if b := f.data.Branches[branchKey("s", "main")]; b != nil {
		return b.Head
	}
	return 0
}

func (c *partitionedCluster) hasStage(idx int, stageID string) bool {
	f := c.nodes[idx].fsm
	f.mu.RLock()
	defer f.mu.RUnlock()
	_, ok := f.data.Stages[stageID]
	return ok
}

func (c *partitionedCluster) assertReplicaConvergence(t *testing.T, leaderIdx int, expectedStageIDs []string, rejectedStageIDs []string, expectedHead uint64) {
	t.Helper()
	key := branchKey("s", "main")
	deadline := time.Now().Add(8 * time.Second)
	for time.Now().Before(deadline) {
		leaderFSM := c.nodes[leaderIdx].fsm
		leaderFSM.mu.RLock()
		wantIndex := leaderFSM.data.Index
		wantStages := cloneCommittedStageMap(leaderFSM.data.Stages)
		var wantBranch branch
		if b := leaderFSM.data.Branches[key]; b != nil {
			wantBranch = cloneBranch(*b)
		}
		leaderFSM.mu.RUnlock()

		if wantBranch.Head != expectedHead || len(wantBranch.StageIDs) != len(expectedStageIDs) {
			time.Sleep(25 * time.Millisecond)
			continue
		}
		converged := true
		for _, node := range c.nodes {
			node.fsm.mu.RLock()
			gotIndex := node.fsm.data.Index
			gotStages := cloneCommittedStageMap(node.fsm.data.Stages)
			var gotBranch branch
			if b := node.fsm.data.Branches[key]; b != nil {
				gotBranch = cloneBranch(*b)
			}
			node.fsm.mu.RUnlock()
			if gotIndex != wantIndex || gotBranch.Head != expectedHead || !reflect.DeepEqual(gotBranch.StageIDs, wantBranch.StageIDs) || !reflect.DeepEqual(gotStages, wantStages) {
				converged = false
				break
			}
		}
		if converged {
			for _, id := range expectedStageIDs {
				if _, ok := wantStages[id]; !ok {
					t.Fatalf("converged replicas missing expected stage %q", id)
				}
			}
			for _, id := range rejectedStageIDs {
				if _, ok := wantStages[id]; ok {
					t.Fatalf("converged replicas unexpectedly contain rejected minority stage %q", id)
				}
			}
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("replicas failed to converge to head=%d stages=%v", expectedHead, expectedStageIDs)
}

func cloneCommittedStageMap(in map[string]CommittedStage) map[string]CommittedStage {
	out := make(map[string]CommittedStage, len(in))
	for k, v := range in {
		out[k] = cloneCommittedStage(v)
	}
	return out
}

func makePartitionNodeRequest(t *testing.T, id, toolCallID, commandID string, seq uint64) Stage {
	t.Helper()
	return makeStage(t, id, "node_request", map[string]any{
		"toolCallId":     toolCallID,
		"node":           "node-1",
		"journalEpoch":   "epoch-1",
		"serializedBody": string(raw(map[string]any{"commandId": commandID, "streamId": "stream-1", "commandSeq": seq})),
	}, nil)
}

func TestLiveTCPPartitionReelectsWithoutStoppingReplicas(t *testing.T) {
	c := newPartitionedCluster(t, 3)
	all := []int{0, 1, 2}
	oldHost := c.bindLeaderHost(t, all, "pre", nil)
	old := oldHost.leader

	ctx := context.Background()
	if _, err := c.nodes[old].CreateSession(ctx, Session{SessionID: "s", BranchID: "main", Config: raw(map[string]any{"model": "m1"})}, oldHost.token); err != nil {
		t.Fatalf("create session before partition: %v", err)
	}
	preUser := makeStage(t, "pre-user", "user_message", map[string]any{"text": "before partition"}, map[string]any{"role": "user", "content": "before partition"})
	r1, err := c.nodes[old].Commit(ctx, preUser, 0, oldHost.token)
	if err != nil {
		t.Fatalf("commit pre-user: %v", err)
	}
	preReq := makePartitionNodeRequest(t, "pre-req", "tc-1", "cmd-pre", 1)
	r2, err := c.nodes[old].Commit(ctx, preReq, r1.Head, oldHost.token)
	if err != nil {
		t.Fatalf("commit pre-req: %v", err)
	}

	var majority []int
	for i := range c.nodes {
		if i != old {
			majority = append(majority, i)
		}
	}
	c.network.partition([]int{old}, majority)
	majHost := c.bindLeaderHost(t, majority, "maj", nil)
	if majHost.term <= oldHost.term || majHost.token == oldHost.token {
		t.Fatalf("majority host did not obtain fresh term/token: old=%+v maj=%+v", oldHost, majHost)
	}

	// Minority old leader must reject business stage commits and must not advance branch head.
	minStage := makeStage(t, "minority-user", "user_message", map[string]any{"text": "isolated write"}, nil)
	minCtx, minCancel := context.WithTimeout(ctx, 1200*time.Millisecond)
	_, minErr := c.nodes[old].Commit(minCtx, minStage, r2.Head, oldHost.token)
	minCancel()
	if minErr == nil {
		t.Fatal("isolated minority old leader committed a business stage")
	}
	if c.hasStage(old, minStage.StageID) || c.branchHead(old) != r2.Head {
		t.Fatalf("isolated minority old leader mutated FSM state: hasStage=%v head=%d want=%d", c.hasStage(old, minStage.StageID), c.branchHead(old), r2.Head)
	}

	// Old activation token must be rejected on the new majority leader.
	majReq := makePartitionNodeRequest(t, "maj-req", "tc-2", "cmd-maj", 2)
	if _, err := c.nodes[majHost.leader].Commit(ctx, majReq, r2.Head, oldHost.token); err == nil {
		t.Fatal("majority leader accepted stale old activation token")
	}

	// Majority leader commits new real business stages (node_request + user_message).
	r3, err := c.nodes[majHost.leader].Commit(ctx, majReq, r2.Head, majHost.token)
	if err != nil {
		t.Fatalf("majority leader failed to commit node_request: %v", err)
	}
	majUser := makeStage(t, "maj-user", "user_message", map[string]any{"text": "majority write"}, map[string]any{"role": "user", "content": "majority write"})
	r4, err := c.nodes[majHost.leader].Commit(ctx, majUser, r3.Head, majHost.token)
	if err != nil {
		t.Fatalf("majority leader failed to commit user_message: %v", err)
	}

	// Heal network and commit a post-heal stage, then assert full convergence across all replicas.
	c.network.setLinks(map[[2]int]bool{})
	healedHost := c.bindLeaderHost(t, all, "healed", &majHost)
	postHeal := makeStage(t, "post-heal", "user_message", map[string]any{"text": "after heal"}, map[string]any{"role": "user", "content": "after heal"})
	r5, healedHost := c.commitWithHost(t, all, "healed-retry", &healedHost, postHeal, r4.Head)

	c.assertReplicaConvergence(t, healedHost.leader, []string{"pre-user", "pre-req", "maj-req", "maj-user", "post-heal"}, []string{"minority-user"}, r5.Head)
}

func TestStableVoterPartitionMatrix(t *testing.T) {
	cases := []struct {
		name        string
		size        int
		groups      []int
		oldMinority bool
	}{
		{"one", 1, []int{1}, false},
		{"two_split", 2, []int{1, 1}, false},
		{"three_majority_keeps_leader", 3, []int{2, 1}, false},
		{"three_majority_replaces_leader", 3, []int{2, 1}, true},
		{"three_isolated", 3, []int{1, 1, 1}, false},
		{"four_majority", 4, []int{3, 1}, true},
		{"four_split", 4, []int{2, 2}, false},
		{"five_majority", 5, []int{3, 2}, true},
		{"five_no_majority", 5, []int{2, 2, 1}, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			c := newPartitionedCluster(t, tc.size)
			var all []int
			for i := 0; i < tc.size; i++ {
				all = append(all, i)
			}
			oldHost := c.bindLeaderHost(t, all, "pre", nil)
			old := oldHost.leader
			ctx := context.Background()

			// Commit real business stages before partitioning.
			preUser := makeStage(t, "pre-user", "user_message", map[string]any{"text": tc.name + "-pre"}, map[string]any{"role": "user", "content": tc.name + "-pre"})
			r1, err := c.nodes[old].Commit(ctx, preUser, 0, oldHost.token)
			if err != nil {
				t.Fatalf("pre-partition user_message failed: %v", err)
			}
			preReq := makePartitionNodeRequest(t, "pre-req", "tc-pre", "cmd-pre", 1)
			r2, err := c.nodes[old].Commit(ctx, preReq, r1.Head, oldHost.token)
			if err != nil {
				t.Fatalf("pre-partition node_request failed: %v", err)
			}
			committedHead := r2.Head
			expectedStages := []string{"pre-user", "pre-req"}
			var rejectedStages []string

			ordered := []int{old}
			for _, i := range all {
				if i != old {
					ordered = append(ordered, i)
				}
			}
			if tc.oldMinority {
				ordered = append(ordered[1:], old)
			}
			var groups [][]int
			for _, count := range tc.groups {
				groups = append(groups, append([]int(nil), ordered[:count]...))
				ordered = ordered[count:]
			}
			c.network.partition(groups...)
			activeHost := oldHost
			for _, group := range groups {
				if len(group) >= tc.size/2+1 {
					leader := c.leader(t, group)
					if !tc.oldMinority && leader != old {
						t.Fatal("healthy majority unnecessarily replaced its leader")
					}
					activeHost = c.bindLeaderHost(t, group, "maj", &oldHost)
					majReq := makePartitionNodeRequest(t, "maj-req", "tc-maj", "cmd-maj", 2)
					rMaj, err := c.nodes[activeHost.leader].Commit(ctx, majReq, committedHead, activeHost.token)
					if err != nil {
						t.Fatalf("majority %v failed to commit business stage: %v", group, err)
					}
					committedHead = rMaj.Head
					expectedStages = append(expectedStages, "maj-req")
				} else {
					for _, i := range group {
						minID := fmt.Sprintf("min-stage-%d", i)
						rejectedStages = append(rejectedStages, minID)
						minStage := makeStage(t, minID, "user_message", map[string]any{"text": "minority"}, nil)
						minCtx, minCancel := context.WithTimeout(ctx, 800*time.Millisecond)
						_, err := c.nodes[i].Commit(minCtx, minStage, r2.Head, oldHost.token)
						minCancel()
						if err == nil {
							t.Fatalf("minority %v committed business stage on replica %d", group, i)
						}
						if c.hasStage(i, minID) {
							t.Fatalf("minority replica %d stored uncommitted stage %s", i, minID)
						}
						if c.branchHead(i) > r2.Head {
							t.Fatalf("minority replica %d advanced branch head past %d to %d", i, r2.Head, c.branchHead(i))
						}
					}
				}
			}
			c.network.setLinks(map[[2]int]bool{})
			healedHost := c.bindLeaderHost(t, all, "healed", &activeHost)
			postHeal := makeStage(t, "post-heal", "user_message", map[string]any{"text": "healed"}, map[string]any{"role": "user", "content": "healed"})
			rPost, healedHost := c.commitWithHost(t, all, "healed-retry", &healedHost, postHeal, committedHead)
			expectedStages = append(expectedStages, "post-heal")

			c.assertReplicaConvergence(t, healedHost.leader, expectedStages, rejectedStages, rPost.Head)

			configuration := c.nodes[healedHost.leader].raft.GetConfiguration()
			if err := configuration.Error(); err != nil {
				t.Fatal(err)
			}
			if len(configuration.Configuration().Servers) != tc.size {
				t.Fatal("partition changed membership without a management operation")
			}
		})
	}
}

func TestPartitionLayerDistinguishesDirectedTraffic(t *testing.T) {
	n, layers := newPartitionNetwork(t, 2)
	n.setLinks(map[[2]int]bool{{0, 1}: true})
	accepted := make(chan net.Conn, 1)
	go func() {
		c, err := layers[0].Accept()
		if err == nil {
			accepted <- c
		}
	}()
	client, err := layers[1].Dial(raft.ServerAddress(layers[0].Addr().String()), time.Second)
	if err != nil {
		t.Fatal("allowed directed connection failed", err)
	}
	defer client.Close()
	var server net.Conn
	select {
	case server = <-accepted:
	case <-time.After(time.Second):
		t.Fatal("allowed direction was not accepted")
	}
	defer server.Close()
	if _, err := client.Write([]byte("ok")); err != nil {
		t.Fatal(err)
	}
	var received [2]byte
	if _, err := io.ReadFull(server, received[:]); err != nil || string(received[:]) != "ok" {
		t.Fatal("allowed direction lost data", err)
	}
	if _, err := server.Write([]byte("blocked")); err == nil {
		t.Fatal("blocked reverse direction delivered data")
	}
}
