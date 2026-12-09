package main

import (
	"sync"
	"sync/atomic"
	"time"
)

const (
	defaultTransferMetadataBudgetBytes = 32 << 20
	maxActiveTransferSessions          = 64
	maxActiveShellSessions             = 64
)

// byteBudgetPool is a lock-free atomic admission controller for bounded in-memory
// byte credits (used by both text file decoding and transfer range metadata).
type byteBudgetPool struct {
	limit int64
	used  atomic.Int64
}

func newByteBudgetPool(limit int64) *byteBudgetPool {
	return &byteBudgetPool{limit: limit}
}

func (p *byteBudgetPool) Load() int64 {
	return p.used.Load()
}

func (p *byteBudgetPool) Reserve(charge int64) (func(), bool) {
	if p.used.Add(charge) > p.limit {
		p.used.Add(-charge)
		return nil, false
	}
	var once atomic.Bool
	return func() {
		if once.CompareAndSwap(false, true) {
			p.used.Add(-charge)
		}
	}, true
}

func (p *byteBudgetPool) ReserveLease(lease *atomic.Int64, n int64) bool {
	if p.used.Add(n) > p.limit {
		p.used.Add(-n)
		return false
	}
	lease.Store(n)
	return true
}

func (p *byteBudgetPool) AdjustLease(lease *atomic.Int64, delta int64) bool {
	if delta == 0 {
		return true
	}
	if delta > 0 {
		if p.used.Add(delta) > p.limit {
			p.used.Add(-delta)
			return false
		}
		lease.Add(delta)
		return true
	}
	p.used.Add(delta)
	lease.Add(delta)
	return true
}

func (p *byteBudgetPool) ReleaseLease(lease *atomic.Int64) {
	p.used.Add(-lease.Swap(0))
}

// transferUploadRegistry manages live transfer-upload handles and commandId->uploadId
// bindings under one mutex (never acquire u.mu while holding r.mu).
type transferUploadRegistry struct {
	mu        sync.Mutex
	items     map[string]*transferUpload
	byCommand map[string]string
	budget    *byteBudgetPool
}

func newTransferUploadRegistry(budget *byteBudgetPool) *transferUploadRegistry {
	return &transferUploadRegistry{
		items:     make(map[string]*transferUpload),
		byCommand: make(map[string]string),
		budget:    budget,
	}
}

func (r *transferUploadRegistry) Admit(u *transferUpload, metaCharge int64) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	if len(r.items) >= maxActiveTransferSessions || !r.budget.ReserveLease(&u.metadataLease, metaCharge) {
		return false
	}
	r.items[u.id] = u
	return true
}

func (r *transferUploadRegistry) PutForTest(u *transferUpload) {
	r.mu.Lock()
	r.items[u.id] = u
	r.mu.Unlock()
}

func (r *transferUploadRegistry) BindCommand(uploadID, commandID string, expected *transferUpload) {
	if commandID == "" {
		return
	}
	r.mu.Lock()
	if current, ok := r.items[uploadID]; ok && current == expected {
		r.byCommand[commandID] = uploadID
	}
	r.mu.Unlock()
}

func (r *transferUploadRegistry) LiveIDForCommand(commandID string) string {
	r.mu.Lock()
	defer r.mu.Unlock()
	id := r.byCommand[commandID]
	if id == "" {
		return ""
	}
	if _, ok := r.items[id]; !ok {
		return ""
	}
	return id
}

func (r *transferUploadRegistry) Get(id string) *transferUpload {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.items[id]
}

func (r *transferUploadRegistry) DropByID(id string) *transferUpload {
	r.mu.Lock()
	defer r.mu.Unlock()
	u, ok := r.items[id]
	if !ok {
		return nil
	}
	delete(r.items, id)
	for cmdID, upID := range r.byCommand {
		if upID == id {
			delete(r.byCommand, cmdID)
		}
	}
	r.budget.ReleaseLease(&u.metadataLease)
	return u
}

func (r *transferUploadRegistry) Delete(u *transferUpload) {
	r.budget.ReleaseLease(&u.metadataLease)
	r.mu.Lock()
	if current, ok := r.items[u.id]; ok && current == u {
		delete(r.items, u.id)
		for cmdID, upID := range r.byCommand {
			if upID == u.id {
				delete(r.byCommand, cmdID)
			}
		}
	}
	r.mu.Unlock()
}

