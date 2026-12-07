package main

import (
	"context"
	"fmt"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	defaultMutationQueueDepth = 32
	defaultMutationQueueWait  = 5 * time.Second
	maxMutationQueueWait      = 25 * time.Second
	maxMutationPreviewLen     = 160
	maxHealthRunningBgJobs    = 16
)

type mutationHolder struct {
	Kind      string    `json:"kind"`
	BgID      string    `json:"bgId,omitempty"`
	CommandID string    `json:"commandId,omitempty"`
	Preview   string    `json:"preview,omitempty"`
	StartedAt time.Time `json:"startedAt"`
}

type mutationLease struct {
	q        *mutationQueue
	id       uint64
	shared   bool
	released bool
	holder   mutationHolder
	once     sync.Once
}

func (l *mutationLease) Release() {
	if l == nil || l.q == nil {
		return
	}
	l.once.Do(func() {
		l.q.release(l)
	})
}

func (l *mutationLease) AttachBgID(bgID string) {
	if l == nil || l.q == nil || bgID == "" {
		return
	}
	l.q.mu.Lock()
	if l.q.active == l {
		l.holder.BgID = bgID
	}
	l.q.mu.Unlock()
}

func (l *mutationLease) EnterDrain(reason string) {
	if l == nil || l.q == nil {
		return
	}
	l.q.enterDrain(l, reason)
}

type mutationWaiter struct {
	shared    bool
	kind      string
	commandID string
	preview   string
	granted   chan struct{}
	assigned  bool
	drained   bool
	lease     *mutationLease
}

type mutationBusyError struct {
	Status    int
	ErrorCode string
	Canceled  bool
	Payload   map[string]any
}

type mutationQueue struct {
	mu          sync.Mutex
	maxDepth    int
	nextID      uint64
	active      *mutationLease
	sharedCount int
	waiters     []*mutationWaiter
	draining    string
}

func newMutationQueue(maxDepth int) *mutationQueue {
	if maxDepth <= 0 {
		maxDepth = defaultMutationQueueDepth
	}
	return &mutationQueue{maxDepth: maxDepth}
}

func trimMutationPreview(preview string) string {
	preview = strings.TrimSpace(preview)
	if len(preview) <= maxMutationPreviewLen {
		return preview
	}
	// Truncate cleanly on a UTF-8 rune boundary.
	runes := []rune(preview)
	if len(runes) <= maxMutationPreviewLen {
		return preview
	}
	return string(runes[:maxMutationPreviewLen]) + "…"
}

func requestMutationPreview(b reqBody, kind string) string {
	switch {
	case b.Program != nil && strings.TrimSpace(*b.Program) != "":
		if b.Args != nil && len(*b.Args) > 0 {
			return trimMutationPreview(fmt.Sprintf("%s (%d args)", strings.TrimSpace(*b.Program), len(*b.Args)))
		}
		return trimMutationPreview(*b.Program)
	case b.Command != nil && strings.TrimSpace(*b.Command) != "":
		return trimMutationPreview(*b.Command)
	case b.Path != nil && strings.TrimSpace(*b.Path) != "":
		return trimMutationPreview(*b.Path)
	case b.Src != nil || b.Dst != nil:
		return trimMutationPreview(strings.TrimSpace(fmt.Sprintf("%s -> %s", valueOrEmpty(b.Src), valueOrEmpty(b.Dst))))
	case b.UploadId != nil && strings.TrimSpace(*b.UploadId) != "":
		return trimMutationPreview("upload:" + strings.TrimSpace(*b.UploadId))
	case b.SessionId != nil && strings.TrimSpace(*b.SessionId) != "":
		return trimMutationPreview("session:" + strings.TrimSpace(*b.SessionId))
	default:
		return kind
	}
}

