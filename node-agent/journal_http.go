package main

// HTTP layer of the durable command journal: begin/replay/resume/reconcile/
// finish request handling plus journal status and error-text helpers.
//
// Two finish paths exist. Regular commands finish through commandJournalFinish
// in this file. The bg-start line is the exception: its HTTP wrapper only
// begins the entry and marks it running, and the terminal finish is issued
// directly on commandJournal by handleBgStart's wait goroutine (via job.cj /
// job.cjh) with a "bg"-prefixed stderr message ("bg command journal finish
// failed"), so it must not be folded into commandJournalFinish.

import (
	"errors"
	"fmt"
	"net/http"
	"os"
	"strings"
)

func commandJournalPrecheckDuplicate(cfg *config, b reqBody, kind string) (map[string]any, int) {
	if cfg == nil || cfg.journal == nil {
		return nil, 0
	}
	err := cfg.journal.precheckDuplicate(b, kind)
	if err == nil {
		return nil, 0
	}
	if replay, ok := err.(*journalReplay); ok {
		return replayPayload(replay), http.StatusOK
	}
	if resume, ok := err.(*journalResume); ok {
		return resumePayload(resume), http.StatusConflict
	}
	if _, ok := err.(*journalConflict); ok {
		payload, status := journalConflictPayload(err)
		return payload, status
	}
	return nil, 0
}

func commandJournalBegin(cfg *config, b reqBody, kind string) (*journalHandle, map[string]any, int) {
	h, payload, status, _ := commandJournalBeginWithErr(cfg, b, kind)
	return h, payload, status
}

func commandJournalBeginWithErr(cfg *config, b reqBody, kind string) (*journalHandle, map[string]any, int, error) {
	if cfg.journal == nil {
		return nil, nil, http.StatusOK, nil
	}
	h, err := cfg.journal.beginRunning(b, kind)
	if err != nil {
		if replay, ok := err.(*journalReplay); ok {
			// Safe replay of an already-finished idempotent mutation: return
			// the durable result instead of re-running the side effect.
			return nil, replayPayload(replay), http.StatusOK, err
		}
		if resume, ok := err.(*journalResume); ok {
			if kind == "transfer-upload" {
				// Internal handoff: start handlers must resolve a live upload
				// before returning a public resumed response.
				return nil, map[string]any{"resumed": true}, http.StatusOK, err
			}
			// Upload endpoints implement their own real resource reattachment.
			// Ordinary mutations can only observe the existing journal record.
			return nil, resumePayload(resume), http.StatusConflict, err
		}
		if _, ok := err.(*journalConflict); ok {
			payload, status := journalConflictPayload(err)
			return nil, payload, status, err
		}
		if strings.Contains(err.Error(), "required") || strings.Contains(err.Error(), "must be a positive integer") {
			return nil, map[string]any{"error": err.Error()}, http.StatusBadRequest, err
		}
		return nil, map[string]any{"error": "journal begin failed: " + err.Error()}, http.StatusInternalServerError, err
	}
	return h, nil, http.StatusOK, nil
}

// replayPayload surfaces a replayed idempotent command's durable result. It is
// explicitly tagged so the Gateway can distinguish "the same command already
// finished" from a fresh execution and avoid issuing a second side effect.
func replayPayload(replay *journalReplay) map[string]any {
	existing := journalCommandMap(*replay.Existing)
	result := map[string]any{
		"replayed": true,
		"message":  "idempotent command already finished; returning existing result without re-executing",
	}
	for k, v := range existing {
		result[k] = v
	}
	return result
}

// Generic mutations have no live resource to reattach. Duplicates may observe
// the same journal identity, but must not claim execution was resumed.
func resumePayload(resume *journalResume) map[string]any {
	existing := journalCommandMap(*resume.Existing)
	result := map[string]any{
		"resumed":   false,
		"errorCode": "command_observation_required",
		"message":   "command outcome is not terminal; query /command/status with the same commandId; no execution was resumed",
	}
	for k, v := range existing {
		result[k] = v
	}
	return result
}

// resumeTransferUploadPayload re-attaches a lost /transfer/upload/start response
// to the live transfer-upload session and reports the byte ranges already
// received so the Gateway can skip already-uploaded parts.
func resumeTransferUploadPayload(u *transferUpload) map[string]any {
	u.mu.Lock()
	received := u.received
	ranges := transferRangesResponse(u.ranges)
	u.mu.Unlock()
	return map[string]any{
		"resumed":       true,
		"uploadId":      u.id,
		"path":          u.path,
		"totalBytes":    u.total,
		"sha256":        u.sha256,
		"receivedTotal": received,
		"nextOffset":    transferNextOffset(ranges),
		"ranges":        ranges,
		"message":       "transfer upload already in flight with the same request body; resumed with the existing uploadId instead of creating a second upload",
	}
}

