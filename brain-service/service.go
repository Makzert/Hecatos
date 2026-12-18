package brainservice

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/hashicorp/go-hclog"
	"github.com/hashicorp/raft"
	raftbolt "github.com/hashicorp/raft-boltdb/v2"
	bbolt "go.etcd.io/bbolt"
)

type Peer struct {
	ID              string `json:"id"`
	RaftAddress     string `json:"raftAddress"`
	HTTPURL         string `json:"httpUrl"`
	HostURL         string `json:"hostUrl,omitempty"`
	PreviousHTTPURL string `json:"previousHttpUrl,omitempty"`
	PreviousHostURL string `json:"previousHostUrl,omitempty"`
}
type Config struct {
	ClusterID          string         `json:"clusterId"`
	ReplicaID          string         `json:"replicaId"`
	DataDir            string         `json:"dataDir"`
	RaftAddress        string         `json:"raftAddress"`
	HTTPAddress        string         `json:"httpAddress"`
	Peers              []Peer         `json:"peers"`
	BearerToken        string         `json:"-"`
	StartupMode        string         `json:"startupMode,omitempty"`
	Bootstrap          bool           `json:"bootstrap"`
	AllowSingleNode    bool           `json:"allowSingleNode,omitempty"`
	ApplyTimeout       time.Duration  `json:"-"`
	HeartbeatTimeout   time.Duration  `json:"-"`
	ElectionTimeout    time.Duration  `json:"-"`
	LeaderLeaseTimeout time.Duration  `json:"-"`
	SnapshotThreshold  uint64         `json:"snapshotThreshold,omitempty"`
	MaxRequestBytes    int64          `json:"maxRequestBytes,omitempty"`
	RaftTLS            *RaftTLSConfig `json:"raftTls,omitempty"`
	HTTPTLS            *HTTPTLSConfig `json:"httpTls,omitempty"`
	LogOutput          io.Writer      `json:"-"`
	streamLayer        raft.StreamLayer
}
type Service struct {
	cfg               Config
	raft              *raft.Raft
	fsm               *FSM
	bolt              *raftbolt.BoltStore
	transport         *raft.NetworkTransport
	ctx               context.Context
	cancel            context.CancelFunc
	done              chan struct{}
	waitMu            sync.Mutex
	closing           bool
	inFlight          int
	drained           chan struct{}
	closeOnce         sync.Once
	closeErr          error
	requestSlots      chan struct{}
	streamSlots       chan struct{}
	barrierMu         sync.Mutex
	lastBarrierTerm   uint64
	lastBarrierIndex  uint64
	leaseClockMu      sync.Mutex
	leaderMonoTerm    uint64
	leaderMonoIndex   uint64
	leaderMonoStart   time.Time
	peerHTTPClient    *http.Client
	peerCapsMu        sync.Mutex
	peerCaps          map[string]peerCapCacheEntry
	peerProbeInFlight map[string]chan struct{}
	peerProbesClosed  bool
	peerProbeWG       sync.WaitGroup
	capRefreshDone    chan struct{}
}
type LeadershipView struct {
	ClusterID            string          `json:"clusterId"`
	ReplicaID            string          `json:"replicaId"`
	Role                 string          `json:"role"`
	LeaderURL            string          `json:"leaderUrl"`
	LeaderHostURL        string          `json:"leaderHostUrl,omitempty"`
	PeerHostURLs         []string        `json:"peerHostUrls,omitempty"`
	ClusterSize          int             `json:"clusterSize,omitempty"`
	OwnerToken           string          `json:"ownerToken,omitempty"`
	Index                uint64          `json:"index"`
	Term                 uint64          `json:"term"`
	AppliedIndex         uint64          `json:"appliedIndex"`
	RaftCommitIndex      uint64          `json:"raftCommitIndex"`
	RaftDispatchedIndex  uint64          `json:"raftDispatchedIndex"`
	FSMIndex             uint64          `json:"fsmAppliedIndex"`
	ConfigIndex          uint64          `json:"committedConfigIndex"`
	Consistency          string          `json:"consistency"`
	ProtocolVersion      int             `json:"protocolVersion"`
	Ready                bool            `json:"ready"`
	ReadyScope           string          `json:"readyScope"`
	Retiring             bool            `json:"retiring,omitempty"`
	Activation           *HostActivation `json:"activation,omitempty"`
	ServerNowUnixMs      int64           `json:"serverNowUnixMs,omitempty"`
	HostLeaseRemainingMs *int64          `json:"hostLeaseRemainingMs,omitempty"`
	Capabilities         []string        `json:"capabilities"`
}