func parseMutationQueueParams(b reqBody, allowDetached bool) (lane string, waitTimeout time.Duration, errMsg string) {
	waitTimeout = defaultMutationQueueWait
	if b.MutationLane != nil {
		lane = strings.ToLower(strings.TrimSpace(*b.MutationLane))
		if lane != "" && lane != "concurrent" && lane != "exclusive" && lane != "detached" {
			return "", 0, fmt.Sprintf("unsupported mutationLane %q; use concurrent, exclusive, or detached", lane)
		}
		if !allowDetached && lane == "detached" {
			return "", 0, "mutationLane detached is not permitted for this endpoint"
		}
	}
	if b.QueueWaitMs != nil {
		if *b.QueueWaitMs < 0 {
			return "", 0, "queueWaitMs must be >= 0"
		}
		waitTimeout = time.Duration(*b.QueueWaitMs) * time.Millisecond
		if waitTimeout > maxMutationQueueWait {
			waitTimeout = maxMutationQueueWait
		}
	}
	if b.LeaseHoldMs != nil && *b.LeaseHoldMs < 0 {
		return "", 0, "leaseHoldMs must be >= 0"
	}
	return lane, waitTimeout, ""
}

// resolveLeaseHoldDuration clamps a positive leaseHoldMs to maxTimeout in
// milliseconds BEFORE converting to time.Duration so huge values (e.g.
// math.MaxInt64) cannot overflow int64 nanoseconds and fire immediately.
func resolveLeaseHoldDuration(leaseHoldMs *int64) time.Duration {
	if leaseHoldMs == nil || *leaseHoldMs <= 0 {
		return 0
	}
	maxHoldMs := maxTimeout.Milliseconds()
	ms := *leaseHoldMs
	if ms > maxHoldMs {
		ms = maxHoldMs
	}
	return time.Duration(ms) * time.Millisecond
}

func holderMap(h mutationHolder, now time.Time) map[string]any {
	elapsed := now.Sub(h.StartedAt).Milliseconds()
	if elapsed < 0 {
		elapsed = 0
	}
	m := map[string]any{
		"kind":      h.Kind,
		"startedAt": h.StartedAt,
		"elapsedMs": elapsed,
	}
	if h.BgID != "" {
		m["bgId"] = h.BgID
	}
	if h.CommandID != "" {
		m["commandId"] = h.CommandID
	}
	if h.Preview != "" {
		m["preview"] = h.Preview
	}
	return m
}

func (q *mutationQueue) drainingErrorLocked() *mutationBusyError {
	reason := q.draining
	if reason == "" {
		reason = "node-agent is draining"
	}
	return &mutationBusyError{
		Status:    http.StatusConflict,
		ErrorCode: "node_draining",
		Payload: map[string]any{
			"error":     reason,
			"errorCode": "node_draining",
			"retryable": true,
		},
	}
}

func (q *mutationQueue) busyErrorLocked(status int, errorCode string, waitedMs int64) *mutationBusyError {
	now := time.Now()
	queueDepth := len(q.waiters)
	var holderInfo map[string]any
	holderDesc := "another mutation"
	hint := "Wait for the active mutation to finish and retry, or pass concurrent: true for independent read-only commands."
	if q.active != nil {
		holderInfo = holderMap(q.active.holder, now)
		elapsedSec := float64(now.Sub(q.active.holder.StartedAt).Milliseconds()) / 1000.0
		if q.active.holder.BgID != "" {
			holderDesc = fmt.Sprintf("%s (bgId=%s, elapsed %.1fs", q.active.holder.Kind, q.active.holder.BgID, elapsedSec)
			if q.active.holder.Preview != "" {
				holderDesc += fmt.Sprintf(", preview=%q", q.active.holder.Preview)
			}
			holderDesc += ")"
			hint = fmt.Sprintf("Wait for background job %s to finish, cancel/kill it, or pass concurrent: true for independent read-only commands.", q.active.holder.BgID)
		} else {
			holderDesc = fmt.Sprintf("%s (elapsed %.1fs", q.active.holder.Kind, elapsedSec)
			if q.active.holder.Preview != "" {
				holderDesc += fmt.Sprintf(", preview=%q", q.active.holder.Preview)
			}
			holderDesc += ")"
		}
	} else if q.sharedCount > 0 {
		holderDesc = fmt.Sprintf("%d concurrent operation(s) in flight", q.sharedCount)
	}
	var msg string
	if errorCode == "node_mutation_queue_full" {
		msg = fmt.Sprintf("node mutation queue full (%d/%d waiting): held by %s. %s", queueDepth, q.maxDepth, holderDesc, hint)
	} else {
		msg = fmt.Sprintf("node mutation queue busy: held by %s (waited %dms, queueDepth=%d). %s", holderDesc, waitedMs, queueDepth, hint)
	}
	payload := map[string]any{
		"error":      msg,
		"errorCode":  errorCode,
		"retryable":  true,
		"waitedMs":   waitedMs,
		"queueDepth": queueDepth,
		"hint":       hint,
	}
	if holderInfo != nil {
		payload["holder"] = holderInfo
	}
	return &mutationBusyError{
		Status:    status,
		ErrorCode: errorCode,
		Payload:   payload,
	}
}

