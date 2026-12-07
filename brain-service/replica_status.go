package brainservice

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"
)

const ReplicaStatusCapability = "replica-status-v1"
const UndispatchedReleaseCapability = "undispatched-release-v1"
const LeaderReadinessScope = "leader-consensus"

const (
	peerCapabilityProbeTimeout  = 800 * time.Millisecond
	peerCapabilityCacheTTL      = 2 * time.Second
	peerCapabilityColdRetryTTL  = 100 * time.Millisecond
	peerCapabilitySlowProbeMark = 100 * time.Millisecond
	peerCapabilityWarnInterval  = 10 * time.Second
)

type peerCapCacheEntry struct {
	caps        []string
	fetchedAt   time.Time
	nextProbeAt time.Time
	lastWarnAt  time.Time
}

// ReplicaIndexes names distinct progress positions. In particular, dispatch to
// the FSM is not proof that the application has consumed a command, and Raft
// barriers do not advance the application's last command/configuration index.
type ReplicaIndexes struct {
	RaftLastIndex       uint64 `json:"raftLastIndex"`
	RaftCommitIndex     uint64 `json:"raftCommitIndex"`
	RaftDispatchedIndex uint64 `json:"raftDispatchedIndex"`
	FSMIndex            uint64 `json:"fsmAppliedIndex"`
	ConfigIndex         uint64 `json:"committedConfigIndex"`
}

type ObservedLeadership struct {
	ReplicaID string `json:"replicaId"`
	Term      uint64 `json:"term"`
	Index     uint64 `json:"index"`
}

// ReplicaStatusView has the same local, non-authoritative meaning on every
// role. It intentionally has no readiness boolean or execution credential.
type ReplicaStatusView struct {
	ClusterID           string             `json:"clusterId"`
	ReplicaID           string             `json:"replicaId"`
	Role                string             `json:"role"`
	Term                uint64             `json:"term"`
	LeaderID            string             `json:"leaderId"`
	LeaderURL           string             `json:"leaderUrl"`
	LeaderHostURL       string             `json:"leaderHostUrl,omitempty"`
	PeerHostURLs        []string           `json:"peerHostUrls"`
	ClusterSize         int                `json:"clusterSize,omitempty"`
	Consistency         string             `json:"consistency"`
	QuorumCheck         string             `json:"quorumCheck"`
	ProtocolVersion     int                `json:"protocolVersion"`
	Capabilities        []string           `json:"capabilities"`
	Indexes             ReplicaIndexes     `json:"indexes"`
	ConfirmedLeadership ObservedLeadership `json:"confirmedLeadership"`
	Activation          *HostActivation    `json:"activation,omitempty"`
	Retiring            bool               `json:"retiring"`
}

func consensusCapabilities() []string {
	return []string{
		HostActivationCapability,
		HostLeaseCapability,
		NodesRegistryCapability,
		ContextCompactionCapability,
		McpCtrlCompactionCapability,
		CredentialsRegistryCapability,
		"applied-stream-v1",
		"stable-message-id-v1",
		ReplicaStatusCapability,
		UndispatchedReleaseCapability,
	}
}

func baselineClusterCapabilities() []string {
	return []string{
		HostActivationCapability,
		HostLeaseCapability,
		NodesRegistryCapability,
		"applied-stream-v1",
		"stable-message-id-v1",
		ReplicaStatusCapability,
	}
}

func buildPeerHTTPClient(cfg Config) (*http.Client, error) {
	tlsCfg, err := BuildPeerHTTPClientTLSConfig(cfg.HTTPTLS, cfg.RaftTLS)
	if err != nil {
		return nil, err
	}
	tr := &http.Transport{
		MaxIdleConnsPerHost: 4,
		IdleConnTimeout:     30 * time.Second,
		TLSClientConfig:     tlsCfg,
	}
	return &http.Client{
		Timeout:   peerCapabilityProbeTimeout,
		Transport: tr,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}, nil
}

