package main

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
	"time"
)

const journalColumns = `stream_id, seq, command_id, command_session, kind, operation_class, request_hash, preview, status, pid, exit_code, timed_out, error, result_json, created_at, started_at, finished_at, updated_at`

type rowScanner interface{ Scan(dest ...any) error }

func scanJournalCommand(row rowScanner, out *journalCommand) error {
	var timedOut int
	var pid, exitCode sql.NullInt64
	var started, finished sql.NullInt64
	var created, updated int64
	var class string
	if err := row.Scan(&out.StreamID, &out.Seq, &out.CommandID, &out.CommandSession, &out.Kind, &class, &out.RequestHash, &out.Preview, &out.Status, &pid, &exitCode, &timedOut, &out.Error, &out.ResultJSON, &created, &started, &finished, &updated); err != nil {
		return err
	}
	out.OperationClass = operationClass(class)
	out.TimedOut = timedOut != 0
	if pid.Valid {
		v := int(pid.Int64)
		out.PID = &v
	}
	if exitCode.Valid {
		v := int(exitCode.Int64)
		out.ExitCode = &v
	}
	out.CreatedAt = time.UnixMilli(created)
	out.UpdatedAt = time.UnixMilli(updated)
	if started.Valid {
		v := time.UnixMilli(started.Int64)
		out.StartedAt = &v
	}
	if finished.Valid {
		v := time.UnixMilli(finished.Int64)
		out.FinishedAt = &v
	}
	return nil
}

func journalCommandMap(c journalCommand) map[string]any {
	// The effective class is the recorded operation_class, but a non-terminal
	// (accepted/running/unknown) command's recoverability is governed by its
	// status: only a durably-finished command is safe to reason about. Surface
	// both the static class and the retry/recovery contract derived from the
	// current status so the Gateway and operator can judge without guessing.
	class := c.OperationClass
	if c.Status == "unknown" {
		class = classUnknownAfterCrash
	}
	policy := operationRetryPolicy(class)
	result := map[string]any{
		"streamId":         c.StreamID,
		"commandSeq":       c.Seq,
		"seq":              c.Seq,
		"commandId":        c.CommandID,
		"commandSessionId": c.CommandSession,
		"kind":             c.Kind,
		"operationClass":   string(c.OperationClass),
		"effectiveClass":   string(class),
		"retry":            retryPolicyMap(policy),
		"requestHash":      c.RequestHash,
		"preview":          c.Preview,
		"status":           c.Status,
		"timedOut":         c.TimedOut,
		"createdAt":        c.CreatedAt,
		"updatedAt":        c.UpdatedAt,
	}
	if c.PID != nil {
		result["pid"] = *c.PID
	}
	if c.ExitCode != nil {
		result["exitCode"] = *c.ExitCode
	}
	if c.Error != "" {
		result["error"] = c.Error
	}
	if c.ResultJSON != "" {
		result["result"] = c.ResultJSON
	}
	if c.StartedAt != nil {
		result["startedAt"] = *c.StartedAt
	}
	if c.FinishedAt != nil {
		result["finishedAt"] = *c.FinishedAt
	}
	return result
}

func retryPolicyMap(p retryPolicy) map[string]any {
	return map[string]any{
		"autoRetry":        p.AutoRetry,
		"queryRecover":     p.QueryRecover,
		"reconcileAllowed": p.ReconcileAllowed,
		"reconcileOnly":    p.ReconcileOnly,
		"note":             p.Note,
	}
}

func (j *commandJournal) commandStatus(commandID string) (map[string]any, error) {
	var c journalCommand
	if err := scanJournalCommand(j.db.QueryRow(`SELECT `+journalColumns+` FROM commands WHERE command_id=?`, commandID), &c); err != nil {
		return nil, err
	}
	result := journalCommandMap(c)
	result["journalEpoch"] = j.epoch
	if c.ResultJSON == "" {
		id := j.resultID("command", c.CommandID)
		var state string
		var total int64
		if j.db.QueryRow(`SELECT state FROM result_objects WHERE result_id=?`, id).Scan(&state) == nil {
			_ = j.db.QueryRow(`SELECT COALESCE(SUM(length(data)),0) FROM result_chunks WHERE result_id=?`, id).Scan(&total)
			result["resultRef"] = map[string]any{"id": id}
			result["resultMode"] = "reference"
			result["resultState"] = state
			result["resultBytes"] = total
			result["captureComplete"] = false
			if final, ok := j.storedEnvelope("command", c.CommandID, nil).(map[string]any); ok {
				raw, _ := json.Marshal(final)
				result["result"] = string(raw)
				for _, key := range []string{"resultMode", "resultRef", "resultBytes", "resultState", "captureComplete"} {
					if value, ok := final[key]; ok {
						result[key] = value
					}
				}
			}
		}
	}
	if c.ResultJSON != "" {
		value := j.storedEnvelope("command", c.CommandID, nil)
		if summary, ok := value.(map[string]any); ok {
			raw, _ := json.Marshal(summary)
			result["result"] = string(raw)
			for _, key := range []string{"resultMode", "resultRef", "resultBytes", "resultState", "captureComplete"} {
				result[key] = summary[key]
			}
		}
	}
	return result, nil
}