func Open(cfg Config) (*Service, error) {
	if cfg.ClusterID == "" || cfg.ReplicaID == "" || cfg.DataDir == "" || cfg.RaftAddress == "" {
		return nil, errors.New("clusterId, replicaId, dataDir and raftAddress required")
	}
	if cfg.BearerToken == "" {
		return nil, errors.New("a nonempty HTTP bearer token is required")
	}
	if len(cfg.Peers) > 0 {
		cfg.Peers = append([]Peer(nil), cfg.Peers...)
	}
	if err := prepareClusterConfig(&cfg); err != nil {
		return nil, err
	}
	if err := validateRaftTransportSecurity(&cfg); err != nil {
		return nil, err
	}
	if err := ValidateHTTPTransportSecurity(&cfg); err != nil {
		return nil, err
	}
	peerHTTPClient, err := buildPeerHTTPClient(cfg)
	if err != nil {
		return nil, err
	}
	addr, err := net.ResolveTCPAddr("tcp", cfg.RaftAddress)
	if err != nil {
		return nil, err
	}
	singleNode := len(cfg.Peers) == 1 && cfg.AllowSingleNode
	if addr.Port == 0 && !singleNode {
		return nil, errors.New("ephemeral raftAddress port :0 is only allowed in single-node mode")
	}
	if cfg.ApplyTimeout <= 0 {
		cfg.ApplyTimeout = 5 * time.Second
	}
	if singleNode {
		if cfg.HeartbeatTimeout <= 0 {
			cfg.HeartbeatTimeout = 100 * time.Millisecond
		}
		if cfg.ElectionTimeout <= 0 {
			cfg.ElectionTimeout = 100 * time.Millisecond
		}
		if cfg.LeaderLeaseTimeout <= 0 {
			cfg.LeaderLeaseTimeout = 50 * time.Millisecond
		}
	}
	if cfg.MaxRequestBytes <= 0 {
		cfg.MaxRequestBytes = 16 << 20
	}
	if cfg.LogOutput == nil {
		cfg.LogOutput = io.Discard
	}
	if err := os.MkdirAll(cfg.DataDir, 0700); err != nil {
		return nil, err
	}
	if err := ensureDirectoryIdentity(cfg); err != nil {
		return nil, err
	}
	bolt, err := raftbolt.New(raftbolt.Options{
		Path:        filepath.Join(cfg.DataDir, "raft.db"),
		BoltOptions: &bbolt.Options{Timeout: 1500 * time.Millisecond},
	})
	if err != nil {
		return nil, err
	}
	cleanupBolt := true
	defer func() {
		if cleanupBolt {
			_ = bolt.Close()
		}
	}()
	snapshots, err := raft.NewFileSnapshotStore(cfg.DataDir, 3, cfg.LogOutput)
	if err != nil {
		return nil, err
	}
	var transport *raft.NetworkTransport
	if cfg.streamLayer != nil {
		transport = raft.NewNetworkTransport(cfg.streamLayer, 5, cfg.ApplyTimeout, cfg.LogOutput)
	} else if cfg.RaftTLS.enabled() {
		var advertise net.Addr = addr
		if addr.Port == 0 {
			advertise = nil
		}
		layer, layerErr := newTLSRaftStreamLayer(cfg.RaftAddress, advertise, cfg.RaftTLS)
		if layerErr != nil {
			return nil, layerErr
		}
		transport = raft.NewNetworkTransport(layer, 5, cfg.ApplyTimeout, cfg.LogOutput)
	} else {
		var advertise net.Addr = addr
		if addr.Port == 0 {
			advertise = nil
		}
		transport, err = raft.NewTCPTransport(cfg.RaftAddress, advertise, 5, cfg.ApplyTimeout, cfg.LogOutput)
	}
	if err != nil {
		return nil, err
	}
	cleanupTransport := true
	defer func() {
		if cleanupTransport {
			_ = transport.Close()
		}
	}()
	if addr.Port == 0 && cfg.streamLayer == nil {
		actual := string(transport.LocalAddr())
		cfg.RaftAddress = actual
		cfg.Peers[0].RaftAddress = actual
	}
	rc := raft.DefaultConfig()
	rc.LocalID = raft.ServerID(cfg.ReplicaID)
	rc.Logger = hclog.New(&hclog.LoggerOptions{Name: "brain-raft", Output: cfg.LogOutput, Level: hclog.Warn})
	if cfg.HeartbeatTimeout > 0 {
		rc.HeartbeatTimeout = cfg.HeartbeatTimeout
	}
	if cfg.ElectionTimeout > 0 {
		rc.ElectionTimeout = cfg.ElectionTimeout
	}
	if cfg.LeaderLeaseTimeout > 0 {
		rc.LeaderLeaseTimeout = cfg.LeaderLeaseTimeout
	}
	if cfg.SnapshotThreshold > 0 {
		rc.SnapshotThreshold = cfg.SnapshotThreshold
	}
	rc.SnapshotInterval = 20 * time.Second
	fsm := NewFSM(cfg.ClusterID)
	node, err := raft.NewRaft(rc, fsm, bolt, bolt, snapshots, transport)
	if err != nil {
		return nil, err
	}
	existing, err := raft.HasExistingState(bolt, bolt, snapshots)
	if err != nil {
		_ = node.Shutdown().Error()
		return nil, err
	}
	if err = checkStartupState(&cfg, existing); err != nil {
		_ = node.Shutdown().Error()
		return nil, err
	}
	if cfg.StartupMode == "bootstrap" && !existing {
		servers := make([]raft.Server, 0, len(cfg.Peers))
		for _, p := range cfg.Peers {
			servers = append(servers, raft.Server{ID: raft.ServerID(p.ID), Address: raft.ServerAddress(p.RaftAddress), Suffrage: raft.Voter})
		}
		if err = node.BootstrapCluster(raft.Configuration{Servers: servers}).Error(); err != nil {
			_ = node.Shutdown().Error()
			return nil, err
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	s := &Service{
		cfg:               cfg,
		raft:              node,
		fsm:               fsm,
		bolt:              bolt,
		transport:         transport,
		ctx:               ctx,
		cancel:            cancel,
		done:              make(chan struct{}),
		requestSlots:      make(chan struct{}, 32),
		streamSlots:       make(chan struct{}, 16),
		peerHTTPClient:    peerHTTPClient,
		peerCaps:          map[string]peerCapCacheEntry{},
		peerProbeInFlight: map[string]chan struct{}{},
		capRefreshDone:    make(chan struct{}),
	}
	cleanupBolt = false
	cleanupTransport = false
	go s.monitorLeadership(ctx)
	go s.refreshPeerCapabilitiesLoop(ctx)
	return s, nil
}
func (s *Service) RaftAddress() string { return s.cfg.RaftAddress }
func (s *Service) waitFuture(ctx context.Context, f raft.Future) error {
	s.waitMu.Lock()
	if s.closing {
		s.waitMu.Unlock()
		return raft.ErrRaftShutdown
	}
	s.inFlight++
	s.waitMu.Unlock()
	done := make(chan error, 1)
	go func() {
		defer func() {
			s.waitMu.Lock()
			s.inFlight--
			if s.inFlight == 0 && s.drained != nil {
				close(s.drained)
				s.drained = nil
			}
			s.waitMu.Unlock()
		}()
		done <- f.Error()
	}()
	select {
	case err := <-done:
		return err
	case <-ctx.Done():
		return ctx.Err()
	case <-s.ctx.Done():
		return raft.ErrRaftShutdown
	}
}
func shouldLogMonitorLeadershipErr(err error) bool {
	if err == nil {
		return false
	}
	return !errors.Is(err, context.Canceled) && !errors.Is(err, context.DeadlineExceeded) && !errors.Is(err, raft.ErrRaftShutdown)
}

func (s *Service) logMonitorLeadershipWarn(lastLog *time.Time, now time.Time, format string, args ...any) {
	if !lastLog.IsZero() && now.Sub(*lastLog) < 5*time.Second {
		return
	}
	*lastLog = now
	out := s.cfg.LogOutput
	if out == nil {
		out = os.Stderr
	}
	_, _ = fmt.Fprintf(out, format+"\n", args...)
}

func (s *Service) monitorLeadership(ctx context.Context) {
	defer close(s.done)
	ticker := time.NewTicker(40 * time.Millisecond)
	defer ticker.Stop()
	var lastErrLog time.Time
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		if s.raft.State() != raft.Leader {
			continue
		}
		term := s.raft.CurrentTerm()
		s.fsm.mu.RLock()
		current := s.fsm.data.Leadership
		s.fsm.mu.RUnlock()
		if current.Term == term && current.ReplicaID == s.cfg.ReplicaID {
			continue
		}
		c := command{Type: "begin_leadership", ClusterID: s.cfg.ClusterID, ReplicaID: s.cfg.ReplicaID, ExpectedTerm: term}
		b, err := marshalJSON(c)
		if err != nil {
			s.logMonitorLeadershipWarn(&lastErrLog, time.Now(), "[WARN] brain-service monitorLeadership marshal begin_leadership failed (term=%d): %v", term, err)
			continue
		}
		future := s.raft.Apply(b, s.cfg.ApplyTimeout)
		if err := s.waitFuture(ctx, future); shouldLogMonitorLeadershipErr(err) {
			s.logMonitorLeadershipWarn(&lastErrLog, time.Now(), "[WARN] brain-service monitorLeadership begin_leadership apply failed (term=%d): %v", term, err)
		}
	}
}
func (s *Service) currentLeadership() Leadership {
	s.fsm.mu.RLock()
	defer s.fsm.mu.RUnlock()
	return s.fsm.data.Leadership
}
func (s *Service) isSingleVoterCluster() bool {
	if len(s.voterPeers()) != 1 {
		return false
	}
	cfgFuture := s.raft.GetConfiguration()
	if err := cfgFuture.Error(); err != nil {
		return false
	}
	voters := 0
	for _, srv := range cfgFuture.Configuration().Servers {
		if srv.Suffrage == raft.Voter {
			voters++
		}
	}
	return voters == 1
}
func (s *Service) recordBarrierApplied(term, index uint64) {
	if term == 0 || index == 0 {
		return
	}
	s.barrierMu.Lock()
	if term > s.lastBarrierTerm {
		s.lastBarrierTerm = term
		s.lastBarrierIndex = index
	} else if term == s.lastBarrierTerm && index > s.lastBarrierIndex {
		s.lastBarrierIndex = index
	}
	s.barrierMu.Unlock()
}
func (s *Service) checkLeaderBarredState() error {
	l := s.currentLeadership()
	if s.raft.State() != raft.Leader || l.Term != s.raft.CurrentTerm() || l.ReplicaID != s.cfg.ReplicaID || l.OwnerToken == "" {
		return &ProtocolError{"LEADERSHIP_NOT_READY", "current-term BeginLeadership is not confirmed"}
	}
	s.fsm.mu.RLock()
	committedConfigIndex := s.fsm.data.Cluster.CommittedConfigIndex
	s.fsm.mu.RUnlock()
	if committedConfigIndex == 0 {
		return fmt.Errorf("confirmed configuration is not installed in FSM")
	}
	return nil
}
func (s *Service) strictBarrierAfterVerify(ctx context.Context) error {
	barrierPreTerm := s.raft.CurrentTerm()
	bf := s.raft.Barrier(s.cfg.ApplyTimeout)
	if err := s.waitFuture(ctx, bf); err != nil {
		return err
	}
	if idxFuture, ok := bf.(raft.IndexFuture); ok {
		bIdx := idxFuture.Index()
		afterState := s.raft.State()
		afterTerm := s.raft.CurrentTerm()
		if bIdx > 0 && afterState == raft.Leader && afterTerm > 0 && afterTerm == barrierPreTerm {
			s.recordBarrierApplied(afterTerm, bIdx)
		}
	}
	return s.checkLeaderBarredState()
}
func (s *Service) barrier(ctx context.Context) error {
	if s.isSingleVoterCluster() {
		return s.fastBarrier(ctx)
	}
	if s.raft.State() != raft.Leader {
		return &ProtocolError{"NOT_LEADER", "this replica is not the leader"}
	}
	if err := s.waitFuture(ctx, s.raft.VerifyLeader()); err != nil {
		return err
	}
	return s.strictBarrierAfterVerify(ctx)
}
func (s *Service) fastBarrier(ctx context.Context) error {
	if s.raft.State() != raft.Leader {
		return &ProtocolError{"NOT_LEADER", "this replica is not the leader"}
	}
	preTerm := s.raft.CurrentTerm()
	if err := s.waitFuture(ctx, s.raft.VerifyLeader()); err != nil {
		return err
	}
	postTerm := s.raft.CurrentTerm()
	commitIdx := s.raft.CommitIndex()
	state := s.raft.State()

	s.fsm.mu.RLock()
	fsmIdx := s.fsm.data.Index
	l := s.fsm.data.Leadership
	committedConfigIndex := s.fsm.data.Cluster.CommittedConfigIndex
	s.fsm.mu.RUnlock()

	s.barrierMu.Lock()
	bTerm := s.lastBarrierTerm
	bIdx := s.lastBarrierIndex
	s.barrierMu.Unlock()

	drainedIdx := fsmIdx
	if bTerm == preTerm && bIdx > drainedIdx {
		drainedIdx = bIdx
	}

	if preTerm > 0 &&
		state == raft.Leader &&
		postTerm == preTerm &&
		commitIdx > 0 &&
		drainedIdx >= commitIdx &&
		l.Term == preTerm &&
		l.ReplicaID == s.cfg.ReplicaID &&
		l.OwnerToken != "" &&
		committedConfigIndex > 0 &&
		s.raft.State() == raft.Leader &&
		s.raft.CurrentTerm() == preTerm {
		return nil
	}
	return s.strictBarrierAfterVerify(ctx)
}
func (s *Service) Leadership(ctx context.Context) (LeadershipView, error) {
	observed := s.ReplicaStatus()
	view := LeadershipView{ClusterID: observed.ClusterID, ReplicaID: observed.ReplicaID,
		Role: observed.Role, Term: observed.Term, LeaderURL: observed.LeaderURL,
		LeaderHostURL: observed.LeaderHostURL, PeerHostURLs: observed.PeerHostURLs,
		ClusterSize:  observed.ClusterSize,
		AppliedIndex: observed.Indexes.RaftDispatchedIndex, RaftDispatchedIndex: observed.Indexes.RaftDispatchedIndex,
		RaftCommitIndex: observed.Indexes.RaftCommitIndex, FSMIndex: observed.Indexes.FSMIndex,
		ConfigIndex: observed.Indexes.ConfigIndex, Consistency: observed.Consistency,
		ProtocolVersion: observed.ProtocolVersion, Capabilities: observed.Capabilities, ReadyScope: LeaderReadinessScope}
	if view.Role != "leader" {
		return view, nil
	}
	if err := s.fastBarrier(ctx); err != nil {
		return view, err
	}
	s.fsm.mu.RLock()
	l := s.fsm.data.Leadership
	view.Activation = publicActivation(s.fsm.data.HostActivation)
	view.FSMIndex = s.fsm.data.Index
	view.ConfigIndex = s.fsm.data.Cluster.CommittedConfigIndex
	if n := len(s.fsm.data.Cluster.Members); n > 0 {
		view.ClusterSize = n
	}
	s.fsm.mu.RUnlock()
	if s.raft.State() != raft.Leader || l.Term != s.raft.CurrentTerm() || l.ReplicaID != s.cfg.ReplicaID {
		return view, &ProtocolError{"LEADERSHIP_NOT_READY", "leadership changed during state read"}
	}
	view.Index = l.Index
	view.Term = l.Term
	view.AppliedIndex = s.raft.AppliedIndex()
	view.RaftCommitIndex = s.raft.CommitIndex()
	view.RaftDispatchedIndex = view.AppliedIndex
	view.Consistency = "leader-barrier"
	nowMs := s.nextLeaseNowMs()
	view.ServerNowUnixMs = nowMs
	if a := view.Activation; a != nil && !a.Retired && a.Term == l.Term && a.LeadershipIndex == l.Index && a.LeaseExpiresUnixMs > 0 {
		diff := a.LeaseExpiresUnixMs - nowMs
		var rem int64
		if diff >= 0 {
			rem = diff + 1
		}
		view.HostLeaseRemainingMs = &rem
	}
	view.Capabilities = s.effectiveClusterCapabilities(ctx)
	view.Ready = true
	return view, nil
}
func (s *Service) checkPostCommitLeader(token string) error {
	if s.raft.State() != raft.Leader {
		return &ProtocolError{"LEADERSHIP_NOT_READY", "leadership changed before acknowledgement"}
	}
	s.fsm.mu.RLock()
	valid := s.fsm.data.Leadership.Term == s.raft.CurrentTerm() && s.fsm.validExecutionTokenLocked(token)
	s.fsm.mu.RUnlock()
	if !valid {
		return &ProtocolError{"LEADERSHIP_NOT_READY", "leadership changed before acknowledgement"}
	}
	return nil
}
func (s *Service) apply(ctx context.Context, c command) (*applyResult, error) {
	if err := s.fastBarrier(ctx); err != nil {
		return nil, err
	}
	return s.applyAfterBarrier(ctx, c)
}
func (s *Service) applyAfterBarrier(ctx context.Context, c command) (*applyResult, error) {
	nowMs := s.nextLeaseNowMs()
	s.fsm.mu.RLock()
	authErr := s.fsm.validExecutionTokenAtLocked(c.OwnerToken, nowMs, false)
	s.fsm.mu.RUnlock()
	if authErr != nil {
		return nil, authErr
	}
	c.NowUnixMs = nowMs
	b, err := marshalJSON(c)
	if err != nil {
		return nil, err
	}
	future := s.raft.Apply(b, s.cfg.ApplyTimeout)
	if err = s.waitFuture(ctx, future); err != nil {
		return nil, err
	}
	result, ok := future.Response().(*applyResult)
	if !ok {
		return nil, errors.New("invalid FSM result")
	}
	if result.Err != nil {
		return nil, result.Err
	}
	if err := s.checkPostCommitLeader(c.OwnerToken); err != nil {
		return nil, err
	}
	return result, nil
}
func (s *Service) Commit(ctx context.Context, stage Stage, head uint64, token string) (Receipt, error) {
	if err := s.fastBarrier(ctx); err != nil {
		return Receipt{}, err
	}
	if isUndispatchedReleaseStage(stage) {
		if err := s.requireClusterCapability(ctx, UndispatchedReleaseCapability); err != nil {
			return Receipt{}, err
		}
	}
	r, err := s.applyAfterBarrier(ctx, command{Type: "append_stage", Stage: &stage, ExpectedHead: head, OwnerToken: token})
	if err != nil {
		return Receipt{}, err
	}
	return cloneReceipt(*r.Receipt), nil
}
func (s *Service) CreateSession(ctx context.Context, session Session, token string) (Session, error) {
	r, err := s.apply(ctx, command{Type: "create_session", Session: &session, OwnerToken: token})
	if err != nil {
		return Session{}, err
	}
	return cloneSession(*r.Session), nil
}
func (s *Service) CompactHistory(ctx context.Context, req CompactRequest, token string) (CompactResult, error) {
	if err := s.barrier(ctx); err != nil {
		return CompactResult{}, err
	}
	hasMcpCtrl := false
	for _, c := range s.effectiveClusterCapabilities(ctx) {
		if c == McpCtrlCompactionCapability {
			hasMcpCtrl = true
			break
		}
	}
	if !hasMcpCtrl && len(req.SessionIDs) > 0 {
		filtered := make([]string, 0, len(req.SessionIDs))
		for _, sid := range req.SessionIDs {
			if strings.HasPrefix(sid, "runtime:mcp-ctrl:") {
				continue
			}
			filtered = append(filtered, sid)
		}
		req.SessionIDs = filtered
		if len(req.SessionIDs) == 0 && req.MinRetainedTerm == 0 {
			nowMs := s.nextLeaseNowMs()
			s.fsm.mu.RLock()
			if err := s.checkLeaderReadLocked(); err != nil {
				s.fsm.mu.RUnlock()
				return CompactResult{}, err
			}
			authErr := s.fsm.validExecutionTokenAtLocked(token, nowMs, false)
			s.fsm.mu.RUnlock()
			if authErr != nil {
				return CompactResult{}, authErr
			}
			return CompactResult{CompactedSessionIDs: []string{}}, nil
		}
	}
	r, err := s.applyAfterBarrier(ctx, command{Type: "compact_history", Compact: &req, OwnerToken: token})
	if err != nil {
		return CompactResult{}, err
	}
	out := *r.Compact
	out.CompactedSessionIDs = cloneStrings(out.CompactedSessionIDs)
	return out, nil
}
func (s *Service) DeleteSession(ctx context.Context, req DeleteSessionRequest, token string) (DeleteSessionResult, error) {
	if err := s.fastBarrier(ctx); err != nil {
		return DeleteSessionResult{}, err
	}
	if err := s.requireClusterCapability(ctx, ContextCompactionCapability); err != nil {
		return DeleteSessionResult{}, err
	}
	r, err := s.applyAfterBarrier(ctx, command{Type: "delete_session", DeleteSession: &req, OwnerToken: token})
	if err != nil {
		return DeleteSessionResult{}, err
	}
	return *r.DeleteSession, nil
}
func (s *Service) CompactContext(ctx context.Context, req CompactContextRequest, token string) (CompactContextResult, error) {
	if err := s.fastBarrier(ctx); err != nil {
		return CompactContextResult{}, err
	}
	if err := s.requireClusterCapability(ctx, ContextCompactionCapability); err != nil {
		return CompactContextResult{}, err
	}
	r, err := s.applyAfterBarrier(ctx, command{Type: "compact_context", CompactContext: &req, OwnerToken: token})
	if err != nil {
		return CompactContextResult{}, err
	}
	out := *r.CompactContext
	out.Receipt = cloneReceipt(out.Receipt)
	return out, nil
}
func (s *Service) checkLeaderReadLocked() error {
	l := s.fsm.data.Leadership
	if s.raft.State() != raft.Leader || l.Term != s.raft.CurrentTerm() || l.ReplicaID != s.cfg.ReplicaID {
		return &ProtocolError{"LEADERSHIP_NOT_READY", "leadership changed during state read"}
	}
	return nil
}
func (s *Service) Recovery(ctx context.Context, sessionID, branchID string) (RecoveryView, error) {
	if err := s.barrier(ctx); err != nil {
		return RecoveryView{}, err
	}
	s.fsm.mu.RLock()
	defer s.fsm.mu.RUnlock()
	if err := s.checkLeaderReadLocked(); err != nil {
		return RecoveryView{}, err
	}
	session, ok := s.fsm.data.Sessions[branchKey(sessionID, branchID)]
	if !ok {
		return RecoveryView{}, os.ErrNotExist
	}
	return cloneRecoveryView(s.fsm.recoveryLocked(session)), nil
}
func (s *Service) Sessions(ctx context.Context) ([]SessionInfo, error) {
	if err := s.barrier(ctx); err != nil {
		return nil, err
	}
	s.fsm.mu.RLock()
	defer s.fsm.mu.RUnlock()
	if err := s.checkLeaderReadLocked(); err != nil {
		return nil, err
	}
	sessions := make([]SessionInfo, 0, len(s.fsm.data.Sessions))
	for _, session := range s.fsm.data.Sessions {
		sessions = append(sessions, SessionInfo{
			SessionID: session.SessionID,
			BranchID:  session.BranchID,
			Config:    cloneRaw(session.Config),
			Summary:   s.fsm.summarizeSessionLocked(session),
		})
	}
	sort.Slice(sessions, func(i, j int) bool {
		return branchKey(sessions[i].SessionID, sessions[i].BranchID) < branchKey(sessions[j].SessionID, sessions[j].BranchID)
	})
	return sessions, nil
}
func (s *Service) Snapshot(ctx context.Context) error { return s.waitFuture(ctx, s.raft.Snapshot()) }
func (s *Service) Close() error {
	s.closeOnce.Do(func() {
		s.waitMu.Lock()
		s.closing = true
		s.waitMu.Unlock()
		s.cancel()
		err := s.raft.Shutdown().Error()
		_ = s.transport.Close()
		<-s.done
		<-s.capRefreshDone
		s.peerCapsMu.Lock()
		s.peerProbesClosed = true
		s.peerCapsMu.Unlock()
		s.peerProbeWG.Wait()
		if s.peerHTTPClient != nil {
			s.peerHTTPClient.CloseIdleConnections()
		}
		s.waitMu.Lock()
		var waitCh chan struct{}
		if s.inFlight > 0 {
			waitCh = make(chan struct{})
			s.drained = waitCh
		}
		s.waitMu.Unlock()
		if waitCh != nil {
			timer := time.NewTimer(500 * time.Millisecond)
			select {
			case <-waitCh:
			case <-timer.C:
			}
			timer.Stop()
		}
		berr := s.bolt.Close()
		s.closeErr = errors.Join(err, berr)
	})
	return s.closeErr
}
func (s *Service) String() string { return fmt.Sprintf("%s/%s", s.cfg.ClusterID, s.cfg.ReplicaID) }
