package main

// Persistent results live beside the command journal. The command identity is
// never removed by result GC: an expired detail is not permission to re-execute.
import (
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"time"
	"unicode/utf8"
)

const modelResultBytes = 32 << 10
const inlineObservationBytes = 12 << 10
const defaultResultBudget int64 = 1 << 30
const resultChunkBytes = 32 << 10

func (j *commandJournal) configureResults() error {
	for _, statement := range []string{
		`CREATE TABLE IF NOT EXISTS journal_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
		`CREATE TABLE IF NOT EXISTS result_objects (
		 result_id TEXT PRIMARY KEY, source_kind TEXT NOT NULL, source_id TEXT NOT NULL,
		 state TEXT NOT NULL DEFAULT 'collecting', retention_class TEXT NOT NULL,
		 summary_json TEXT NOT NULL DEFAULT '{}', total_bytes INTEGER NOT NULL DEFAULT 0,
		 content_hash TEXT NOT NULL DEFAULT '', capture_complete INTEGER NOT NULL DEFAULT 1,
		 capture_error TEXT NOT NULL DEFAULT '', publication_complete INTEGER NOT NULL DEFAULT 0,
		 created_at INTEGER NOT NULL, finalized_at INTEGER, expired_at INTEGER, expire_reason TEXT NOT NULL DEFAULT '',
		 UNIQUE(source_kind, source_id))`,
		`CREATE TABLE IF NOT EXISTS result_chunks (
		 result_id TEXT NOT NULL, section TEXT NOT NULL, byte_offset INTEGER NOT NULL, data BLOB NOT NULL,
		 PRIMARY KEY(result_id,section,byte_offset), FOREIGN KEY(result_id) REFERENCES result_objects(result_id))`,
		`CREATE INDEX IF NOT EXISTS result_retention ON result_objects(publication_complete,state,finalized_at)`,
		`CREATE INDEX IF NOT EXISTS result_expired ON result_objects(source_kind, state, expired_at)`,
		`CREATE TRIGGER IF NOT EXISTS result_chunks_bytes_insert
		 AFTER INSERT ON result_chunks
		 BEGIN
		   UPDATE journal_meta SET value = CAST(CAST(value AS INTEGER) + length(NEW.data) AS TEXT) WHERE key='result_chunk_bytes';
		 END`,
		`CREATE TRIGGER IF NOT EXISTS result_chunks_bytes_update
		 AFTER UPDATE OF data ON result_chunks
		 BEGIN
		   UPDATE journal_meta SET value = CAST(CAST(value AS INTEGER) + length(NEW.data) - length(OLD.data) AS TEXT) WHERE key='result_chunk_bytes';
		 END`,
		`CREATE TRIGGER IF NOT EXISTS result_chunks_bytes_delete
		 AFTER DELETE ON result_chunks
		 BEGIN
		   UPDATE journal_meta SET value = CAST(CAST(value AS INTEGER) - length(OLD.data) AS TEXT) WHERE key='result_chunk_bytes';
		 END`,
	} {
		if _, err := j.db.Exec(statement); err != nil {
			return fmt.Errorf("initialize result store: %w", err)
		}
	}
	calTx, err := j.db.Begin()
	if err != nil {
		return fmt.Errorf("begin result chunk bytes calibration: %w", err)
	}
	var chunkBytes int64
	if err := calTx.QueryRow(`SELECT COALESCE(SUM(length(data)),0) FROM result_chunks`).Scan(&chunkBytes); err != nil {
		_ = calTx.Rollback()
		return fmt.Errorf("calibrate result chunk bytes: %w", err)
	}
	if _, err := calTx.Exec(`INSERT INTO journal_meta(key,value) VALUES('result_chunk_bytes',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, fmt.Sprintf("%d", chunkBytes)); err != nil {
		_ = calTx.Rollback()
		return fmt.Errorf("store result chunk bytes: %w", err)
	}
	if err := calTx.Commit(); err != nil {
		return fmt.Errorf("commit result chunk bytes: %w", err)
	}
	if _, err := j.db.Exec(`INSERT OR IGNORE INTO journal_meta(key,value) VALUES('journal_epoch',?)`, randHex(24)); err != nil {
		return err
	}
	if err := j.db.QueryRow(`SELECT value FROM journal_meta WHERE key='journal_epoch'`).Scan(&j.epoch); err != nil {
		return err
	}
	j.resultBudget = defaultResultBudget
	if err := j.compactExpiredSummaries(); err != nil {
		return err
	}
	// A previous process cannot finish its collectors. Preserve every committed
	// chunk without claiming the interrupted tail was captured. Startup seals these
	// inactive collectors after recovering the corresponding operation status.
	_, err = j.db.Exec(`UPDATE result_objects SET state='incomplete',capture_complete=0,capture_error='Node restarted during collection' WHERE state='collecting'`)
	return err
}

// Keep deduplication/terminal evidence, but never a second copy of expired body.
func expiredResultSummary(raw string) string {
	var original map[string]json.RawMessage
	_ = json.Unmarshal([]byte(raw), &original)
	meta := map[string]json.RawMessage{}
	for _, key := range []string{"status", "exitCode", "timedOut", "stopReason", "jobId", "bgId", "sessionId", "uploadId", "downloadId", "workerSessionId", "workerTurnId", "nodeJobId", "commandId", "commandSessionId", "errorCode", "resultRef", "resultBytes"} {
		if value, ok := original[key]; ok {
			meta[key] = value
		}
	}
	meta["resultState"] = json.RawMessage(`"expired"`)
	meta["resultMode"] = json.RawMessage(`"reference"`)
	meta["captureComplete"] = json.RawMessage(`false`)
	encoded, _ := json.Marshal(meta)
	return string(encoded)
}

// Migrate tombstones written before GC also compacted summary_json. Run once
// per database, rather than rescanning all historical tombstones on each poll.
func (j *commandJournal) compactExpiredSummaries() error {
	tx, err := j.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var done int
	if err = tx.QueryRow(`SELECT COUNT(*) FROM journal_meta WHERE key='expired_summary_v1'`).Scan(&done); err != nil {
		return err
	}
	if done != 0 {
		return nil
	}
	rows, err := tx.Query(`SELECT result_id,summary_json FROM result_objects WHERE state='expired'`)
	if err != nil {
		return err
	}
	type entry struct{ id, raw string }
	var entries []entry
	for rows.Next() {
		var e entry
		if err = rows.Scan(&e.id, &e.raw); err != nil {
			break
		}
		entries = append(entries, e)
	}
	rowErr := rows.Err()
	rows.Close()
	if err != nil {
		return err
	}
	if rowErr != nil {
		return rowErr
	}
	for _, e := range entries {
		if _, err = tx.Exec(`UPDATE result_objects SET summary_json=? WHERE result_id=?`, expiredResultSummary(e.raw), e.id); err != nil {
			return err
		}
	}
	if _, err = tx.Exec(`INSERT INTO journal_meta(key,value) VALUES('expired_summary_v1','1')`); err != nil {
		return err
	}
	return tx.Commit()
}

func (j *commandJournal) resultID(kind, source string) string {
	sum := sha256.Sum256([]byte(j.epoch + "\x00" + kind + "\x00" + source))
	return "result-" + hex.EncodeToString(sum[:])
}

type resultSQL interface {
	Exec(string, ...any) (sql.Result, error)
	QueryRow(string, ...any) *sql.Row
}

func (j *commandJournal) ensureResult(q resultSQL, kind, source, retention string) (string, error) {
	id := j.resultID(kind, source)
	_, err := q.Exec(`INSERT OR IGNORE INTO result_objects(result_id,source_kind,source_id,retention_class,created_at) VALUES(?,?,?,?,?)`, id, kind, source, retention, time.Now().UnixMilli())
	return id, err
}

func resultRetention(kind string) string {
	if kind == "bg-start" {
		return "background"
	}
	return "foreground"
}

func resultMap(value any) map[string]any {
	raw, _ := json.Marshal(value)
	var out map[string]any
	_ = json.Unmarshal(raw, &out)
	if out == nil {
		out = map[string]any{"value": value}
	}
	return out
}

func putResultSection(q resultSQL, id, section string, data []byte) error {
	if _, err := q.Exec(`DELETE FROM result_chunks WHERE result_id=? AND section=?`, id, section); err != nil {
		return err
	}
	for offset := 0; offset < len(data); offset += resultChunkBytes {
		end := min(len(data), offset+resultChunkBytes)
		if _, err := q.Exec(`INSERT INTO result_chunks(result_id,section,byte_offset,data) VALUES(?,?,?,?)`, id, section, offset, data[offset:end]); err != nil {
			return err
		}
	}
	return nil
}

// finalResult is called inside the same transaction as commands.status.
// Unknown outcomes pass publication=false until reconciled.
func (j *commandJournal) finalResult(tx *sql.Tx, kind, source, retention, status string, payload any, publication bool) (map[string]any, error) {
	id, err := j.ensureResult(tx, kind, source, retention)
	if err != nil {
		return nil, err
	}
	// Writers may have failed while SQLite could not persist the failure flag.
	// Merge their sticky memory failure into this transaction before publishing.
	// This lookup never takes capture.mu: writers hold that lock while using DB,
	// so taking it after Begin would invert the single-connection lock order.
	if failure, ok := j.captureErrors.Load(id); ok {
		if _, err = tx.Exec(`UPDATE result_objects SET capture_complete=0,capture_error=?,state=CASE WHEN state='ready' THEN 'incomplete' ELSE state END WHERE result_id=?`, failure, id); err != nil {
			return nil, err
		}
	}
	var existingState, existingSummary string
	if err = tx.QueryRow(`SELECT state,summary_json FROM result_objects WHERE result_id=?`, id).Scan(&existingState, &existingSummary); err != nil {
		return nil, err
	}
	if existingState == "expired" || existingState == "ready" {
		var summary map[string]any
		_ = json.Unmarshal([]byte(existingSummary), &summary)
		if summary != nil {
			summary["resultState"] = existingState
			if existingState == "expired" {
				summary["captureComplete"] = false
			}
			return summary, nil
		}
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return nil, err
	}
	if err = putResultSection(tx, id, "payload", raw); err != nil {
		return nil, err
	}
	full := resultMap(payload)
	separateRawCapture := full["rawOutputCaptured"] == true
	missingRaw := false
	// Collectors already saved stdout/stderr in full. Non-streaming handlers
	// (including pre-launch failures) can populate these sections at completion.
	for _, section := range []string{"stdout", "stderr"} {
		var count int
		if err = tx.QueryRow(`SELECT COUNT(*) FROM result_chunks WHERE result_id=? AND section=?`, id, section).Scan(&count); err != nil {
			return nil, err
		}
		if text, ok := full[section].(string); ok && count == 0 && text != "" {
			if separateRawCapture {
				missingRaw = true
				continue
			}
			if err = putResultSection(tx, id, section, []byte(text)); err != nil {
				return nil, err
			}
		}
	}
	if missingRaw {
		if _, err = tx.Exec(`UPDATE result_objects SET capture_complete=0,capture_error=CASE WHEN capture_error='' THEN 'raw output unavailable; UTF-8 preview is not raw output' ELSE capture_error END WHERE result_id=?`, id); err != nil {
			return nil, err
		}
	}
	var storedBytes int64
	if err = tx.QueryRow(`SELECT COALESCE(SUM(length(data)),0) FROM result_chunks WHERE result_id=?`, id).Scan(&storedBytes); err != nil {
		return nil, err
	}
	var complete int
	var captureError string
	if err = tx.QueryRow(`SELECT capture_complete,capture_error FROM result_objects WHERE result_id=?`, id).Scan(&complete, &captureError); err != nil {
		return nil, err
	}
	if status == "unknown" {
		complete = 0
	}
	state := "ready"
	if complete == 0 {
		state = "incomplete"
	}
	summary := full
	// Keep native resource identities in reference envelopes so existing routing
	// code never has to fetch details to discover bgId/uploadId/worker tuple.
	if len(raw) > modelResultBytes || storedBytes > modelResultBytes {
		summary = map[string]any{}
		for _, key := range []string{"status", "exitCode", "timedOut", "stopReason", "reason", "jobId", "bgId", "sessionId", "uploadId", "downloadId", "workerSessionId", "workerTurnId", "nodeJobId", "commandId", "commandSessionId", "errorCode", "path", "cwd", "provider", "model", "permissionMode", "responseStatus", "responseRequestId", "pendingRequest", "bytes", "sha256"} {
			if value, ok := full[key]; ok {
				summary[key] = value
			}
		}
		if pending, ok := full["pendingRequest"].(map[string]any); ok {
			summary["pendingRequest"] = map[string]any{"requestId": pending["requestId"]}
		}
		summary["resultMode"] = "reference"
	} else {
		summary["resultMode"] = "inline"
	}
	summary["resultRef"] = map[string]any{"id": id}
	summary["resultBytes"] = storedBytes
	summary["resultState"] = state
	summary["captureComplete"] = complete != 0
	if _, ok := summary["status"]; !ok {
		summary["status"] = status
	}
	if captureError != "" {
		summary["captureError"] = journalText(captureError, 256)
	}
	// Resource identifiers and paths are caller-controlled; budget the envelope
	// itself rather than assuming metadata is always short.
	if encoded, _ := json.Marshal(summary); len(encoded) > modelResultBytes {
		allowed := map[string]bool{}
		for _, key := range []string{"status", "exitCode", "timedOut", "stopReason", "reason", "jobId", "bgId", "sessionId", "uploadId", "downloadId", "workerSessionId", "workerTurnId", "nodeJobId", "commandId", "commandSessionId", "errorCode", "path", "cwd", "provider", "model", "permissionMode", "responseStatus", "responseRequestId", "bytes", "sha256", "resultRef", "resultBytes", "resultState", "captureComplete", "captureError", "pendingRequest"} {
			allowed[key] = true
		}
		for key := range summary {
			if !allowed[key] {
				delete(summary, key)
			}
		}
		if pending, ok := summary["pendingRequest"].(map[string]any); ok {
			summary["pendingRequest"] = map[string]any{"requestId": pending["requestId"]}
		}
		summary["resultMode"] = "reference"
		for key, value := range summary {
			if text, ok := value.(string); ok && len(text) > 256 {
				delete(summary, key)
			}
		}
		if encoded, _ = json.Marshal(summary); len(encoded) > modelResultBytes {
			for _, key := range []string{"path", "commandSessionId", "commandId", "workerSessionId", "workerTurnId", "reason"} {
				delete(summary, key)
			}
		}
	}
	encoded, err := json.Marshal(summary)
	if err != nil {
		return nil, err
	}
	hasher := sha256.New()
	sectionRows, e := tx.Query(`SELECT section,COALESCE(SUM(length(data)),0) FROM result_chunks WHERE result_id=? GROUP BY section ORDER BY section`, id)
	if e != nil {
		return nil, e
	}
	type sectionSize struct {
		name string
		size int64
	}
	var sections []sectionSize
	for sectionRows.Next() {
		var section sectionSize
		if e = sectionRows.Scan(&section.name, &section.size); e != nil {
			break
		}
		sections = append(sections, section)
	}
	rowErr := sectionRows.Err()
	sectionRows.Close()
	if e != nil {
		return nil, e
	}
	if rowErr != nil {
		return nil, rowErr
	}
	for _, section := range sections {
		fmt.Fprintf(hasher, "%s:%d\n", section.name, section.size)
		chunks, e := tx.Query(`SELECT data FROM result_chunks WHERE result_id=? AND section=? ORDER BY byte_offset`, id, section.name)
		if e != nil {
			return nil, e
		}
		for chunks.Next() {
			var data []byte
			if e = chunks.Scan(&data); e != nil {
				break
			}
			_, _ = hasher.Write(data)
		}
		rowErr := chunks.Err()
		chunks.Close()
		if e != nil {
			return nil, e
		}
		if rowErr != nil {
			return nil, rowErr
		}
	}
	finalizedAt := time.Now().UnixMilli()
	_, err = tx.Exec(`UPDATE result_objects SET state=?,summary_json=?,total_bytes=?,content_hash=?,capture_complete=?,publication_complete=?,finalized_at=COALESCE(finalized_at,?) WHERE result_id=?`, state, string(encoded), storedBytes, hex.EncodeToString(hasher.Sum(nil)), complete, boolInt(publication), finalizedAt, id)
	return summary, err
}

func (j *commandJournal) storedEnvelope(kind, source string, fallback any) any {
	var raw, state string
	err := j.db.QueryRow(`SELECT summary_json,state FROM result_objects WHERE result_id=?`, j.resultID(kind, source)).Scan(&raw, &state)
	if err != nil {
		return fallback
	}
	var value map[string]any
	if json.Unmarshal([]byte(raw), &value) != nil || len(value) == 0 {
		return fallback
	}
	value["resultState"] = state
	if state != "ready" {
		value["captureComplete"] = false
	}
	return value
}

func (j *commandJournal) resultStatus(id string) (map[string]any, int) {
	var state, summary, hash, source, kind, reason, captureError string
	var total, complete int64
	err := j.db.QueryRow(`SELECT state,summary_json,total_bytes,content_hash,capture_complete,source_kind,source_id,expire_reason,capture_error FROM result_objects WHERE result_id=?`, id).Scan(&state, &summary, &total, &hash, &complete, &kind, &source, &reason, &captureError)
	if errors.Is(err, sql.ErrNoRows) {
		return map[string]any{"errorCode": "result_not_found", "resultId": id}, 404
	}
	if err != nil {
		return map[string]any{"errorCode": "result_store_unavailable", "error": err.Error()}, 503
	}
	if state == "collecting" {
		_ = j.db.QueryRow(`SELECT COALESCE(SUM(length(data)),0) FROM result_chunks WHERE result_id=?`, id).Scan(&total)
	}
	out := map[string]any{"resultId": id, "resultRef": map[string]any{"id": id}, "state": state, "resultState": state, "resultBytes": total, "hash": hash, "hashScope": "sections-v1", "captureComplete": complete != 0 && state == "ready"}
	if captureError != "" {
		out["captureError"] = captureError
	}
	var meta map[string]any
	_ = json.Unmarshal([]byte(summary), &meta)
	for _, key := range []string{"status", "exitCode", "commandId", "bgId", "workerSessionId", "workerTurnId"} {
		if value, ok := meta[key]; ok {
			out[key] = value
		}
	}
	if state == "expired" {
		out["errorCode"] = "result_expired"
		out["expireReason"] = reason
		return out, 410
	}
	return out, 200
}

func (j *commandJournal) resultRead(id, section string, offset, limit int64) (map[string]any, int) {
	if section == "" {
		section = "payload"
	}
	if section != "payload" && section != "stdout" && section != "stderr" {
		return map[string]any{"errorCode": "invalid_result_section"}, 400
	}
	if offset < 0 {
		return map[string]any{"errorCode": "invalid_result_offset"}, 400
	}
	if limit <= 0 {
		limit = 1024
	}
	if limit > modelResultBytes {
		limit = modelResultBytes
	}
	// One read transaction prevents GC from removing a page between its status
	// check and chunk reads. Querying does not modify retention timestamps.
	tx, err := j.db.Begin()
	if err != nil {
		return map[string]any{"errorCode": "result_store_unavailable"}, 503
	}
	defer tx.Rollback()
	var state, summary string
	var complete int
	err = tx.QueryRow(`SELECT state,capture_complete,summary_json FROM result_objects WHERE result_id=?`, id).Scan(&state, &complete, &summary)
	if errors.Is(err, sql.ErrNoRows) {
		return map[string]any{"errorCode": "result_not_found", "resultId": id}, 404
	}
	if err != nil {
		return map[string]any{"errorCode": "result_store_unavailable"}, 503
	}
	if state == "expired" {
		out := map[string]any{"errorCode": "result_expired", "resultId": id, "state": state}
		var meta map[string]any
		_ = json.Unmarshal([]byte(summary), &meta)
		for _, key := range []string{"status", "exitCode"} {
			if value, ok := meta[key]; ok {
				out[key] = value
			}
		}
		return out, 410
	}
	var total int64
	if err = tx.QueryRow(`SELECT COALESCE(MAX(byte_offset+length(data)),0) FROM result_chunks WHERE result_id=? AND section=?`, id, section).Scan(&total); err != nil {
		return map[string]any{"errorCode": "result_store_unavailable"}, 503
	}
	if offset > total {
		return map[string]any{"errorCode": "invalid_result_offset", "totalBytes": total}, 416
	}
	rows, err := tx.Query(`SELECT byte_offset,data FROM result_chunks WHERE result_id=? AND section=? AND byte_offset < ? AND byte_offset+length(data)>? ORDER BY byte_offset`, id, section, offset+limit+4, offset)
	if err != nil {
		return map[string]any{"errorCode": "result_store_unavailable"}, 503
	}
	var data []byte
	for rows.Next() {
		var at int64
		var chunk []byte
		if err = rows.Scan(&at, &chunk); err != nil {
			break
		}
		start := max(int64(0), offset-at)
		end := min(int64(len(chunk)), offset+limit+4-at)
		if end > start {
			data = append(data, chunk[start:end]...)
		}
	}
	rowErr := rows.Err()
	rows.Close()
	_ = tx.Rollback()
	if err != nil || rowErr != nil {
		return map[string]any{"errorCode": "result_store_unavailable"}, 503
	}
	if int64(len(data)) > limit {
		data = data[:limit]
	}
	// Arbitrary/binary bytes remain lossless via base64; well-formed text pages
	// end at a UTF-8 boundary. Escaping is included in the final JSON budget.
	if !utf8.Valid(data) && offset+int64(len(data)) < total {
		for trim := 1; trim <= 3 && trim < len(data); trim++ {
			if utf8.Valid(data[:len(data)-trim]) {
				data = data[:len(data)-trim]
				break
			}
		}
	}
	isUTF8 := utf8.Valid(data)
	buildPage := func(n int) (map[string]any, bool) {
		slice := data[:n]
		encoding := "utf8"
		text := string(slice)
		if !isUTF8 {
			encoding = "base64"
			text = base64.StdEncoding.EncodeToString(slice)
		}
		out := map[string]any{"resultId": id, "section": section, "offset": offset, "data": text, "encoding": encoding, "nextOffset": offset + int64(n), "eof": offset+int64(n) >= total, "totalBytes": total, "state": state, "captureComplete": complete != 0 && state == "ready"}
		raw, _ := json.Marshal(out)
		return out, len(raw)+1 <= modelResultBytes
	}
	if out, ok := buildPage(len(data)); ok {
		return out, 200
	}
	bestOut, ok := buildPage(0)
	if !ok {
		return map[string]any{"errorCode": "result_metadata_too_large"}, 500
	}
	lo, hi := 0, len(data)
	for lo < hi {
		mid := (lo + hi) / 2
		if isUTF8 {
			for mid < hi && !utf8.RuneStart(data[mid]) {
				mid++
			}
			if mid == hi {
				mid = (lo + hi) / 2
				for mid > lo && !utf8.RuneStart(data[mid]) {
					mid--
				}
			}
		}
		if mid == lo {
			break
		}
		if out, fits := buildPage(mid); fits {
			bestOut = out
			lo = mid
		} else {
			hi = mid
		}
	}
	return bestOut, 200
}

func (j *commandJournal) gcResults() error {
	return j.gcResultsPending(0)
}

// Reserve room for an imminent append, rather than only reclaiming after the
// existing usage is already over budget. Unpublished collectors stay protected.
func (j *commandJournal) gcResultsPending(pending int64) error {
	tx, err := j.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	rows, err := tx.Query(`SELECT result_id,retention_class,total_bytes+length(CAST(summary_json AS BLOB)),summary_json FROM result_objects WHERE publication_complete=1 AND state IN ('ready','incomplete') ORDER BY finalized_at,result_id`)
	if err != nil {
		return err
	}
	type candidate struct {
		id, class, summary string
		bytes              int64
	}
	var candidates []candidate
	counts := map[string]int{}
	for rows.Next() {
		var c candidate
		if err = rows.Scan(&c.id, &c.class, &c.bytes, &c.summary); err != nil {
			break
		}
		candidates = append(candidates, c)
		counts[c.class]++
	}
	scanErr := rows.Err()
	rows.Close()
	if err != nil {
		return err
	}
	if scanErr != nil {
		return scanErr
	}
	var usage int64
	if err = tx.QueryRow(`SELECT COALESCE((SELECT CAST(value AS INTEGER) FROM journal_meta WHERE key='result_chunk_bytes'),0)+(SELECT COALESCE(SUM(length(CAST(summary_json AS BLOB))),0) FROM result_objects WHERE state!='expired')`).Scan(&usage); err != nil {
		return err
	}
	budget := j.resultBudget
	if budget <= 0 {
		budget = defaultResultBudget
	}
	for _, c := range candidates {
		limit := 256
		if c.class == "foreground" {
			limit = 512
		}
		reason := ""
		if counts[c.class] > limit {
			reason = "result_count_limit"
		} else if usage+pending > budget {
			reason = "result_byte_budget"
		}
		if reason == "" {
			continue
		}
		if _, err = tx.Exec(`DELETE FROM result_chunks WHERE result_id=?`, c.id); err != nil {
			return err
		}
		if _, err = tx.Exec(`UPDATE result_objects SET state='expired',expired_at=?,expire_reason=?,summary_json=? WHERE result_id=?`, time.Now().UnixMilli(), reason, expiredResultSummary(c.summary), c.id); err != nil {
			return err
		}
		counts[c.class]--
		usage -= c.bytes
	}
	const maxExpiredResultTombstones = 1024
	if _, err = tx.Exec(`DELETE FROM result_objects WHERE source_kind='observation' AND state='expired' AND result_id NOT IN (SELECT result_id FROM result_objects WHERE source_kind='observation' AND state='expired' ORDER BY expired_at DESC, result_id DESC LIMIT ?)`, maxExpiredResultTombstones); err != nil {
		return err
	}
	return tx.Commit()
}

// publishHTTPResponseObservation persists only oversized HTTP read/observation
// payloads (> inlineObservationBytes, leaving 20 KiB headroom for double-JSON
// escaping under the 32 KiB Gateway inline budget) so small probes avoid SQLite
// write amplification.
func (j *commandJournal) publishHTTPResponseObservation(source string, payload map[string]any) map[string]any {
	if payload == nil {
		return nil
	}
	if _, ok := payload["resultRef"]; ok {
		return payload
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return map[string]any{"errorCode": "result_encode_failed", "captureComplete": false}
	}
	if len(raw) <= inlineObservationBytes {
		return payload
	}
	return j.publishObservation(source, payload)
}

func (j *commandJournal) publishObservation(source string, payload map[string]any) map[string]any {
	_, err := json.Marshal(payload)
	if err != nil {
		return map[string]any{"errorCode": "result_encode_failed", "captureComplete": false}
	}
	if _, ok := payload["resultRef"]; ok {
		return payload
	}
	// Every observation is a new snapshot. Content equality must not resurrect
	// the identity of an expired detail or renew an older snapshot's retention.
	id := source + ":" + randHex(16)
	summary, pubErr := j.publishObservationTxOnce(id, payload)
	if pubErr != nil && isSqliteFullError(pubErr) {
		j.tryReclaimWalOnFull()
		summary, pubErr = j.publishObservationTxOnce(id, payload)
	}
	if pubErr != nil {
		if isSqliteFullError(pubErr) {
			j.tryReclaimWalOnFull()
		}
		// Fail-open for read-only observations: return the already-computed
		// in-memory payload so /list, /read, /fs/stat, and /bg/status stay
		// operational when the disk is 100% full.
		return payload
	}
	_ = j.gcResults()
	if current, _ := j.resultStatus(summary["resultRef"].(map[string]any)["id"].(string)); current != nil {
		summary["resultState"] = current["resultState"]
		summary["captureComplete"] = current["captureComplete"]
	}
	// HTTP consumers (media/transfer) still need raw fields. Gateway applies the
	// model budget and uses this stable reference without fabricating identities.
	for _, key := range []string{"resultRef", "resultMode", "resultBytes", "resultState", "captureComplete"} {
		payload[key] = summary[key]
	}
	return payload
}

func (j *commandJournal) publishObservationTxOnce(id string, payload map[string]any) (map[string]any, error) {
	if err := j.injectedFullErr("observation"); err != nil {
		return nil, err
	}
	tx, err := j.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	summary, err := j.finalResult(tx, "observation", id, "other", "observed", payload, true)
	if err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return summary, nil
}

func (j *commandJournal) resultByNativeID(field, id string) map[string]any {
	if field != "bgId" {
		return nil
	}
	var source string
	if j.db.QueryRow(`SELECT source_id FROM result_objects WHERE source_kind='command' AND json_extract(summary_json,'$.bgId')=? ORDER BY finalized_at DESC LIMIT 1`, id).Scan(&source) != nil {
		return nil
	}
	value, _ := j.storedEnvelope("command", source, nil).(map[string]any)
	return value
}

// Interrupted collectors have no live writer in this process. Seal their saved
// sections independently of the business status (which remains unknown until
// an explicit reconciliation), so normal detail retention can reclaim them.
func (j *commandJournal) sealInterruptedCommandResults() error {
	rows, err := j.db.Query(`SELECT r.source_id,c.status,c.kind FROM result_objects r JOIN commands c ON c.command_id=r.source_id WHERE r.source_kind='command' AND r.state='incomplete' AND r.publication_complete=0`)
	if err != nil {
		return err
	}
	type interrupted struct{ source, status, kind string }
	var items []interrupted
	for rows.Next() {
		var item interrupted
		if err = rows.Scan(&item.source, &item.status, &item.kind); err != nil {
			break
		}
		items = append(items, item)
	}
	scanErr := rows.Err()
	rows.Close()
	if err != nil {
		return err
	}
	if scanErr != nil {
		return scanErr
	}
	for _, item := range items {
		payload := map[string]any{"commandId": item.source, "status": item.status, "error": "Node restarted during collection"}
		if raw, e := j.loadResultSection(j.resultID("command", item.source), "payload"); e != nil {
			return e
		} else if len(raw) != 0 {
			var saved map[string]any
			if json.Unmarshal(raw, &saved) == nil && saved != nil {
				payload = saved
				payload["status"] = item.status
			}
		}
		tx, e := j.db.Begin()
		if e != nil {
			return e
		}
		_, e = j.finalResult(tx, "command", item.source, resultRetention(item.kind), item.status, payload, true)
		if e != nil {
			tx.Rollback()
			return e
		}
		if e = tx.Commit(); e != nil {
			return e
		}
	}
	return nil
}
