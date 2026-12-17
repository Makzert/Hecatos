package main

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/http"
	"os"
	"runtime"
	"strings"
	"sync"
	"time"
)

// ------------------------------------------------------------------ server

const defaultMaxConcurrentExec = 32

type httpServer struct {
	cfg     *config
	started time.Time
	mq      *mutationQueue
	execSem chan struct{}
}

func handler(cfg *config, started time.Time) http.Handler {
	return handlerWithExecLimit(cfg, started, defaultMaxConcurrentExec)
}

func handlerWithExecLimit(cfg *config, started time.Time, maxConcurrentExec int) http.Handler {
	if maxConcurrentExec <= 0 {
		maxConcurrentExec = defaultMaxConcurrentExec
	}
	if cfg.mutationQueue == nil {
		cfg.mutationQueue = newMutationQueue(defaultMutationQueueDepth)
	}
	s := &httpServer{
		cfg:     cfg,
		started: started,
		mq:      cfg.mutationQueue,
		// Lightweight concurrency cap for heavy execution endpoints so /health,
		// /job/cancel, /bg/status, and /command/* remain responsive under load.
		execSem: make(chan struct{}, maxConcurrentExec),
	}
	mux := s.routes()
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if s.cfg.journal != nil {
			epoch := r.Header.Get("x-hecatos-journal-epoch")
			if epoch != "" && epoch != s.cfg.journal.epoch {
				if !s.auth(w, r) {
					return
				}
				writeJSON(w, 409, map[string]any{"errorCode": "journal_epoch_mismatch", "journalEpoch": s.cfg.journal.epoch})
				return
			}
		}
		mux.ServeHTTP(w, r)
	})
}

