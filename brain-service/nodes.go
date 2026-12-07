package brainservice

import (
	"context"
	"crypto/subtle"
	"sort"
	"strings"
)

const (
	NodesRegistryCapability = "nodes-registry-v1"
	maxReplicatedNodes      = 512
	maxBootstrapInvites     = 64
)

// ReplicatedNode is a node-agent registration replicated through Raft.
type ReplicatedNode struct {
	Name              string `json:"name"`
	URL               string `json:"url"`
	Token             string `json:"token"`
	Approval          bool   `json:"approval,omitempty"`
	Transport         string `json:"transport,omitempty"`
	AllowInsecureHttp bool   `json:"allowInsecureHttp,omitempty"`
}

// NodesRegistryView is the sorted snapshot of replicated nodes and bootstrap invites.
type NodesRegistryView struct {
	Index                   uint64           `json:"index,omitempty"`
	NodesVersion            uint64           `json:"nodesVersion"`
	Nodes                   []ReplicatedNode `json:"nodes"`
	BootstrapInvites        []string         `json:"bootstrapInvites"`
	BootstrapInviteExpiries map[string]int64 `json:"bootstrapInviteExpiries,omitempty"`
	BootstrapPort           int              `json:"bootstrapPort,omitempty"`
	NodesMigrated           bool             `json:"nodesMigrated"`
}

type NodeUpsertRequest struct {
	Node              ReplicatedNode `json:"node"`
	PreserveApproval  bool           `json:"preserveApproval,omitempty"`
	RequireTokenMatch bool           `json:"requireTokenMatch,omitempty"`
}

type NodesImportRequest struct {
	Nodes                   []ReplicatedNode `json:"nodes,omitempty"`
	BootstrapInvites        []string         `json:"bootstrapInvites,omitempty"`
	BootstrapInviteExpiries map[string]int64 `json:"bootstrapInviteExpiries,omitempty"`
	BootstrapPort           int              `json:"bootstrapPort,omitempty"`
}

type ReplaceNodesRegistryRequest struct {
	ExpectedNodesVersion    uint64           `json:"expectedNodesVersion"`
	Nodes                   []ReplicatedNode `json:"nodes"`
	BootstrapInvites        []string         `json:"bootstrapInvites"`
	BootstrapInviteExpiries map[string]int64 `json:"bootstrapInviteExpiries,omitempty"`
	BootstrapPort           int              `json:"bootstrapPort,omitempty"`
}

func cloneNodesRegistryView(v *NodesRegistryView) *NodesRegistryView {
	if v == nil {
		return nil
	}
	out := &NodesRegistryView{
		Index:                   v.Index,
		NodesVersion:            v.NodesVersion,
		Nodes:                   make([]ReplicatedNode, len(v.Nodes)),
		BootstrapInvites:        make([]string, len(v.BootstrapInvites)),
		BootstrapInviteExpiries: cloneInviteExpiries(v.BootstrapInviteExpiries),
		BootstrapPort:           v.BootstrapPort,
		NodesMigrated:           v.NodesMigrated,
	}
	copy(out.Nodes, v.Nodes)
	copy(out.BootstrapInvites, v.BootstrapInvites)
	return out
}

func nodesRegistryViewFromState(d *state) NodesRegistryView {
	nodes := make([]ReplicatedNode, 0, len(d.Nodes))
	for _, n := range d.Nodes {
		nodes = append(nodes, n)
	}
	sort.Slice(nodes, func(i, j int) bool {
		return nodes[i].Name < nodes[j].Name
	})
	invites := make([]string, len(d.BootstrapInvites))
	copy(invites, d.BootstrapInvites)
	return NodesRegistryView{
		Index:                   d.Index,
		NodesVersion:            d.NodesVersion,
		Nodes:                   nodes,
		BootstrapInvites:        invites,
		BootstrapInviteExpiries: cloneInviteExpiries(d.BootstrapInviteExpiries),
		BootstrapPort:           d.BootstrapPort,
		NodesMigrated:           d.NodesMigrated,
	}
}

func (f *FSM) nodesRegistryViewLocked() NodesRegistryView {
	return nodesRegistryViewFromState(&f.data)
}

func normalizeInvites(in []string) []string {
	seen := make(map[string]bool, len(in))
	out := make([]string, 0, len(in))
	for _, raw := range in {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" || seen[trimmed] {
			continue
		}
		seen[trimmed] = true
		out = append(out, trimmed)
	}
	return out
}