func (s *Service) voterPeers() []Peer {
	s.fsm.mu.RLock()
	members := cloneClusterMembers(s.fsm.data.Cluster.Members)
	legacyDir := cloneDirectory(s.fsm.data.Cluster.Directory)
	s.fsm.mu.RUnlock()

	dir := s.peerDirectory(legacyDir)
	if len(members) > 0 {
		voters := make([]Peer, 0, len(members))
		for _, m := range members {
			if m.Suffrage != "voter" {
				continue
			}
			if p, ok := dir[m.ID]; ok {
				voters = append(voters, p)
			} else {
				voters = append(voters, Peer{ID: m.ID, RaftAddress: m.RaftAddress})
			}
		}
		if len(voters) > 0 {
			return voters
		}
	}
	out := make([]Peer, len(s.cfg.Peers))
	copy(out, s.cfg.Peers)
	return out
}

func (s *Service) executePeerCapabilityProbe(peer Peer, baseURL string) {
	probeStart := time.Now()
	stampFailedAttempt := func(reason string) {
		now := time.Now()
		elapsed := now.Sub(probeStart)
		s.peerCapsMu.Lock()
		if s.peerCaps == nil {
			s.peerCaps = map[string]peerCapCacheEntry{}
		}
		prev := s.peerCaps[peer.ID]
		// Preserve cached capabilities on transient failures and apply the full 2s
		// cooldown whenever the peer was already observed OR the probe stalled (>=100ms,
		// e.g. blackholed/partitioned peer). For a never-observed peer that fails fast
		// (e.g. startup ECONNREFUSED before its HTTP listener binds), use a short 100ms
		// retry window so cluster capabilities converge immediately after boot.
		cooldown := peerCapabilityColdRetryTTL
		if len(prev.caps) > 0 || elapsed >= peerCapabilitySlowProbeMark {
			cooldown = peerCapabilityCacheTTL
		}
		prev.nextProbeAt = now.Add(cooldown)
		if s.cfg.LogOutput != nil && (s.ctx == nil || s.ctx.Err() == nil) &&
			(prev.lastWarnAt.IsZero() || now.Sub(prev.lastWarnAt) >= peerCapabilityWarnInterval) {
			prev.lastWarnAt = now
			_, _ = fmt.Fprintf(s.cfg.LogOutput, "[WARN] brain-service peer capability probe failed (peer=%s url=%s): %s\n", peer.ID, baseURL, reason)
		}
		s.peerCaps[peer.ID] = prev
		s.peerCapsMu.Unlock()
	}
	baseCtx := s.ctx
	if baseCtx == nil {
		baseCtx = context.Background()
	}
	probeCtx, cancel := context.WithTimeout(baseCtx, peerCapabilityProbeTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(probeCtx, http.MethodGet, baseURL+"/v1/replica/status", nil)
	if err != nil {
		stampFailedAttempt(fmt.Sprintf("build request: %v", err))
		return
	}
	req.Header.Set("Authorization", "Bearer "+s.cfg.BearerToken)
	resp, err := s.peerHTTPClient.Do(req)
	if err != nil {
		stampFailedAttempt(err.Error())
		return
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		stampFailedAttempt(fmt.Sprintf("unexpected HTTP status %d", resp.StatusCode))
		return
	}
	var view ReplicaStatusView
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&view); err != nil {
		stampFailedAttempt(fmt.Sprintf("decode response: %v", err))
		return
	}
	if len(view.Capabilities) == 0 {
		stampFailedAttempt("empty capabilities list")
		return
	}
	caps := cloneStrings(view.Capabilities)
	now := time.Now()
	s.peerCapsMu.Lock()
	if s.peerCaps == nil {
		s.peerCaps = map[string]peerCapCacheEntry{}
	}
	prev := s.peerCaps[peer.ID]
	s.peerCaps[peer.ID] = peerCapCacheEntry{
		caps:        caps,
		fetchedAt:   now,
		nextProbeAt: now.Add(peerCapabilityCacheTTL),
		lastWarnAt:  prev.lastWarnAt,
	}
	s.peerCapsMu.Unlock()
}