// resumeUploadReconcile is the recovery contract when a *journalResume refers
// to an upload command whose in-memory session is gone (the node-agent
// restarted and lost the uploads map). Rather than silently creating a second
// upload, the caller must reconcile the stale command (to canceled) and retry
// with a fresh commandId. Returns a 409 body the handler writes directly.
func resumeUploadReconcile(kind string) map[string]any {
	return map[string]any{
		"conflict": true,
		"reason":   "in_flight_session_lost",
		"message":  "the " + kind + " command is still in flight in the journal but its in-memory upload session is gone (node-agent restarted); reconcile the command to canceled and retry with a new commandId",
		"recover":  "POST /command/reconcile with reconcileStatus=canceled, expectedStatus matching the journal status, and a reason; then re-issue the upload with a new commandId",
	}
}

func commandJournalFinish(cfg *config, h *journalHandle, status string, payload any, exitCode *int, timedOut bool, errText string) error {
	if h != nil && cfg.journal != nil {
		if err := cfg.journal.finish(h, status, payload, exitCode, timedOut, errText); err != nil {
			fmt.Fprintf(os.Stderr, "[node-agent] command journal finish failed: %v\n", err)
			return err
		}
	}
	return nil
}

func journalStatusForHTTP(status int) string {
	if status >= 200 && status < 300 {
		return "succeeded"
	}
	return "failed"
}

// journalStatusForExec maps a foreground execResult + HTTP status to the
// distinct command-journal status. The journal's maintenance list already
// treats canceled and timed_out as terminal, so foreground cancel/timeout
// finish their row with those statuses rather than being lumped into failed.
// Only client-side failures (bad request / not allowlisted) fall back to failed.
func journalStatusForExec(res execResult, status int) string {
	switch res.Reason {
	case reasonCanceled:
		return "canceled"
	case reasonTimedOut:
		return "timed_out"
	case reasonError:
		return "failed"
	}
	if res.Error != "" || (res.ExitCode != nil && *res.ExitCode != 0) || status >= 400 {
		return "failed"
	}
	return "succeeded"
}

func journalErrorText(payload map[string]any) string {
	if text, ok := payload["error"].(string); ok {
		return text
	}
	return ""
}

// journalBgStatus maps a background job's terminal status + exit code to the
// durable command-journal status. Unlike foreground exec (which carries a
// Reason field), a background job carries its terminal cause in bgJob.status:
// canceled/timed_out map directly; "done" splits into succeeded (exit 0) vs
// failed (non-zero or undeterminable exit). This is what stops a canceled or
// timed-out background command from being journaled as "succeeded".
func journalBgStatus(bgStatus string, exitCode *int) string {
	switch bgStatus {
	case "canceled":
		return "canceled"
	case "timed_out":
		return "timed_out"
	case "done":
		if exitCode != nil && *exitCode == 0 {
			return "succeeded"
		}
		return "failed"
	}
	return "running"
}

// bgExitError produces the journal error text for a finished background job: an
// explicit human-readable cause for canceled/timed_out (the process was killed
// with SIGKILL/TerminateJobObject, so the raw wait error is uninformative), or
// the wait error itself for a natural failure. Empty for a clean success.
func bgExitError(bgStatus string, err error) string {
	switch bgStatus {
	case "canceled":
		return "background job canceled"
	case "timed_out":
		return "background job timed out"
	}
	if err != nil {
		return err.Error()
	}
	return ""
}

func finishHTTPCommand(cfg *config, h *journalHandle, status int, res map[string]any) error {
	journalStatus := journalStatusForHTTP(status)
	if res["errorCode"] == "file_publication_unknown" {
		journalStatus = "unknown"
	}
	return commandJournalFinish(cfg, h, journalStatus, res, nil, false, journalErrorText(res))
}

func journalFinishFailure(err error, operationResult any) (map[string]any, int) {
	var conflict *journalTerminalConflict
	if errors.As(err, &conflict) {
		return map[string]any{"error": err.Error(), "errorCode": "command_journal_conflict", "status": conflict.DurableStatus, "intendedStatus": conflict.IntendedStatus, "operationResult": operationResult}, http.StatusConflict
	}
	return map[string]any{"error": "journal finish failed: " + err.Error(), "errorCode": "command_journal_unavailable", "status": "unknown", "operationResult": operationResult}, http.StatusServiceUnavailable
}
func writeJournalFinishFailure(w http.ResponseWriter, err error, result any) {
	payload, status := journalFinishFailure(err, result)
	writeJSON(w, status, payload)
}