func (r *transferUploadRegistry) Snapshot() []*transferUpload {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := make([]*transferUpload, 0, len(r.items))
	for _, u := range r.items {
		out = append(out, u)
	}
	return out
}

// transferDownloadRegistry manages live transfer-download handles.
type transferDownloadRegistry struct {
	mu    sync.Mutex
	items map[string]*transferDownload
}

func newTransferDownloadRegistry() *transferDownloadRegistry {
	return &transferDownloadRegistry{items: make(map[string]*transferDownload)}
}

func (r *transferDownloadRegistry) Admit(d *transferDownload) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	if len(r.items) >= maxActiveTransferSessions {
		return false
	}
	r.items[d.id] = d
	return true
}

func (r *transferDownloadRegistry) Get(id string) *transferDownload {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.items[id]
}

func (r *transferDownloadRegistry) Delete(d *transferDownload) {
	r.mu.Lock()
	if current, ok := r.items[d.id]; ok && current == d {
		delete(r.items, d.id)
	}
	r.mu.Unlock()
}

func (r *transferDownloadRegistry) Snapshot() []*transferDownload {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := make([]*transferDownload, 0, len(r.items))
	for _, d := range r.items {
		out = append(out, d)
	}
	return out
}

// sessionRegistry manages active persistent cwd/env shell sessions.
type sessionRegistry struct {
	mu    sync.Mutex
	items map[string]*session
}

func newSessionRegistry() *sessionRegistry {
	return &sessionRegistry{items: make(map[string]*session)}
}

func (r *sessionRegistry) Admit(s *session) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	if len(r.items) >= maxActiveShellSessions {
		return false
	}
	r.items[s.id] = s
	return true
}

func (r *sessionRegistry) PutForTest(s *session) {
	r.mu.Lock()
	r.items[s.id] = s
	r.mu.Unlock()
}

func (r *sessionRegistry) Get(id string) *session {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.items[id]
}

func (r *sessionRegistry) Delete(id string) {
	r.mu.Lock()
	delete(r.items, id)
	r.mu.Unlock()
}

func (r *sessionRegistry) Snapshot() []*session {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := make([]*session, 0, len(r.items))
	for _, s := range r.items {
		out = append(out, s)
	}
	return out
}

func (r *sessionRegistry) CleanupIdle(maxIdle time.Duration) int {
	if maxIdle <= 0 {
		return 0
	}
	now := time.Now()
	candidates := r.Snapshot()
	removed := 0
	for _, s := range candidates {
		ch := s.leaseChan()
		select {
		case tok := <-ch:
			s.mu.Lock()
			expired := !s.closed && now.Sub(s.lastUsed) > maxIdle
			if expired {
				s.closed = true
			}
			id := s.id
			s.mu.Unlock()
			if expired {
				r.mu.Lock()
				if current, ok := r.items[id]; ok && current == s {
					delete(r.items, id)
					removed++
				}
				r.mu.Unlock()
			}
			ch <- tok
		default:
			continue
		}
	}
	return removed
}

// nodeRuntimeState consolidates per-instance mutable runtime registries and memory
// admission pools. When config.runtime is nil (such as direct handler unit tests),
// cfg.runtimeState() transparently falls back to defaultRuntimeState.
type nodeRuntimeState struct {
	writeLocks   *writeLockRegistry
	textCredits  *byteBudgetPool
	transferMeta *byteBudgetPool
	uploads      *transferUploadRegistry
	downloads    *transferDownloadRegistry
	sessions     *sessionRegistry
}

func newNodeRuntimeState() *nodeRuntimeState {
	transferMeta := newByteBudgetPool(defaultTransferMetadataBudgetBytes)
	return &nodeRuntimeState{
		writeLocks:   newWriteLockRegistry(),
		textCredits:  newByteBudgetPool(textFileCreditBytes),
		transferMeta: transferMeta,
		uploads:      newTransferUploadRegistry(transferMeta),
		downloads:    newTransferDownloadRegistry(),
		sessions:     newSessionRegistry(),
	}
}

var defaultRuntimeState = newNodeRuntimeState()

func (cfg *config) runtimeState() *nodeRuntimeState {
	if cfg != nil && cfg.runtime != nil {
		return cfg.runtime
	}
	return defaultRuntimeState
}