func (s *Service) probePeerCapabilities(ctx context.Context, peer Peer, force bool) ([]string, bool) {
	baseURL := strings.TrimRight(strings.TrimSpace(peer.HTTPURL), "/")
	if baseURL == "" || s.peerHTTPClient == nil {
		return nil, false
	}
	if ctx == nil {
		ctx = s.ctx
	}
	if ctx == nil {
		ctx = context.Background()
	}

	s.peerCapsMu.Lock()
	if s.peerProbesClosed || (s.ctx != nil && s.ctx.Err() != nil) {
		s.peerCapsMu.Unlock()
		return nil, false
	}
	if s.peerProbeInFlight == nil {
		s.peerProbeInFlight = map[string]chan struct{}{}
	}
	ch, inFlight := s.peerProbeInFlight[peer.ID]
	if !inFlight {
		if !force {
			if entry, ok := s.peerCaps[peer.ID]; ok && time.Now().Before(entry.nextProbeAt) {
				caps := cloneStrings(entry.caps)
				s.peerCapsMu.Unlock()
				return caps, len(caps) > 0
			}
		}
		ch = make(chan struct{})
		s.peerProbeInFlight[peer.ID] = ch
		s.peerProbeWG.Add(1)
		go func() {
			defer s.peerProbeWG.Done()
			defer func() {
				s.peerCapsMu.Lock()
				if s.peerProbeInFlight[peer.ID] == ch {
					delete(s.peerProbeInFlight, peer.ID)
				}
				close(ch)
				s.peerCapsMu.Unlock()
			}()
			s.executePeerCapabilityProbe(peer, baseURL)
		}()
	}
	s.peerCapsMu.Unlock()

	select {
	case <-ch:
		s.peerCapsMu.Lock()
		entry := s.peerCaps[peer.ID]
		s.peerCapsMu.Unlock()
		if len(entry.caps) > 0 {
			return cloneStrings(entry.caps), true
		}
		return nil, false
	case <-ctx.Done():
		return nil, false
	}
}

func (s *Service) probePeersConcurrent(ctx context.Context, peers []Peer, force bool) {
	if len(peers) == 0 {
		return
	}
	var wg sync.WaitGroup
	for _, p := range peers {
		p := p
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, _ = s.probePeerCapabilities(ctx, p, force)
		}()
	}
	wg.Wait()
}

func (s *Service) refreshPeerCapabilitiesLoop(ctx context.Context) {
	defer close(s.capRefreshDone)
	refreshOnce := func() {
		voters := s.voterPeers()
		remote := make([]Peer, 0, len(voters))
		for _, p := range voters {
			if p.ID == s.cfg.ReplicaID || strings.TrimSpace(p.HTTPURL) == "" {
				continue
			}
			remote = append(remote, p)
		}
		if len(remote) == 0 {
			return
		}
		s.probePeersConcurrent(ctx, remote, true)
	}

	// Immediate warmup on startup across all replicas (leader and followers).
	refreshOnce()

	ticker := time.NewTicker(peerCapabilityCacheTTL)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			refreshOnce()
		}
	}
}