func (q *mutationQueue) Acquire(ctx context.Context, kind, commandID, preview string, waitTimeout time.Duration) (*mutationLease, int64, *mutationBusyError) {
	return q.acquire(ctx, false, kind, commandID, preview, waitTimeout)
}

func (q *mutationQueue) AcquireShared(ctx context.Context, kind, commandID, preview string, waitTimeout time.Duration) (*mutationLease, int64, *mutationBusyError) {
	return q.acquire(ctx, true, kind, commandID, preview, waitTimeout)
}

func (q *mutationQueue) acquire(ctx context.Context, shared bool, kind, commandID, preview string, waitTimeout time.Duration) (*mutationLease, int64, *mutationBusyError) {
	if ctx != nil && ctx.Err() != nil {
		return nil, 0, &mutationBusyError{Canceled: true}
	}
	preview = trimMutationPreview(preview)

	q.mu.Lock()
	if q.draining != "" {
		err := q.drainingErrorLocked()
		q.mu.Unlock()
		return nil, 0, err
	}
	if shared {
		if q.active == nil && len(q.waiters) == 0 {
			q.nextID++
			q.sharedCount++
			lease := &mutationLease{
				q:      q,
				id:     q.nextID,
				shared: true,
				holder: mutationHolder{
					Kind:      kind,
					CommandID: commandID,
					Preview:   preview,
					StartedAt: time.Now(),
				},
			}
			q.mu.Unlock()
			return lease, 0, nil
		}
	} else {
		if q.active == nil && q.sharedCount == 0 && len(q.waiters) == 0 {
			q.nextID++
			lease := &mutationLease{
				q:  q,
				id: q.nextID,
				holder: mutationHolder{
					Kind:      kind,
					CommandID: commandID,
					Preview:   preview,
					StartedAt: time.Now(),
				},
			}
			q.active = lease
			q.mu.Unlock()
			return lease, 0, nil
		}
	}
	if waitTimeout <= 0 {
		err := q.busyErrorLocked(http.StatusConflict, "node_mutation_busy", 0)
		q.mu.Unlock()
		return nil, 0, err
	}
	if len(q.waiters) >= q.maxDepth {
		err := q.busyErrorLocked(http.StatusTooManyRequests, "node_mutation_queue_full", 0)
		q.mu.Unlock()
		return nil, 0, err
	}

	queuedAt := time.Now()
	w := &mutationWaiter{
		shared:    shared,
		kind:      kind,
		commandID: commandID,
		preview:   preview,
		granted:   make(chan struct{}),
	}
	q.waiters = append(q.waiters, w)
	q.mu.Unlock()

	timer := time.NewTimer(waitTimeout)
	defer timer.Stop()

	var ctxDone <-chan struct{}
	if ctx != nil {
		ctxDone = ctx.Done()
	}

	select {
	case <-w.granted:
		q.mu.Lock()
		if w.drained || q.draining != "" {
			if w.assigned && w.lease != nil {
				q.releaseLocked(w.lease)
			}
			err := q.drainingErrorLocked()
			q.mu.Unlock()
			return nil, 0, err
		}
		lease := w.lease
		q.mu.Unlock()
		waited := time.Since(queuedAt).Milliseconds()
		if waited < 1 {
			waited = 1
		}
		return lease, waited, nil

	case <-timer.C:
		q.mu.Lock()
		if w.drained {
			err := q.drainingErrorLocked()
			q.mu.Unlock()
			return nil, 0, err
		}
		if w.assigned && w.lease != nil {
			// Race: dispatch handed us ownership in the same microsecond our timer fired.
			// Hand ownership forward so the slot can never leak.
			q.releaseLocked(w.lease)
		} else {
			q.removeWaiterLocked(w)
			if q.draining == "" {
				q.dispatchNextLocked()
			}
		}
		if q.draining != "" {
			err := q.drainingErrorLocked()
			q.mu.Unlock()
			return nil, 0, err
		}
		err := q.busyErrorLocked(http.StatusConflict, "node_mutation_busy", time.Since(queuedAt).Milliseconds())
		q.mu.Unlock()
		return nil, 0, err

	case <-ctxDone:
		q.mu.Lock()
		if w.assigned && w.lease != nil {
			q.releaseLocked(w.lease)
		} else if !w.drained {
			q.removeWaiterLocked(w)
			if q.draining == "" {
				q.dispatchNextLocked()
			}
		}
		q.mu.Unlock()
		return nil, 0, &mutationBusyError{Canceled: true}
	}
}