func (s *httpServer) routes() *http.ServeMux {
	mux := http.NewServeMux()
	mux.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request) {
		if !s.auth(w, r) {
			return
		}
		writeJSON(w, http.StatusOK, handleHealth(s.cfg, s.started))
	})
	mux.HandleFunc("/media/ticket", func(w http.ResponseWriter, r *http.Request) {
		if !s.authPost(w, r) {
			return
		}
		b, ok := parseBody(w, r)
		if !ok {
			return
		}
		res, status := handleMediaTicket(b, s.cfg)
		writeJSON(w, status, res)
	})
	mux.HandleFunc("/media", func(w http.ResponseWriter, r *http.Request) {
		handleMediaWithConfig(w, r, s.cfg)
	})

	// self-update: the control plane uploads a fresh binary to the node, then
	// POST /update { path, sha256 }. Agent verifies, replaces itself, restarts.
	mux.HandleFunc("/update", s.handleHTTPUpdate)
	mux.HandleFunc("/exec", s.execCommandEndpoint("exec", handleExec))
	mux.HandleFunc("/read", s.handleHTTPRead)
	mux.HandleFunc("/write", s.mutatingCommandEndpoint("write", func(b reqBody) (map[string]any, int) { return handleWriteWithConfig(s.cfg, b) }))
	mux.HandleFunc("/edit", s.mutatingCommandEndpoint("edit", func(b reqBody) (map[string]any, int) { return handleEditWithConfig(s.cfg, b) }))
	mux.HandleFunc("/list", s.jsonEndpoint(func(b reqBody) (map[string]any, int) { return handleListWithConfig(s.cfg, b) }))

	mux.HandleFunc("/session/create", s.mutatingCommandEndpoint("session-create", func(b reqBody) (map[string]any, int) { return handleSessionCreateWithConfig(s.cfg, b) }))
	mux.HandleFunc("/session/state", s.jsonEndpoint(func(b reqBody) (map[string]any, int) { return handleSessionStateWithConfig(s.cfg, b) }))
	mux.HandleFunc("/session/close", s.mutatingCommandEndpoint("session-close", func(b reqBody) (map[string]any, int) { return handleSessionCloseWithConfig(s.cfg, b) }))
	mux.HandleFunc("/session/list", s.jsonEndpoint(func(b reqBody) (map[string]any, int) { return handleSessionListWithConfig(s.cfg, b) }))
	mux.HandleFunc("/session/exec", s.execCommandEndpoint("session-exec", handleSessionExec))

	mux.HandleFunc("/bg/read", s.bgIOEndpoint(false, handleBgRead))
	mux.HandleFunc("/bg/write", s.bgIOEndpoint(true, handleBgWrite))
	mux.HandleFunc("/bg/status", s.jsonEndpoint(func(b reqBody) (map[string]any, int) {
		result, status := handleBgStatus(b)
		if status == 404 && s.cfg.journal != nil && b.BgId != nil {
			if stored := s.cfg.journal.resultByNativeID("bgId", *b.BgId); stored != nil {
				return stored, 200
			}
		}
		return result, status
	}))
	mux.HandleFunc("/bg/kill", s.controlCommandEndpoint("bg-kill", handleBgKill))
	mux.HandleFunc("/bg/list", s.jsonEndpoint(handleBgList))
	mux.HandleFunc("/bg/start", s.handleHTTPBgStart)

	mux.HandleFunc("/job/cancel", s.fencedJSONEndpoint(handleJobCancel))
	mux.HandleFunc("/job/status", s.jsonEndpoint(handleJobStatus))
	mux.HandleFunc("/fs/stat", s.jsonEndpoint(func(b reqBody) (map[string]any, int) { return handleFsStatWithConfig(s.cfg, b) }))
	mux.HandleFunc("/uninstall", s.handleHTTPUninstall)
	mux.HandleFunc("/fs/rm", s.handleHTTPFsRm)
	mux.HandleFunc("/fs/mv", s.mutatingCommandEndpoint("fs-mv", func(b reqBody) (map[string]any, int) { return handleFsMvWithConfig(s.cfg, b) }))
	mux.HandleFunc("/fs/cp", s.mutatingCommandEndpoint("fs-cp", func(b reqBody) (map[string]any, int) { return handleFsCpWithConfig(s.cfg, b) }))

	// Upload is one logical command spread across start/chunk/commit.
	registerTransferHandlers(mux, s.cfg, s.auth, s.authFenced, s.mq)

	mux.HandleFunc("/command/head", s.commandReadEndpoint(func(b reqBody) (map[string]any, int) {
		if b.StreamId == nil || strings.TrimSpace(*b.StreamId) == "" {
			return map[string]any{"error": "streamId is required"}, http.StatusBadRequest
		}
		res, err := s.cfg.journal.head(strings.TrimSpace(*b.StreamId))
		if err != nil {
			return map[string]any{"error": err.Error()}, http.StatusInternalServerError
		}
		return res, http.StatusOK
	}))
	mux.HandleFunc("/command/status", s.commandReadEndpoint(func(b reqBody) (map[string]any, int) {
		if b.CommandId == nil || strings.TrimSpace(*b.CommandId) == "" {
			return map[string]any{"error": "commandId is required"}, http.StatusBadRequest
		}
		commandID := strings.TrimSpace(*b.CommandId)
		res, err := s.cfg.journal.commandStatus(commandID)
		if errors.Is(err, sql.ErrNoRows) {
			if b.StreamId != nil && b.CommandSeq != nil {
				head, headErr := s.cfg.journal.head(*b.StreamId)
				if headErr == nil && *b.CommandSeq <= head["headSeq"].(int64) {
					return map[string]any{"errorCode": "command_history_expired", "journalEpoch": s.cfg.journal.epoch, "commandId": *b.CommandId, "headSeq": head["headSeq"]}, http.StatusGone
				}
			}
			return map[string]any{"errorCode": "command_not_found", "commandId": *b.CommandId, "journalEpoch": s.cfg.journal.epoch}, http.StatusNotFound
		}
		if err != nil {
			return map[string]any{"error": err.Error()}, http.StatusInternalServerError
		}
		if res["kind"] == "transfer-upload" {
			if uploadID := liveTransferUploadIDForCommandWithConfig(s.cfg, commandID); uploadID != "" {
				res["uploadId"] = uploadID
				res["native"] = map[string]any{"uploadId": uploadID}
			}
		}
		return res, http.StatusOK
	}))
	mux.HandleFunc("/command/list", s.commandReadEndpoint(func(b reqBody) (map[string]any, int) {
		if b.StreamId == nil || strings.TrimSpace(*b.StreamId) == "" {
			return map[string]any{"error": "streamId is required"}, http.StatusBadRequest
		}
		from, to := int64(1), int64(0)
		if b.FromSeq != nil {
			from = *b.FromSeq
		}
		if b.ToSeq != nil {
			to = *b.ToSeq
		}
		res, err := s.cfg.journal.list(strings.TrimSpace(*b.StreamId), from, to)
		if err != nil {
			return map[string]any{"error": err.Error()}, http.StatusInternalServerError
		}
		return res, http.StatusOK
	}))
	mux.HandleFunc("/command/reconcile", s.handleHTTPCommandReconcile)

	registerResultHandlers(mux, s.cfg, s.auth)
	return mux
}