func sanitizeInviteExpiries(invites []string, expiries map[string]int64) map[string]int64 {
	if len(invites) == 0 || len(expiries) == 0 {
		return nil
	}
	allowed := make(map[string]bool, len(invites))
	for _, inv := range invites {
		allowed[inv] = true
	}
	var out map[string]int64
	for _, inv := range invites {
		if ts, ok := expiries[inv]; ok && ts > 0 {
			if out == nil {
				out = make(map[string]int64)
			}
			out[inv] = ts
		}
	}
	for rawCode, ts := range expiries {
		code := strings.TrimSpace(rawCode)
		if code == "" || !allowed[code] || ts <= 0 {
			continue
		}
		if _, exists := out[code]; exists {
			continue
		}
		if out == nil {
			out = make(map[string]int64)
		}
		out[code] = ts
	}
	return out
}

func (f *FSM) applyUpsertNodeLocked(req *NodeUpsertRequest) *applyResult {
	if req == nil {
		return &applyResult{Err: conflict("missing node upsert request")}
	}
	n := req.Node
	n.Name = strings.TrimSpace(n.Name)
	n.URL = strings.TrimSpace(n.URL)
	if n.Name == "" || n.URL == "" || n.Token == "" {
		return &applyResult{Err: conflict("node name, url, and token are required")}
	}
	if f.data.Nodes == nil {
		f.data.Nodes = map[string]ReplicatedNode{}
	}
	if existing, ok := f.data.Nodes[n.Name]; ok {
		if req.RequireTokenMatch {
			if len(existing.Token) == 0 || subtle.ConstantTimeCompare([]byte(existing.Token), []byte(n.Token)) != 1 {
				return &applyResult{Err: conflict("node %q already exists and cannot be replaced", n.Name)}
			}
		}
		if req.PreserveApproval {
			n.Approval = existing.Approval
		}
	} else if len(f.data.Nodes) >= maxReplicatedNodes {
		return &applyResult{Err: conflict("nodes count exceeds maximum (%d)", maxReplicatedNodes)}
	}
	f.data.Nodes[n.Name] = n
	f.data.NodesMigrated = true
	f.data.NodesVersion++
	view := f.nodesRegistryViewLocked()
	return &applyResult{NodesRegistry: &view}
}

func (f *FSM) applyDeleteNodeLocked(name string) *applyResult {
	name = strings.TrimSpace(name)
	if name == "" {
		return &applyResult{Err: conflict("node name is required")}
	}
	delete(f.data.Nodes, name)
	f.data.NodesMigrated = true
	f.data.NodesVersion++
	view := f.nodesRegistryViewLocked()
	return &applyResult{NodesRegistry: &view}
}

func (f *FSM) applySetInvitesLocked(invites []string) *applyResult {
	norm := normalizeInvites(invites)
	if len(norm) > maxBootstrapInvites {
		return &applyResult{Err: conflict("bootstrap invites count exceeds maximum (%d)", maxBootstrapInvites)}
	}
	f.data.BootstrapInvites = norm
	f.data.BootstrapInviteExpiries = sanitizeInviteExpiries(norm, f.data.BootstrapInviteExpiries)
	f.data.NodesMigrated = true
	f.data.NodesVersion++
	view := f.nodesRegistryViewLocked()
	return &applyResult{NodesRegistry: &view}
}

func (f *FSM) applyImportNodesIfEmptyLocked(req *NodesImportRequest) (*applyResult, bool) {
	if req == nil {
		return &applyResult{Err: conflict("missing nodes import request")}, false
	}
	if req.BootstrapPort < 0 || req.BootstrapPort > 65535 {
		return &applyResult{Err: conflict("invalid bootstrap port")}, false
	}
	// Anti-resurrection guard: once migrated (or non-empty), never re-import local nodes.json.
	if f.data.NodesMigrated || len(f.data.Nodes) > 0 {
		view := f.nodesRegistryViewLocked()
		return &applyResult{NodesRegistry: &view}, false
	}
	normInvites := normalizeInvites(req.BootstrapInvites)
	if len(normInvites) > maxBootstrapInvites {
		return &applyResult{Err: conflict("bootstrap invites count exceeds maximum (%d)", maxBootstrapInvites)}, false
	}
	nextNodes := make(map[string]ReplicatedNode, len(req.Nodes))
	for _, n := range req.Nodes {
		n.Name = strings.TrimSpace(n.Name)
		n.URL = strings.TrimSpace(n.URL)
		if n.Name == "" || n.URL == "" || n.Token == "" {
			continue
		}
		nextNodes[n.Name] = n
	}
	if len(nextNodes) > maxReplicatedNodes {
		return &applyResult{Err: conflict("nodes count exceeds maximum (%d)", maxReplicatedNodes)}, false
	}
	f.data.Nodes = nextNodes
	if len(f.data.BootstrapInvites) == 0 && len(normInvites) > 0 {
		f.data.BootstrapInvites = normInvites
		f.data.BootstrapInviteExpiries = sanitizeInviteExpiries(normInvites, req.BootstrapInviteExpiries)
	}
	if f.data.BootstrapPort == 0 && req.BootstrapPort > 0 {
		f.data.BootstrapPort = req.BootstrapPort
	}
	f.data.NodesMigrated = true
	f.data.NodesVersion++
	view := f.nodesRegistryViewLocked()
	return &applyResult{NodesRegistry: &view}, true
}