// reconcile explicitly resolves an interrupted state-changing command. It is
// separate from ordinary command sequencing: a stale running upload must not
// permanently block a node, while arbitrary shell commands must never be
// silently assumed successful after a timeout.
func (j *commandJournal) reconcile(commandID, status, expectedStatus, reason string) (map[string]any, error) {
	if strings.TrimSpace(commandID) == "" {
		return nil, errors.New("commandId is required")
	}
	if status != "canceled" && status != "failed" {
		return nil, fmt.Errorf("reconcile status must be canceled or failed")
	}
	if strings.TrimSpace(reason) == "" {
		return nil, errors.New("reconcile reason is required")
	}

	tx, err := j.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var current journalCommand
	if err := scanJournalCommand(tx.QueryRow(`SELECT `+journalColumns+` FROM commands WHERE command_id=?`, commandID), &current); err != nil {
		return nil, err
	}
	if expectedStatus != "" && current.Status != expectedStatus {
		return nil, fmt.Errorf("cannot reconcile command %s: expected status %s, actual status %s", commandID, expectedStatus, current.Status)
	}
	if current.Status != "accepted" && current.Status != "running" && current.Status != "unknown" {
		return journalCommandMap(current), nil
	}
	now := time.Now().UnixMilli()
	if _, err := tx.Exec(`UPDATE commands SET status=?, error=?, finished_at=?, updated_at=? WHERE command_id=? AND status IN ('accepted','running','unknown')`, status, journalText(reason, journalPreviewMax), now, now, commandID); err != nil {
		return nil, err
	}
	if current.Status == "unknown" {
		if _, err := tx.Exec(`UPDATE result_objects SET publication_complete=1, finalized_at=COALESCE(NULLIF(finalized_at, 0), ?), capture_complete=CASE WHEN state='collecting' THEN 0 ELSE capture_complete END, total_bytes=CASE WHEN total_bytes=0 THEN COALESCE((SELECT SUM(length(data)) FROM result_chunks WHERE result_chunks.result_id = result_objects.result_id), 0) ELSE total_bytes END, state=CASE WHEN state='collecting' THEN 'incomplete' ELSE state END WHERE source_kind='command' AND source_id=? AND publication_complete=0`, now, commandID); err != nil {
			return nil, err
		}
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return j.commandStatus(commandID)
}

func (j *commandJournal) head(streamID string) (map[string]any, error) {
	var head int64
	if err := j.db.QueryRow(`SELECT head_seq FROM streams WHERE stream_id=?`, streamID).Scan(&head); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			head = 0
		} else {
			return nil, err
		}
	}
	var blocked journalCommand
	// 5-tier deterministic priority so an active long-running transfer-upload or
	// bg-start row never masks a later unknown, accepted, or regular running
	// command on the same stream, while still keeping running transfer-upload
	// ahead of bg-start and crashed unknown uploads at tier 0.
	err := scanJournalCommand(j.db.QueryRow(`SELECT `+journalColumns+` FROM commands WHERE stream_id=? AND status IN ('accepted','running','unknown') ORDER BY CASE WHEN status='unknown' THEN 0 WHEN status='accepted' THEN 1 WHEN status='running' AND kind NOT IN ('bg-start', 'transfer-upload') THEN 2 WHEN status='running' AND kind='transfer-upload' THEN 3 ELSE 4 END, seq LIMIT 1`, streamID), &blocked)
	result := map[string]any{"streamId": streamID, "headSeq": head, "nextSeq": head + 1, "journalEpoch": j.epoch}
	if err == nil {
		result["blockedBy"] = journalCommandMap(blocked)
	} else if !errors.Is(err, sql.ErrNoRows) {
		return nil, err
	}
	return result, nil
}