func (s *httpServer) tryAcquireExec() (func(), bool) {
	select {
	case s.execSem <- struct{}{}:
		var once sync.Once
		return func() { once.Do(func() { <-s.execSem }) }, true
	default:
		return nil, false
	}
}

func (s *httpServer) auth(w http.ResponseWriter, r *http.Request) bool {
	if !checkAuth(r, s.cfg.token) {
		httpErr(w, http.StatusUnauthorized, "unauthorized")
		return false
	}
	return true
}

func (s *httpServer) authPost(w http.ResponseWriter, r *http.Request) bool {
	if !s.auth(w, r) {
		return false
	}
	if r.Method != http.MethodPost {
		httpErr(w, http.StatusMethodNotAllowed, "method not allowed")
		return false
	}
	return true
}

// Strict Auth -> Method (POST) -> Fence order for all mutating and control
// endpoints so unauthenticated (401) or wrong-method (405) requests never
// probe or advance fencing watermarks.
func (s *httpServer) authFenced(w http.ResponseWriter, r *http.Request) bool {
	if !s.authPost(w, r) {
		return false
	}
	return checkRequestFence(s.cfg, w, r)
}

func acquireMutationLease(
	cfg *config,
	w http.ResponseWriter,
	r *http.Request,
	mq *mutationQueue,
	b reqBody,
	kind string,
	allowDetached bool,
	forceExclusive bool,
) (lane string, lease *mutationLease, queuedMs int64, ok bool) {
	parsedLane, waitTimeout, errMsg := parseMutationQueueParams(b, allowDetached)
	if errMsg != "" {
		httpErr(w, http.StatusBadRequest, errMsg)
		return "", nil, 0, false
	}
	return acquireMutationLeaseWithTimeout(cfg, w, r, mq, b, kind, forceExclusive, parsedLane, waitTimeout)
}

func acquireMutationLeaseWithTimeout(
	cfg *config,
	w http.ResponseWriter,
	r *http.Request,
	mq *mutationQueue,
	b reqBody,
	kind string,
	forceExclusive bool,
	lane string,
	waitTimeout time.Duration,
) (outLane string, lease *mutationLease, queuedMs int64, ok bool) {
	if mq == nil {
		if !checkRequestFence(cfg, w, r) {
			return "", nil, 0, false
		}
		return lane, nil, 0, true
	}
	if lane == "detached" {
		if busy := mq.IsDraining(); busy != nil {
			writeJSON(w, busy.Status, busy.Payload)
			return "", nil, 0, false
		}
		if !checkRequestFence(cfg, w, r) {
			return "", nil, 0, false
		}
		return lane, nil, 0, true
	}
	commandID, _ := commandIdentity(b)
	preview := requestMutationPreview(b, kind)
	if kind == "uninstall" {
		preview = "uninstall"
	}
	var busy *mutationBusyError
	if forceExclusive || lane == "exclusive" {
		lease, queuedMs, busy = mq.Acquire(r.Context(), kind, commandID, preview, waitTimeout)
	} else {
		lease, queuedMs, busy = mq.AcquireShared(r.Context(), kind, commandID, preview, waitTimeout)
	}
	if busy != nil {
		if busy.Canceled {
			return "", nil, 0, false
		}
		writeJSON(w, busy.Status, busy.Payload)
		return "", nil, 0, false
	}
	if !checkRequestFence(cfg, w, r) {
		lease.Release()
		return "", nil, 0, false
	}
	return lane, lease, queuedMs, true
}