func (q *mutationQueue) removeWaiterLocked(target *mutationWaiter) {
	for i, w := range q.waiters {
		if w == target {
			copy(q.waiters[i:], q.waiters[i+1:])
			q.waiters[len(q.waiters)-1] = nil
			q.waiters = q.waiters[:len(q.waiters)-1]
			return
		}
	}
}

func (q *mutationQueue) release(lease *mutationLease) {
	q.mu.Lock()
	q.releaseLocked(lease)
	q.mu.Unlock()
}

func (q *mutationQueue) releaseLocked(lease *mutationLease) {
	if lease == nil || lease.released {
		return
	}
	lease.released = true
	if lease.shared {
		if q.sharedCount > 0 {
			q.sharedCount--
		}
		if q.draining != "" {
			return
		}
		if q.sharedCount == 0 && q.active == nil {
			q.dispatchNextLocked()
		}
		return
	}
	if q.active != lease {
		return
	}
	q.active = nil
	if q.draining != "" {
		// Stay draining; reject all new arrivals and waiters already drained.
		return
	}
	q.dispatchNextLocked()
}

func (q *mutationQueue) dispatchNextLocked() {
	if q.draining != "" || q.active != nil || len(q.waiters) == 0 {
		return
	}
	if !q.waiters[0].shared {
		if q.sharedCount > 0 {
			return
		}
		next := q.waiters[0]
		copy(q.waiters, q.waiters[1:])
		q.waiters[len(q.waiters)-1] = nil
		q.waiters = q.waiters[:len(q.waiters)-1]

		q.nextID++
		nextLease := &mutationLease{
			q:  q,
			id: q.nextID,
			holder: mutationHolder{
				Kind:      next.kind,
				CommandID: next.commandID,
				Preview:   next.preview,
				StartedAt: time.Now(),
			},
		}
		q.active = nextLease
		next.assigned = true
		next.lease = nextLease
		close(next.granted)
		return
	}

	batchEnd := 0
	for batchEnd < len(q.waiters) && q.waiters[batchEnd].shared {
		batchEnd++
	}
	now := time.Now()
	for i := 0; i < batchEnd; i++ {
		next := q.waiters[i]
		q.nextID++
		q.sharedCount++
		nextLease := &mutationLease{
			q:      q,
			id:     q.nextID,
			shared: true,
			holder: mutationHolder{
				Kind:      next.kind,
				CommandID: next.commandID,
				Preview:   next.preview,
				StartedAt: now,
			},
		}
		next.assigned = true
		next.lease = nextLease
		close(next.granted)
	}
	remaining := len(q.waiters) - batchEnd
	copy(q.waiters, q.waiters[batchEnd:])
	for i := remaining; i < len(q.waiters); i++ {
		q.waiters[i] = nil
	}
	q.waiters = q.waiters[:remaining]
}