func (f *FSM) applyReplaceNodesRegistryLocked(req *ReplaceNodesRegistryRequest) *applyResult {
	if req == nil {
		return &applyResult{Err: conflict("missing replace nodes registry request")}
	}
	if req.ExpectedNodesVersion != f.data.NodesVersion {
		return &applyResult{Err: conflict("nodes registry version conflict: expected %d, actual %d", req.ExpectedNodesVersion, f.data.NodesVersion)}
	}
	if req.BootstrapPort < 0 || req.BootstrapPort > 65535 {
		return &applyResult{Err: conflict("invalid bootstrap port")}
	}
	normInvites := normalizeInvites(req.BootstrapInvites)
	if len(normInvites) > maxBootstrapInvites {
		return &applyResult{Err: conflict("bootstrap invites count exceeds maximum (%d)", maxBootstrapInvites)}
	}
	if len(req.Nodes) > maxReplicatedNodes {
		return &applyResult{Err: conflict("nodes count exceeds maximum (%d)", maxReplicatedNodes)}
	}
	nextNodes := make(map[string]ReplicatedNode, len(req.Nodes))
	for _, raw := range req.Nodes {
		n := raw
		n.Name = strings.TrimSpace(n.Name)
		n.URL = strings.TrimSpace(n.URL)
		if n.Name == "" || n.URL == "" || n.Token == "" {
			return &applyResult{Err: conflict("node name, url, and token are required")}
		}
		if _, dup := nextNodes[n.Name]; dup {
			return &applyResult{Err: conflict("duplicate node name %q", n.Name)}
		}
		nextNodes[n.Name] = n
	}
	f.data.Nodes = nextNodes
	f.data.BootstrapInvites = normInvites
	f.data.BootstrapInviteExpiries = sanitizeInviteExpiries(normInvites, req.BootstrapInviteExpiries)
	if req.BootstrapPort > 0 {
		f.data.BootstrapPort = req.BootstrapPort
	}
	f.data.NodesMigrated = true
	f.data.NodesVersion++
	view := f.nodesRegistryViewLocked()
	return &applyResult{NodesRegistry: &view}
}

func (s *Service) NodesRegistry(ctx context.Context) (NodesRegistryView, error) {
	if err := s.barrier(ctx); err != nil {
		return NodesRegistryView{}, err
	}
	s.fsm.mu.RLock()
	defer s.fsm.mu.RUnlock()
	if err := s.checkLeaderReadLocked(); err != nil {
		return NodesRegistryView{}, err
	}
	return s.fsm.nodesRegistryViewLocked(), nil
}

func (s *Service) UpsertNode(ctx context.Context, req NodeUpsertRequest, token string) (NodesRegistryView, error) {
	r, err := s.apply(ctx, command{Type: "upsert_node", NodeUpsert: &req, OwnerToken: token})
	if err != nil {
		return NodesRegistryView{}, err
	}
	return *cloneNodesRegistryView(r.NodesRegistry), nil
}

func (s *Service) DeleteNode(ctx context.Context, name, token string) (NodesRegistryView, error) {
	r, err := s.apply(ctx, command{Type: "delete_node", NodeName: name, OwnerToken: token})
	if err != nil {
		return NodesRegistryView{}, err
	}
	return *cloneNodesRegistryView(r.NodesRegistry), nil
}

func (s *Service) SetBootstrapInvites(ctx context.Context, invites []string, token string) (NodesRegistryView, error) {
	r, err := s.apply(ctx, command{Type: "set_invites", BootstrapInvites: invites, OwnerToken: token})
	if err != nil {
		return NodesRegistryView{}, err
	}
	return *cloneNodesRegistryView(r.NodesRegistry), nil
}

func (s *Service) ImportNodesIfEmpty(ctx context.Context, req NodesImportRequest, token string) (NodesRegistryView, error) {
	r, err := s.apply(ctx, command{Type: "import_nodes_if_empty", NodesImport: &req, OwnerToken: token})
	if err != nil {
		return NodesRegistryView{}, err
	}
	return *cloneNodesRegistryView(r.NodesRegistry), nil
}

func (s *Service) ReplaceNodesRegistry(ctx context.Context, req ReplaceNodesRegistryRequest, token string) (NodesRegistryView, error) {
	r, err := s.apply(ctx, command{Type: "replace_nodes_registry", NodesReplace: &req, OwnerToken: token})
	if err != nil {
		return NodesRegistryView{}, err
	}
	return *cloneNodesRegistryView(r.NodesRegistry), nil
}