func (s *httpServer) controlCommandEndpoint(kind string, fn func(reqBody) (map[string]any, int)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !s.authFenced(w, r) {
			return
		}
		b, ok := parseBody(w, r)
		if !ok {
			return
		}
		if !checkRequestFence(s.cfg, w, r) {
			return
		}
		h, beginPayload, beginStatus := commandJournalBegin(s.cfg, b, kind)
		if beginPayload != nil {
			writeJSON(w, beginStatus, beginPayload)
			return
		}
		res, status := fn(b)
		if err := finishHTTPCommand(s.cfg, h, status, res); err != nil {
			writeJournalFinishFailure(w, err, res)
			return
		}
		if status == http.StatusBadRequest && res == nil {
			httpErr(w, status, "bad request")
			return
		}
		writeJSON(w, status, commandResponse(s.cfg, h, res))
	}
}

func (s *httpServer) mutatingCommandEndpoint(kind string, fn func(reqBody) (map[string]any, int)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !s.authFenced(w, r) {
			return
		}
		b, ok := parseBody(w, r)
		if !ok {
			return
		}
		_, lease, queuedMs, ok := acquireMutationLease(s.cfg, w, r, s.mq, b, kind, false, false)
		if !ok {
			return
		}
		defer lease.Release()
		h, beginPayload, beginStatus := commandJournalBegin(s.cfg, b, kind)
		if beginPayload != nil {
			lease.Release()
			writeJSON(w, beginStatus, beginPayload)
			return
		}
		res, status := fn(b)
		if err := finishHTTPCommand(s.cfg, h, status, res); err != nil {
			lease.Release()
			writeJournalFinishFailure(w, err, res)
			return
		}
		lease.Release()
		if status == http.StatusBadRequest && res == nil {
			httpErr(w, status, "bad request")
			return
		}
		payload := commandResponse(s.cfg, h, res)
		if status >= 200 && status < 300 {
			payload = attachQueuedMs(payload, queuedMs)
		}
		writeJSON(w, status, payload)
	}
}

func (s *httpServer) handleHTTPRead(w http.ResponseWriter, r *http.Request) {
	if !s.authPost(w, r) {
		return
	}
	b, ok := parseBody(w, r)
	if !ok {
		return
	}
	res, status, skipObservation := handleReadWithContext(r.Context(), s.cfg, b)
	if s.cfg.journal != nil && status < 400 && !skipObservation {
		res = s.cfg.journal.publishHTTPResponseObservation(r.URL.Path, res)
	}
	if status == http.StatusBadRequest && res == nil {
		httpErr(w, status, "bad request")
		return
	}
	writeJSON(w, status, res)
}

func (s *httpServer) handleHTTPFsRm(w http.ResponseWriter, r *http.Request) {
	if !s.authFenced(w, r) {
		return
	}
	b, ok := parseBody(w, r)
	if !ok {
		return
	}
	_, lease, queuedMs, ok := acquireMutationLease(s.cfg, w, r, s.mq, b, "fs-rm", false, false)
	if !ok {
		return
	}
	defer lease.Release()

	h, beginPayload, beginStatus, beginErr := commandJournalBeginWithErr(s.cfg, b, "fs-rm")
	if beginPayload != nil {
		if !isSqliteFullError(beginErr) || s.cfg.journal == nil {
			lease.Release()
			writeJSON(w, beginStatus, beginPayload)
			return
		}
		// Emergency SQLITE_FULL escape hatch for /fs/rm: serialize under diskFullBypassMu
		// (exclusive write lock blocks any concurrent shared-lease /fs/rm or freed-space
		// beginWithStatus RLock until post-delete journal commit settles), fail-closed
		// validate read-only duplicate/sequence invariants, remove the target to free disk
		// space, and attempt a single-transaction post-delete journal commit.
		s.cfg.journal.diskFullBypassMu.Lock()
		var unlockOnce sync.Once
		unlockBypass := func() { unlockOnce.Do(s.cfg.journal.diskFullBypassMu.Unlock) }
		defer unlockBypass()

		if prePayload, preStatus := s.cfg.journal.validateReadOnlyForDiskFullBypass(b, "fs-rm"); prePayload != nil {
			unlockBypass()
			lease.Release()
			writeJSON(w, preStatus, prePayload)
			return
		}
		res, status := handleFsRmWithConfig(s.cfg, b)
		if res == nil {
			res = map[string]any{"error": "bad request"}
		}
		postHandle, postErr := s.cfg.journal.recordCompletedSingleTx(
			b,
			"fs-rm",
			journalStatusForHTTP(status),
			res,
			nil,
			false,
			journalErrorText(res),
		)
		unlockBypass()
		if postErr == nil {
			if status >= 200 && status < 300 && hasPendingBgJournals() {
				go func() { _ = retryPendingBgJournals() }()
			}
			lease.Release()
			payload := commandResponse(s.cfg, postHandle, res)
			if status >= 200 && status < 300 {
				payload = attachQueuedMs(payload, queuedMs)
			}
			writeJSON(w, status, payload)
			return
		}
		if !isSqliteFullError(postErr) {
			lease.Release()
			writeJournalFinishFailure(w, postErr, res)
			return
		}
		// Cross-mount or zero-free-byte fallback: deletion ran without consuming commandSeq.
		res["journalBypassed"] = "disk_full"
		lease.Release()
		var payload any = res
		if status >= 200 && status < 300 {
			payload = attachQueuedMs(payload, queuedMs)
		}
		writeJSON(w, status, payload)
		return
	}

	res, status := handleFsRmWithConfig(s.cfg, b)
	if err := finishHTTPCommand(s.cfg, h, status, res); err != nil {
		lease.Release()
		writeJournalFinishFailure(w, err, res)
		return
	}
	if status >= 200 && status < 300 && hasPendingBgJournals() {
		go func() { _ = retryPendingBgJournals() }()
	}
	lease.Release()
	if status == http.StatusBadRequest && res == nil {
		httpErr(w, status, "bad request")
		return
	}
	payload := commandResponse(s.cfg, h, res)
	if status >= 200 && status < 300 {
		payload = attachQueuedMs(payload, queuedMs)
	}
	writeJSON(w, status, payload)
}

