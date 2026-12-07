package brainservice

import (
	"context"
	"net/http"
	"sort"

	"github.com/hashicorp/raft"
)

type ClusterMember struct {
	ID          string `json:"id"`
	RaftAddress string `json:"raftAddress"`
	Suffrage    string `json:"suffrage"`
}

type ClusterState struct {
	CommittedConfigIndex uint64          `json:"committedConfigIndex"`
	Members              []ClusterMember `json:"members"`
	Directory            map[string]Peer `json:"directory"`
}

type MembersView struct {
	ClusterID            string          `json:"clusterId"`
	CommittedConfigIndex uint64          `json:"committedConfigIndex"`
	Members              []ClusterMember `json:"members"`
	Directory            map[string]Peer `json:"directory"`
	Latest               []ClusterMember `json:"latest"`
	Consistency          string          `json:"consistency"`
}

func (c *ClusterState) init() {
	if c.Directory == nil {
		c.Directory = map[string]Peer{}
	}
	if c.Members == nil {
		c.Members = []ClusterMember{}
	}
}

func membersFromRaft(c raft.Configuration) []ClusterMember {
	out := make([]ClusterMember, 0, len(c.Servers))
	for _, m := range c.Servers {
		role := "nonvoter"
		if m.Suffrage == raft.Voter {
			role = "voter"
		}
		out = append(out, ClusterMember{string(m.ID), string(m.Address), role})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

func (f *FSM) StoreConfiguration(index uint64, configuration raft.Configuration) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.data.Cluster.init()
	if index <= f.data.Cluster.CommittedConfigIndex {
		return
	}
	f.data.Cluster.CommittedConfigIndex = index
	f.data.Cluster.Members = membersFromRaft(configuration)
	if index > f.data.Index {
		f.data.Index = index
	}
	cluster := cloneClusterState(f.data.Cluster)
	f.publishAppliedLocked(AppliedEvent{Type: "configuration", Index: index, Cluster: &cluster})
}

func (s *Service) peerDirectory(legacy map[string]Peer) map[string]Peer {
	dir := make(map[string]Peer, len(legacy)+len(s.cfg.Peers))
	for id, p := range legacy {
		dir[id] = p
	}
	for _, p := range s.cfg.Peers {
		dir[p.ID] = p
	}
	return dir
}

func (s *Service) ClusterMembers(ctx context.Context) (MembersView, error) {
	if err := s.barrier(ctx); err != nil {
		return MembersView{}, err
	}
	s.fsm.mu.RLock()
	if err := s.checkLeaderReadLocked(); err != nil {
		s.fsm.mu.RUnlock()
		return MembersView{}, err
	}
	c := cloneClusterState(s.fsm.data.Cluster)
	s.fsm.mu.RUnlock()
	latest := s.raft.GetConfiguration()
	if err := latest.Error(); err != nil {
		return MembersView{}, err
	}
	return MembersView{
		ClusterID:            s.cfg.ClusterID,
		CommittedConfigIndex: c.CommittedConfigIndex,
		Members:              c.Members,
		Directory:            s.peerDirectory(c.Directory),
		Latest:               membersFromRaft(latest.Configuration()),
		Consistency:          "leader-barrier",
	}, nil
}

func (s *Service) clusterRoute(ctx context.Context, w http.ResponseWriter, r *http.Request) (bool, error) {
	if r.Method == "GET" && r.URL.Path == "/v1/cluster/members" {
		v, e := s.ClusterMembers(ctx)
		if e == nil {
			writeJSON(w, 200, v)
		}
		return true, e
	}
	return false, nil
}