// effectiveClusterCapabilities computes the intersection of capabilities across
// all Raft voters. Single-voter clusters return local consensusCapabilities()
// without any network calls. Unreachable remote voters reuse cached capabilities
// if previously observed, or conservatively fall back to baselineClusterCapabilities().
func (s *Service) effectiveClusterCapabilities(ctx context.Context) []string {
	local := consensusCapabilities()
	voters := s.voterPeers()
	remote := make([]Peer, 0, len(voters))
	for _, p := range voters {
		if p.ID == s.cfg.ReplicaID {
			continue
		}
		remote = append(remote, p)
	}
	if len(remote) == 0 {
		return local
	}

	now := time.Now()
	toProbe := make([]Peer, 0, len(remote))
	s.peerCapsMu.Lock()
	for _, p := range remote {
		entry, ok := s.peerCaps[p.ID]
		if !ok || now.After(entry.nextProbeAt) {
			toProbe = append(toProbe, p)
		}
	}
	s.peerCapsMu.Unlock()

	if len(toProbe) > 0 {
		if ctx == nil {
			ctx = s.ctx
		}
		s.probePeersConcurrent(ctx, toProbe, false)
	}

	allowed := make(map[string]bool, len(local))
	for _, c := range local {
		allowed[c] = true
	}

	s.peerCapsMu.Lock()
	for _, p := range remote {
		var caps []string
		if entry, ok := s.peerCaps[p.ID]; ok && len(entry.caps) > 0 {
			caps = entry.caps
		} else {
			caps = baselineClusterCapabilities()
		}
		peerSet := make(map[string]bool, len(caps))
		for _, c := range caps {
			peerSet[c] = true
		}
		for c := range allowed {
			if !peerSet[c] {
				delete(allowed, c)
			}
		}
	}
	s.peerCapsMu.Unlock()

	out := make([]string, 0, len(allowed))
	for _, c := range local {
		if allowed[c] {
			out = append(out, c)
		}
	}
	return out
}

func (s *Service) requireClusterCapability(ctx context.Context, capName string) error {
	for _, c := range s.effectiveClusterCapabilities(ctx) {
		if c == capName {
			return nil
		}
	}
	return &ProtocolError{
		Code:    "CAPABILITY_NOT_CLUSTER_WIDE",
		Message: fmt.Sprintf("cluster capability %q is not supported by all Raft voters", capName),
	}
}

// ReplicaStatus performs no leader verification, barrier, proxying or writes.
// Raft counters and the locked application snapshot are sampled separately;
// this is a best-effort observation, never a linearizable cluster snapshot.
func (s *Service) ReplicaStatus() ReplicaStatusView {
	_, leaderID := s.raft.LeaderWithID()
	view := ReplicaStatusView{ClusterID: s.cfg.ClusterID, ReplicaID: s.cfg.ReplicaID,
		Role: strings.ToLower(s.raft.State().String()), Term: s.raft.CurrentTerm(), LeaderID: string(leaderID),
		Consistency: "local", QuorumCheck: "not-performed", ProtocolVersion: ProtocolVersion,
		Capabilities: consensusCapabilities(), PeerHostURLs: []string{}}
	s.fsm.mu.RLock()
	legacyDirectory := cloneDirectory(s.fsm.data.Cluster.Directory)
	memberCount := len(s.fsm.data.Cluster.Members)
	l := s.fsm.data.Leadership
	view.ConfirmedLeadership = ObservedLeadership{ReplicaID: l.ReplicaID, Term: l.Term, Index: l.Index}
	view.Activation = publicActivation(s.fsm.data.HostActivation)
	view.Indexes.FSMIndex = s.fsm.data.Index
	view.Indexes.ConfigIndex = s.fsm.data.Cluster.CommittedConfigIndex
	s.fsm.mu.RUnlock()
	if memberCount <= 0 {
		memberCount = len(s.cfg.Peers)
	}
	if memberCount <= 0 {
		memberCount = 1
	}
	view.ClusterSize = memberCount
	directory := s.peerDirectory(legacyDirectory)
	if peer, ok := directory[string(leaderID)]; ok {
		view.LeaderURL, view.LeaderHostURL = peer.HTTPURL, peer.HostURL
	}
	hosts := map[string]bool{}
	for _, peer := range directory {
		for _, address := range []string{peer.HostURL, peer.PreviousHostURL} {
			if address != "" {
				hosts[address] = true
			}
		}
	}
	for address := range hosts {
		view.PeerHostURLs = append(view.PeerHostURLs, address)
	}
	sort.Strings(view.PeerHostURLs)
	view.Indexes.RaftLastIndex = s.raft.LastIndex()
	view.Indexes.RaftCommitIndex = s.raft.CommitIndex()
	view.Indexes.RaftDispatchedIndex = s.raft.AppliedIndex()
	return view
}