func writeAdmissionRejection(w http.ResponseWriter, status int, payload map[string]any) {
	if status == 499 {
		return
	}
	if _, hasCode := payload["errorCode"]; hasCode {
		writeJSON(w, status, payload)
		return
	}
	msg, _ := payload["error"].(string)
	if msg == "" {
		msg = "bad request"
	}
	httpErr(w, status, msg)
}

func (s *httpServer) execCommandEndpoint(kind string, fn func(reqBody, *config, context.Context) (execResult, int)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !s.authFenced(w, r) {
			return
		}
		b, ok := parseBody(w, r)
		if !ok {
			return
		}
		lane, waitTimeout, errMsg := parseMutationQueueParams(b, true)
		if errMsg != "" {
			httpErr(w, http.StatusBadRequest, errMsg)
			return
		}
		if s.mq != nil {
			if busy := s.mq.IsDraining(); busy != nil {
				writeJSON(w, busy.Status, busy.Payload)
				return
			}
		}
		if errmsg, preStatus := checkPreResolveAllowlist(s.cfg, b); preStatus != 0 {
			httpErr(w, preStatus, errmsg)
			return
		}
		if kind == "session-exec" || b.SessionId != nil {
			if prePayload, preStatus := commandJournalPrecheckDuplicate(s.cfg, b, kind); prePayload != nil {
				writeJSON(w, preStatus, prePayload)
				return
			}
		}
		sessLease, sessErrPayload, sessStatus := acquireSessionAdmission(r.Context(), s.cfg, b, kind, runtime.GOOS, waitTimeout)
		if sessStatus != 0 {
			writeAdmissionRejection(w, sessStatus, sessErrPayload)
			return
		}
		defer sessLease.Release()
		b.admittedSessionLease = sessLease
		remWait := waitTimeout
		var sessionWaitedMs int64
		if sessLease != nil {
			sessionWaitedMs = sessLease.waitedMs
			remWait = max(time.Duration(0), waitTimeout-time.Duration(sessionWaitedMs)*time.Millisecond)
		}
		_, lease, mqQueuedMs, ok := acquireMutationLeaseWithTimeout(s.cfg, w, r, s.mq, b, kind, false, lane, remWait)
		if !ok {
			return
		}
		queuedMs := sessionWaitedMs + mqQueuedMs
		defer lease.Release()
		release, ok := s.tryAcquireExec()
		if !ok {
			lease.Release()
			httpErr(w, http.StatusTooManyRequests, "busy: concurrent execution limit reached")
			return
		}
		defer release()
		h, beginPayload, beginStatus := commandJournalBegin(s.cfg, b, kind)
		if beginPayload != nil {
			release()
			lease.Release()
			writeJSON(w, beginStatus, beginPayload)
			return
		}
		execCtx := r.Context()
		if s.cfg.journal != nil && h != nil {
			execCtx = withProcessStartedHook(execCtx, func(pid int) {
				if err := s.cfg.journal.recordPID(h, pid); err != nil {
					fmt.Fprintf(os.Stderr, "[node-agent] command journal recordPID failed: %v\n", err)
				}
			})
		}
		res, status := fn(b, s.cfg, execCtx)
		journalStatus := journalStatusForExec(res, status)
		if err := commandJournalFinish(s.cfg, h, journalStatus, res, res.ExitCode, res.TimedOut, res.Error); err != nil {
			release()
			lease.Release()
			writeJournalFinishFailure(w, err, res)
			return
		}
		release()
		lease.Release()
		if status != http.StatusOK {
			msg := res.Error
			if msg == "" {
				msg = "bad request"
			}
			httpErr(w, status, msg)
			return
		}
		writeJSON(w, status, attachQueuedMs(commandResponse(s.cfg, h, res), queuedMs))
	}
}