func (j *commandJournal) list(streamID string, from, to int64) (map[string]any, error) {
	if from <= 0 {
		from = 1
	}
	if to <= 0 || to-from > 1000 {
		to = from + 1000
	}
	rows, err := j.db.Query(`SELECT `+journalColumns+` FROM commands WHERE stream_id=? AND seq>=? AND seq<=? ORDER BY seq`, streamID, from, to)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items := make([]map[string]any, 0)
	for rows.Next() {
		var c journalCommand
		if err := scanJournalCommand(rows, &c); err != nil {
			return nil, err
		}
		items = append(items, journalCommandMap(c))
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	head, err := j.head(streamID)
	if err != nil {
		return nil, err
	}
	return map[string]any{"streamId": streamID, "journalEpoch": j.epoch, "fromSeq": from, "toSeq": to, "headSeq": head["headSeq"], "commands": items}, nil
}

func (j *commandJournal) maybeMaintenance() {
	j.maintenanceMu.Lock()
	if j.maintenanceRunning || time.Since(j.lastMaintenance) < 10*time.Minute {
		j.maintenanceMu.Unlock()
		return
	}
	j.maintenanceRunning = true
	j.lastMaintenance = time.Now()
	j.maintenanceMu.Unlock()
	go func() {
		defer func() {
			j.maintenanceMu.Lock()
			j.maintenanceRunning = false
			j.maintenanceMu.Unlock()
		}()
		if walInfo, walErr := os.Stat(j.path + "-wal"); walErr == nil && walInfo.Size() > 4<<20 {
			_, _ = j.db.Exec(`PRAGMA wal_checkpoint(TRUNCATE)`)
		}
		info, err := os.Stat(j.path)
		if err != nil {
			return
		}
		var terminal int
		_ = j.db.QueryRow(`SELECT COUNT(*) FROM commands WHERE status IN ('succeeded','failed','timed_out','canceled')`).Scan(&terminal)
		if info.Size() < journalMaxBytes && terminal < journalMaxTerminal {
			return
		}
		cutoff := time.Now().Add(-journalTerminalTTL).UnixMilli()
		for i := 0; i < 20; i++ {
			result, err := j.db.Exec(`DELETE FROM commands WHERE command_id IN (SELECT command_id FROM commands WHERE status IN ('succeeded','failed','timed_out','canceled') AND finished_at IS NOT NULL AND finished_at < ? ORDER BY finished_at LIMIT ?)`, cutoff, journalCleanupBatch)
			if err != nil {
				return
			}
			n, _ := result.RowsAffected()
			if n == 0 {
				break
			}
		}
		_ = j.pruneOrphanedCommandTombstones()
		_, _ = j.db.Exec(`PRAGMA wal_checkpoint(TRUNCATE)`)
	}()
}

// pruneOrphanedCommandTombstones reclaims expired command result tombstones in
// batches only after their owning commands row has aged out and no chunks
// remain, preserving foreign-key and result_chunk_bytes trigger invariants.
func (j *commandJournal) pruneOrphanedCommandTombstones() error {
	for i := 0; i < 20; i++ {
		result, err := j.db.Exec(`DELETE FROM result_objects WHERE result_id IN (SELECT result_id FROM result_objects WHERE source_kind='command' AND state='expired' AND NOT EXISTS (SELECT 1 FROM commands WHERE commands.command_id = result_objects.source_id) AND NOT EXISTS (SELECT 1 FROM result_chunks WHERE result_chunks.result_id = result_objects.result_id) LIMIT ?)`, journalCleanupBatch)
		if err != nil {
			return err
		}
		n, _ := result.RowsAffected()
		if n == 0 {
			break
		}
	}
	return nil
}

func journalConflictPayload(err error) (map[string]any, int) {
	var conflict *journalConflict
	if errors.As(err, &conflict) {
		result := map[string]any{
			"error":       err.Error(),
			"conflict":    true,
			"reason":      conflict.Reason,
			"streamId":    conflict.StreamID,
			"expectedSeq": conflict.ExpectedSeq,
			"receivedSeq": conflict.ReceivedSeq,
			"headSeq":     conflict.HeadSeq,
		}
		if conflict.Reason == "request_hash_mismatch" {
			// A same-commandId request arrived with a different request body.
			// Surfacing both hashes makes the mismatch machine-recognizable so
			// the Gateway can distinguish "a different operation reused this
			// commandId" from a legitimate in-flight duplicate — and never
			// silently replay the old result under a new body.
			result["requestHashMismatch"] = true
			result["expectedRequestHash"] = conflict.ExpectedHash
			result["receivedRequestHash"] = conflict.ReceivedHash
			result["message"] = "commandId already used with a different request body; use a new commandId"
		}
		if conflict.Existing != nil {
			result["existing"] = journalCommandMap(*conflict.Existing)
		}
		return result, 409
	}
	return map[string]any{"error": err.Error()}, 500
}