func (q *mutationQueue) enterDrain(lease *mutationLease, reason string) {
	q.mu.Lock()
	defer q.mu.Unlock()
	if reason == "" {
		reason = "node-agent is draining"
	}
	q.draining = reason
	if lease != nil && !lease.released {
		lease.released = true
		if lease.shared {
			if q.sharedCount > 0 {
				q.sharedCount--
			}
		} else if q.active == lease {
			q.active = nil
		}
	}
	for _, w := range q.waiters {
		w.drained = true
		close(w.granted)
	}
	q.waiters = nil
}

// Drain transitions the queue into draining state without holding a lease or
// waiting for the active holder. All currently queued waiters are rejected with
// 409 node_draining, subsequent Acquire calls fail with 409 node_draining, and
// releasing the active holder's lease will never wake a waiter.
func (q *mutationQueue) Drain(reason string) {
	if q == nil {
		return
	}
	q.mu.Lock()
	defer q.mu.Unlock()
	if reason == "" {
		reason = "node-agent shutting down"
	}
	if q.draining == "" {
		q.draining = reason
	}
	for _, w := range q.waiters {
		w.drained = true
		close(w.granted)
	}
	q.waiters = nil
}

// IsDraining returns a 409 node_draining error when the queue is draining, or
// nil otherwise.
func (q *mutationQueue) IsDraining() *mutationBusyError {
	if q == nil {
		return nil
	}
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.draining == "" {
		return nil
	}
	return q.drainingErrorLocked()
}

func (q *mutationQueue) activeBgID() string {
	if q == nil {
		return ""
	}
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.active != nil {
		return q.active.holder.BgID
	}
	return ""
}

func (q *mutationQueue) Snapshot() map[string]any {
	if q == nil {
		return map[string]any{
			"busy":          false,
			"queueDepth":    0,
			"maxQueueDepth": defaultMutationQueueDepth,
		}
	}
	q.mu.Lock()
	defer q.mu.Unlock()
	snap := map[string]any{
		"busy":          q.active != nil || q.draining != "",
		"queueDepth":    len(q.waiters),
		"maxQueueDepth": q.maxDepth,
	}
	if len(q.waiters) > 0 {
		updateQueued := false
		for _, w := range q.waiters {
			if w != nil && w.kind == "update" {
				updateQueued = true
				break
			}
		}
		snap["updateQueued"] = updateQueued
	}
	if q.active != nil {
		snap["holder"] = holderMap(q.active.holder, time.Now())
	}
	if q.draining != "" {
		snap["draining"] = q.draining
	}
	return snap
}

func runningBgJobsSummary(mq *mutationQueue) (int, []map[string]any) {
	activeBg := mq.activeBgID()
	now := time.Now()
	bgMu.Lock()
	type item struct {
		id      string
		command string
		started time.Time
	}
	running := make([]item, 0)
	for _, j := range bgJobs {
		if j.status == "running" {
			running = append(running, item{id: j.id, command: j.command, started: j.started})
		}
	}
	bgMu.Unlock()

	sort.Slice(running, func(i, j int) bool {
		if running[i].started.Equal(running[j].started) {
			return running[i].id < running[j].id
		}
		return running[i].started.Before(running[j].started)
	})
	total := len(running)
	limit := total
	if limit > maxHealthRunningBgJobs {
		limit = maxHealthRunningBgJobs
	}
	out := make([]map[string]any, 0, limit)
	for _, it := range running[:limit] {
		runningMs := now.Sub(it.started).Milliseconds()
		if runningMs < 0 {
			runningMs = 0
		}
		out = append(out, map[string]any{
			"bgId":              it.id,
			"command":           trimMutationPreview(it.command),
			"runningMs":         runningMs,
			"holdsMutationLane": activeBg != "" && it.id == activeBg,
		})
	}
	return total, out
}

func attachQueuedMs(payload any, queuedMs int64) any {
	if queuedMs <= 0 {
		return payload
	}
	switch v := payload.(type) {
	case map[string]any:
		cp := make(map[string]any, len(v)+1)
		for k, val := range v {
			cp[k] = val
		}
		cp["queuedMs"] = queuedMs
		return cp
	case execResult:
		v.QueuedMs = queuedMs
		return v
	case *execResult:
		if v == nil {
			return v
		}
		cp := *v
		cp.QueuedMs = queuedMs
		return cp
	default:
		return payload
	}
}