func (s *httpServer) serveJSON(fenced bool, fn func(reqBody) (map[string]any, int)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if fenced {
			if !s.authFenced(w, r) {
				return
			}
		} else if !s.authPost(w, r) {
			return
		}
		b, ok := parseBody(w, r)
		if !ok {
			return
		}
		if fenced && !checkRequestFence(s.cfg, w, r) {
			return
		}
		res, status := fn(b)
		if s.cfg.journal != nil && status < 400 && !(r.URL.Path == "/bg/status" && (res["status"] == "running" || res["finalizing"] == true)) {
			res = s.cfg.journal.publishHTTPResponseObservation(r.URL.Path, res)
		}
		if status == http.StatusBadRequest && res == nil {
			httpErr(w, status, "bad request")
			return
		}
		writeJSON(w, status, res)
	}
}

func (s *httpServer) jsonEndpoint(fn func(reqBody) (map[string]any, int)) http.HandlerFunc {
	return s.serveJSON(false, fn)
}

func (s *httpServer) fencedJSONEndpoint(fn func(reqBody) (map[string]any, int)) http.HandlerFunc {
	return s.serveJSON(true, fn)
}

func (s *httpServer) bgIOEndpoint(fenced bool, fn func(reqBody) (map[string]any, int)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if fenced {
			if !s.authFenced(w, r) {
				return
			}
		} else if !s.authPost(w, r) {
			return
		}
		b, ok := parseBodyMax(w, r, 32<<10)
		if !ok {
			return
		}
		if fenced {
			if !checkRequestFence(s.cfg, w, r) {
				return
			}
			if busy := s.mq.IsDraining(); busy != nil {
				writeJSON(w, busy.Status, busy.Payload)
				return
			}
		}
		res, status := fn(b)
		writeJSON(w, status, res)
	}
}

func (s *httpServer) commandReadEndpoint(fn func(reqBody) (map[string]any, int)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !s.authPost(w, r) {
			return
		}
		if s.cfg.journal == nil {
			httpErr(w, http.StatusNotImplemented, "command journal is disabled")
			return
		}
		b, ok := parseBody(w, r)
		if !ok {
			return
		}
		res, status := fn(b)
		if status < 400 {
			res = s.cfg.journal.publishHTTPResponseObservation(r.URL.Path, res)
		}
		writeJSON(w, status, res)
	}
}

func (s *httpServer) handleHTTPUpdate(w http.ResponseWriter, r *http.Request) {
	if !s.authFenced(w, r) {
		return
	}
	b, ok := parseBody(w, r)
	if !ok {
		return
	}
	_, lease, queuedMs, ok := acquireMutationLease(s.cfg, w, r, s.mq, b, "update", false, true)
	if !ok {
		return
	}
	draining := false
	defer func() {
		if !draining {
			lease.Release()
		}
	}()
	res, status := handleUpdateWithConfig(s.cfg, b)
	if status != http.StatusOK {
		lease.Release()
		httpErr(w, status, res.Error)
		return
	}
	// Keep the node draining during the 100ms pre-restart window so no new
	// mutation can sneak in and get killed mid-flight.
	lease.EnterDrain("node-agent restarting after update")
	draining = true
	if queuedMs > 0 {
		writeJSON(w, status, map[string]any{"ok": res.OK, "version": res.Version, "queuedMs": queuedMs})
	} else {
		writeJSON(w, status, res)
	}
	if f, ok := w.(http.Flusher); ok {
		f.Flush()
	}
	// The binary is already replaced. Exec only after the response is
	// flushed; on Unix this is an in-place process transition with no
	// overlapping listener.
	go func() {
		time.Sleep(100 * time.Millisecond)
		if err := restartAfterUpdate(); err != nil {
			fmt.Fprintf(os.Stderr, "[node-agent] restart after update failed: %v\n", err)
			os.Exit(1)
		}
	}()
}

func (s *httpServer) handleHTTPUninstall(w http.ResponseWriter, r *http.Request) {
	if !s.authFenced(w, r) {
		return
	}
	b, ok := parseBody(w, r)
	if !ok {
		return
	}
	dryRun := b.DryRun != nil && *b.DryRun
	var lease *mutationLease
	var queuedMs int64
	draining := false
	if !dryRun {
		_, lease, queuedMs, ok = acquireMutationLease(s.cfg, w, r, s.mq, b, "uninstall", false, true)
		if !ok {
			return
		}
		defer func() {
			if !draining {
				lease.Release()
			}
		}()
	} else if !checkRequestFence(s.cfg, w, r) {
		return
	}
	res, status, plan := prepareUninstallWithConfig(s.cfg, b)
	if !dryRun {
		if status == http.StatusOK && plan != nil {
			lease.EnterDrain("node-agent uninstalling")
			draining = true
			setPendingUninstall(plan)
		} else {
			lease.Release()
		}
	}
	if s.cfg.journal != nil && status < 400 {
		res = s.cfg.journal.publishHTTPResponseObservation(r.URL.Path, res)
	}
	if status == http.StatusBadRequest && res == nil {
		httpErr(w, status, "bad request")
		return
	}
	if status >= 200 && status < 300 && queuedMs > 0 {
		writeJSON(w, status, attachQueuedMs(res, queuedMs))
	} else {
		writeJSON(w, status, res)
	}
	if !dryRun && status == http.StatusOK && plan != nil {
		if f, ok := w.(http.Flusher); ok {
			f.Flush()
		}
		go func() {
			time.Sleep(100 * time.Millisecond)
			if !requestGracefulShutdown() {
				execPendingUninstall()
			}
		}()
	}
}

func (s *httpServer) handleHTTPBgStart(w http.ResponseWriter, r *http.Request) {
	if !s.authFenced(w, r) {
		return
	}
	b, ok := parseBody(w, r)
	if !ok {
		return
	}
	lane, waitTimeout, errMsg := parseMutationQueueParams(b, true)
	if errMsg != "" {
		httpErr(w, http.StatusBadRequest, errMsg)
		return
	}
	if s.mq != nil {
		if busy := s.mq.IsDraining(); busy != nil {
			writeJSON(w, busy.Status, busy.Payload)
			return
		}
	}
	if err := retryPendingBgJournals(); err != nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{
			"error":     err.Error(),
			"errorCode": "bg_journal_unavailable",
		})
		return
	}
	if errmsg, preStatus := checkPreResolveAllowlist(s.cfg, b); preStatus != 0 {
		httpErr(w, preStatus, errmsg)
		return
	}
	if b.SessionId != nil {
		if prePayload, preStatus := commandJournalPrecheckDuplicate(s.cfg, b, "bg-start"); prePayload != nil {
			writeJSON(w, preStatus, prePayload)
			return
		}
	}
	sessLease, sessErrPayload, sessStatus := acquireSessionAdmission(r.Context(), s.cfg, b, "bg-start", runtime.GOOS, waitTimeout)
	if sessStatus != 0 {
		writeAdmissionRejection(w, sessStatus, sessErrPayload)
		return
	}
	handedOffSession := false
	defer func() {
		if !handedOffSession {
			sessLease.Release()
		}
	}()
	b.admittedSessionLease = sessLease
	remWait := waitTimeout
	var sessionWaitedMs int64
	if sessLease != nil {
		sessionWaitedMs = sessLease.waitedMs
		remWait = max(time.Duration(0), waitTimeout-time.Duration(sessionWaitedMs)*time.Millisecond)
	}
	lane, lease, mqQueuedMs, ok := acquireMutationLeaseWithTimeout(s.cfg, w, r, s.mq, b, "bg-start", false, lane, remWait)
	if !ok {
		return
	}
	queuedMs := sessionWaitedMs + mqQueuedMs
	handedOff := false
	defer func() {
		if !handedOff {
			lease.Release()
		}
	}()
	h, beginPayload, beginStatus := commandJournalBegin(s.cfg, b, "bg-start")
	if beginPayload != nil {
		lease.Release()
		writeJSON(w, beginStatus, beginPayload)
		return
	}
	var handoffLease *mutationLease
	if lane == "exclusive" {
		handoffLease = lease
	}
	res, status, transferred := handleBgStartWithLease(b, s.cfg, h, handoffLease)
	handedOff = transferred
	handedOffSession = status == http.StatusOK
	// The journal row is opened here in a single transaction (beginRunning) but NOT finished
	// here: at start-return the command has merely launched, and finishing
	// as "succeeded" would lie about a job that is later canceled or times
	// out. The background wait goroutine owns the terminal finish with the
	// correct status/exit/timed_out once the process actually exits. The
	// journal handle is stashed on the bgJob so the wait goroutine can find
	// it; only a START-TIME failure (non-200, job never launched) is finished
	// here as failed, since no wait goroutine will ever run for it.
	if status != http.StatusOK {
		// Start failed before launch: no wait goroutine will ever finish the
		// row, so finish it here as failed. handleBgStart never attached the
		// handle to a bgJob (it returned before reaching that step), so the
		// wait-goroutine path will not double-finish.
		if err := commandJournalFinish(s.cfg, h, journalStatusForHTTP(status), res, nil, false, journalErrorText(res)); err != nil {
			lease.Release()
			writeJournalFinishFailure(w, err, res)
			return
		}
		lease.Release()
		if _, hasCode := res["errorCode"]; hasCode {
			writeJSON(w, status, res)
			return
		}
		msg, _ := res["error"].(string)
		if msg == "" {
			msg = "bad request"
		}
		httpErr(w, status, msg)
		return
	}
	if !handedOff {
		lease.Release()
	}
	// Launch succeeded: hand the journal row to the wait goroutine. It is
	// the authority for the terminal finish; handleBgStart already copied
	// cfg.journal + h onto the bgJob under bgMu.
	writeJSON(w, status, attachQueuedMs(res, queuedMs))
}

func (s *httpServer) handleHTTPCommandReconcile(w http.ResponseWriter, r *http.Request) {
	if !s.authFenced(w, r) {
		return
	}
	if s.cfg.journal == nil {
		httpErr(w, http.StatusNotImplemented, "command journal is disabled")
		return
	}
	b, ok := parseBody(w, r)
	if !ok {
		return
	}
	if !checkRequestFence(s.cfg, w, r) {
		return
	}
	if b.CommandId == nil || strings.TrimSpace(*b.CommandId) == "" {
		httpErr(w, http.StatusBadRequest, "commandId is required")
		return
	}
	// Defaults are explicit and deliberately safe: an omitted
	// reconcileStatus resolves to canceled (never succeeded — fabricating
	// success for an unknown outcome is forbidden by reconcile()), and an
	// omitted reason gets a documented operator-reconciliation explanation.
	// expectedStatus defaults to empty (no precondition) so an operator can
	// force-resolve, but callers that know the observed status SHOULD pass
	// it to guard against racing state changes.
	status := "canceled"
	if b.ReconcileStatus != nil && strings.TrimSpace(*b.ReconcileStatus) != "" {
		status = strings.TrimSpace(*b.ReconcileStatus)
	}
	expected := ""
	if b.ExpectedStatus != nil {
		expected = strings.TrimSpace(*b.ExpectedStatus)
	}
	reason := "operator reconciled an interrupted command"
	if b.Reason != nil && strings.TrimSpace(*b.Reason) != "" {
		reason = strings.TrimSpace(*b.Reason)
	}
	result, err := reconcileTransferCommandWithConfig(s.cfg, s.cfg.journal, strings.TrimSpace(*b.CommandId), status, expected, reason)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			httpErr(w, http.StatusNotFound, err.Error())
			return
		}
		httpErr(w, http.StatusConflict, err.Error())
		return
	}
	if _, ok := result["resourcesCanceled"]; !ok {
		result["resourcesCanceled"] = 0
	}
	writeJSON(w, http.StatusOK, result)
}
