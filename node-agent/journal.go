package main

// journal.go — durable execution journal for state-changing Hand operations.
//
// The journal is deliberately a local fact log, not a scheduler. It records
// the command sequence accepted by this Hand and makes an interrupted command
// explicit as "unknown" after restart. It cannot prove whether an arbitrary
// shell command's external side effects completed before a crash.

import (
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"time"

	_ "modernc.org/sqlite"
)

const (
	journalMaxBytes     = 64 << 20
	journalMaxTerminal  = 10000
	journalTerminalTTL  = 30 * 24 * time.Hour
	journalCleanupBatch = 500
	journalPreviewMax   = 2048
)

type commandJournal struct {
	transferLocksMu sync.Mutex
	transferLocks   map[string]*transferCommandLock
	db              *sql.DB
	path            string
	epoch           string
	resultBudget    int64
	captureErrors   sync.Map // resultID -> first collector failure; never requires capture.mu

	maintenanceMu      sync.Mutex
	maintenanceRunning bool
	lastMaintenance    time.Time
	diskFullBypassMu   sync.RWMutex

	// testInjectSqliteFull allows unit tests to deterministically inject SQLITE_FULL
	// across begin/finish/fence/observation/post-delete commit without root mounts.
	testInjectMu         sync.Mutex
	testInjectSqliteFull func(op string) error
}

type journalHandle struct {
	streamID       string
	seq            int64
	commandID      string
	commandSession string
	kind           string
	class          operationClass
}

type journalCommand struct {
	StreamID       string
	Seq            int64
	CommandID      string
	CommandSession string
	Kind           string
	OperationClass operationClass
	RequestHash    string
	Preview        string
	Status         string
	PID            *int
	ExitCode       *int
	TimedOut       bool
	Error          string
	ResultJSON     string
	CreatedAt      time.Time
	StartedAt      *time.Time
	FinishedAt     *time.Time
	UpdatedAt      time.Time
}

type journalConflict struct {
	Reason       string
	StreamID     string
	ExpectedSeq  int64
	ReceivedSeq  int64
	HeadSeq      int64
	Existing     *journalCommand
	ExpectedHash string
	ReceivedHash string
}

func (e *journalConflict) Error() string {
	if e.Reason == "request_hash_mismatch" {
		return fmt.Sprintf("command conflict: commandId already used with a different request body (request_hash_mismatch)")
	}
	if e.Existing != nil {
		return fmt.Sprintf("command conflict: stream %s seq %d already belongs to %s", e.StreamID, e.ReceivedSeq, e.Existing.CommandID)
	}
	return fmt.Sprintf("command sequence conflict: expected %d, received %d (head %d)", e.ExpectedSeq, e.ReceivedSeq, e.HeadSeq)
}

// journalReplay signals that a duplicate idempotent command was already
// finished durably. begin returns it instead of a *journalConflict so the
// caller can return the cached result without re-executing the side effect.
type journalReplay struct {
	Existing *journalCommand
}

func (e *journalReplay) Error() string {
	return fmt.Sprintf("replay duplicate idempotent command %s", e.Existing.CommandID)
}

// journalResume identifies a matching nonterminal journal record. It never
// executes the operation again. Ordinary mutations return observation-required;
// only upload start handlers can reattach to an existing native upload resource.
type journalResume struct {
	Existing *journalCommand
}

func (e *journalResume) Error() string {
	return fmt.Sprintf("resume in-flight duplicate command %s", e.Existing.CommandID)
}

// operationClass labels how safely a command may be repeated after a lost HTTP
// response or a Hand crash. It is a static property of the command kind,
// recorded durably so the Gateway and operator can decide recovery without
// guessing from HTTP status codes or by string-matching arbitrary shell.
type operationClass string

const (
	// classReadOnly never mutates state; safe to retry unconditionally.
	classReadOnly operationClass = "read-only"
	// classIdempotentMutation is the legacy name for recorded-result replay.
	// It does not promise safe re-execution, atomic directory updates, or
	// resumability. Matching completed requests return their stored result;
	// native upload resources alone support reattachment while in flight.
	classIdempotentMutation operationClass = "idempotent-mutation"
	// classAtMostOnce cannot be proven idempotent (arbitrary shell, delete,
	// move, service control). It must not be blindly retried; a lost response
	// leaves the outcome ambiguous and requires explicit reconciliation.
	classAtMostOnce operationClass = "at-most-once"
	// classUnknownAfterCrash is the effective class of any command whose status
	// is "unknown" after a Hand restart: the side effect may or may not have
	// completed, and recovery requires reconciliation, never a blind retry.
	classUnknownAfterCrash operationClass = "unknown-after-crash"
)

// kindOperationClass maps a journal kind to its static operation class. Read
// kinds never enter the journal (they use the non-journal endpoints), but the
// class is still defined for metadata and for the Gateway's retry policy.
func kindOperationClass(kind string) operationClass {
	switch kind {
	case "write", "edit", "upload", "transfer-upload", "fs-cp":
		return classIdempotentMutation
	case "exec", "session-exec", "session-create", "session-close", "bg-start", "bg-kill", "fs-rm", "fs-mv":
		return classAtMostOnce
	case "read", "list", "fs-stat", "session-state", "session-list", "bg-status", "bg-list",
		"download", "transfer-download", "transfer-upload-part", "transfer-upload-status",
		"media-ticket", "command-head", "command-status", "command-list", "command-reconcile":
		return classReadOnly
	default:
		// Unknown kinds are treated conservatively: never auto-retry.
		return classAtMostOnce
	}
}

// retryPolicy is the machine-readable recovery contract for a command. The
// Gateway reads it to decide whether to auto-retry, query /command/status, or
// require an explicit reconcile. It is surfaced in /command/status, head, list
// and conflict payloads so the Agent can judge without guessing.
type retryPolicy struct {
	Class            operationClass
	AutoRetry        bool
	QueryRecover     bool
	ReconcileAllowed bool
	ReconcileOnly    bool
	Note             string
}

func operationRetryPolicy(class operationClass) retryPolicy {
	switch class {
	case classReadOnly:
		return retryPolicy{Class: class, AutoRetry: true, Note: "read-only; safe to retry"}
	case classIdempotentMutation:
		return retryPolicy{Class: class, QueryRecover: true, ReconcileAllowed: true, Note: "recorded-result replay; query /command/status; in-flight recovery is operation-specific, never automatic re-execution"}
	case classAtMostOnce:
		return retryPolicy{Class: class, QueryRecover: true, ReconcileAllowed: true, ReconcileOnly: true, Note: "at-most-once; never assume succeeded; reconcile with expectedStatus and reason"}
	case classUnknownAfterCrash:
		return retryPolicy{Class: class, QueryRecover: true, ReconcileAllowed: true, ReconcileOnly: true, Note: "status unknown after crash; reconcile with the observed expected status before retrying"}
	}
	return retryPolicy{Class: class, ReconcileAllowed: true, ReconcileOnly: true, Note: "unclassified; treat as at-most-once"}
}

func defaultStateDir() (string, error) {
	// systemd services often have neither HOME nor XDG_CONFIG_HOME. Use a
	// stable service-owned directory instead of failing startup in that case.
	if base, err := os.UserConfigDir(); err == nil && strings.TrimSpace(base) != "" {
		return filepath.Join(base, "node-agent"), nil
	}
	if runtime.GOOS == "windows" {
		if base := strings.TrimSpace(os.Getenv("ProgramData")); base != "" {
			return filepath.Join(base, "node-agent"), nil
		}
		return filepath.Join(os.TempDir(), "node-agent"), nil
	}
	if base := strings.TrimSpace(os.Getenv("HOME")); base != "" {
		return filepath.Join(base, ".config", "node-agent"), nil
	}
	return "/var/lib/node-agent", nil
}

func openCommandJournal(stateDir string) (*commandJournal, error) {
	if strings.TrimSpace(stateDir) == "" {
		var err error
		stateDir, err = defaultStateDir()
		if err != nil {
			return nil, err
		}
	}
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		return nil, fmt.Errorf("create journal directory: %w", err)
	}
	path := filepath.Join(stateDir, "commands.sqlite3")
	db, err := sql.Open("sqlite", path)
	if err != nil {
		return nil, fmt.Errorf("open command journal: %w", err)
	}
	// The Hand has a low write rate. A single connection avoids surprising
	// SQLITE_BUSY behavior while keeping reads and writes deterministic.
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	j := &commandJournal{db: db, path: path}
	if err := j.configure(); err != nil {
		_ = db.Close()
		return nil, err
	}
	_ = os.Chmod(path, 0o600)
	if err := j.configureResults(); err != nil {
		_ = db.Close()
		return nil, err
	}
	if err := j.recoverInterrupted(); err != nil {
		_ = db.Close()
		return nil, err
	}
	if err := j.sealInterruptedCommandResults(); err != nil {
		_ = db.Close()
		return nil, err
	}
	_, _ = db.Exec(`PRAGMA wal_checkpoint(TRUNCATE)`)
	return j, nil
}

func (j *commandJournal) configure() error {
	for _, stmt := range []string{
		`PRAGMA journal_mode=WAL`,
		`PRAGMA journal_size_limit=4194304`,
		`PRAGMA synchronous=FULL`,
		`PRAGMA busy_timeout=5000`,
		`PRAGMA foreign_keys=ON`,
		`CREATE TABLE IF NOT EXISTS streams (
			stream_id TEXT PRIMARY KEY,
			head_seq INTEGER NOT NULL DEFAULT 0,
			updated_at INTEGER NOT NULL
		)`,
		`CREATE TABLE IF NOT EXISTS commands (
			stream_id TEXT NOT NULL,
			seq INTEGER NOT NULL,
			command_id TEXT NOT NULL UNIQUE,
			command_session TEXT NOT NULL DEFAULT '',
			kind TEXT NOT NULL,
			request_hash TEXT NOT NULL,
			preview TEXT NOT NULL DEFAULT '',
			status TEXT NOT NULL,
			pid INTEGER,
			exit_code INTEGER,
			timed_out INTEGER NOT NULL DEFAULT 0,
			error TEXT NOT NULL DEFAULT '',
			result_json TEXT NOT NULL DEFAULT '',
			created_at INTEGER NOT NULL,
			started_at INTEGER,
			finished_at INTEGER,
			updated_at INTEGER NOT NULL,
			PRIMARY KEY (stream_id, seq),
			FOREIGN KEY (stream_id) REFERENCES streams(stream_id)
		)`,
		`CREATE INDEX IF NOT EXISTS idx_commands_stream_time ON commands(stream_id, seq)`,
		`CREATE INDEX IF NOT EXISTS idx_commands_status_time ON commands(status, finished_at)`,
		`CREATE TABLE IF NOT EXISTS fence_watermarks (
			cluster_id TEXT PRIMARY KEY,
			term INTEGER NOT NULL,
			activation_index INTEGER NOT NULL,
			updated_at INTEGER NOT NULL
		)`,
		`CREATE TABLE IF NOT EXISTS update_watermarks (
			id INTEGER PRIMARY KEY CHECK (id = 1),
			major INTEGER NOT NULL,
			minor INTEGER NOT NULL,
			patch INTEGER NOT NULL,
			build_seq INTEGER NOT NULL,
			updated_at INTEGER NOT NULL
		)`,
	} {
		if _, err := j.db.Exec(stmt); err != nil {
			return fmt.Errorf("initialize command journal: %w", err)
		}
	}

	// Additive migration: record the operation class so retryability is a
	// durable, machine-readable property of each command rather than something
	// the caller must guess from HTTP status or by string-matching the command.
	// Old rows predate the column; backfill them from their kind (mirroring
	// kindOperationClass) so existing journals upgrade in place instead of
	// being reset.
	if err := j.addColumn("operation_class", "TEXT NOT NULL DEFAULT ''"); err != nil {
		return err
	}
	if _, err := j.db.Exec(`UPDATE commands SET operation_class=CASE
		WHEN kind IN ('write','edit','upload','transfer-upload','fs-cp') THEN 'idempotent-mutation'
		WHEN kind IN ('exec','session-exec','session-create','session-close','bg-start','bg-kill','fs-rm','fs-mv') THEN 'at-most-once'
		WHEN operation_class='' THEN 'at-most-once'
		ELSE operation_class
	END WHERE operation_class=''`); err != nil {
		return fmt.Errorf("backfill operation_class: %w", err)
	}
	return nil
}

// addColumn adds a column if it is not already present. ALTER TABLE ADD COLUMN
// fails on the second run; guarding on presence keeps the migration idempotent
// and preserves existing rows across node-agent upgrades.
func (j *commandJournal) addColumn(name, decl string) error {
	var count int
	if err := j.db.QueryRow(`SELECT COUNT(*) FROM pragma_table_info('commands') WHERE name=?`, name).Scan(&count); err != nil {
		return fmt.Errorf("inspect commands.%s: %w", name, err)
	}
	if count > 0 {
		return nil
	}
	if _, err := j.db.Exec(fmt.Sprintf(`ALTER TABLE commands ADD COLUMN %s %s`, name, decl)); err != nil {
		return fmt.Errorf("add commands.%s: %w", name, err)
	}
	return nil
}

func (j *commandJournal) close() error {
	if j == nil || j.db == nil {
		return nil
	}
	for {
		j.maintenanceMu.Lock()
		running := j.maintenanceRunning
		j.maintenanceMu.Unlock()
		if !running {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	return j.db.Close()
}

func (j *commandJournal) recoverInterrupted() error {
	now := time.Now().UnixMilli()
	// Any accepted/running command was interrupted by the restart. Its side
	// effect cannot be proven complete, so its status becomes "unknown" — the
	// effective class is unknown-after-crash, derived by journalCommandMap from
	// the status. The static operation_class (recorded from the kind) is
	// preserved so the original operation (exec vs write) stays distinguishable
	// from the crash state. The operator must reconcile (with expectedStatus
	// and a reason) before the stream can advance; this never fabricates
	// "succeeded".
	_, err := j.db.Exec(
		`UPDATE commands
		 SET status='unknown',
		     error=CASE WHEN error='' THEN 'Hand restarted before command completion' ELSE error END,
		     updated_at=?
		 WHERE status IN ('accepted','running')`, now,
	)
	if err != nil {
		return fmt.Errorf("recover interrupted commands: %w", err)
	}
	return nil
}

func journalText(value string, max int) string {
	value = strings.TrimSpace(value)
	if len(value) <= max {
		return value
	}
	return value[:max] + "…"
}

func journalRequest(b reqBody, kind string) (hash string, preview string) {
	copyBody := b
	copyBody.CommandId = nil
	copyBody.CommandSessionId = nil
	copyBody.StreamId = nil
	copyBody.CommandSeq = nil
	copyBody.MutationLane = nil
	copyBody.QueueWaitMs = nil
	copyBody.LeaseHoldMs = nil
	raw, err := json.Marshal(struct {
		Kind string  `json:"kind"`
		Body reqBody `json:"body"`
	}{kind, copyBody})
	if err != nil {
		panic(fmt.Errorf("journalRequest marshal failed: %w", err))
	}
	sum := sha256.Sum256(raw)
	hash = hex.EncodeToString(sum[:])

	switch {
	case b.Program != nil:
		// argv mode: preview the program + arg count so the journal row shows
		// the structured command distinctly from a legacy shell string.
		preview = "argv:" + *b.Program
		if b.Args != nil {
			preview += fmt.Sprintf(" (%d args)", len(*b.Args))
		}
	case b.Command != nil:
		preview = *b.Command
	case b.Path != nil:
		preview = *b.Path
	case b.Src != nil || b.Dst != nil:
		preview = strings.TrimSpace(fmt.Sprintf("%s -> %s", valueOrEmpty(b.Src), valueOrEmpty(b.Dst)))
	case b.UploadId != nil:
		preview = "upload " + *b.UploadId
	case b.BgId != nil:
		preview = "background " + *b.BgId
	}
	return hash, journalText(preview, journalPreviewMax)
}

func valueOrEmpty(value *string) string {
	if value == nil {
		return ""
	}
	return *value
}

func (j *commandJournal) begin(b reqBody, kind string) (*journalHandle, error) {
	return j.beginWithStatus(b, kind, "accepted")
}

func (j *commandJournal) beginRunning(b reqBody, kind string) (*journalHandle, error) {
	return j.beginWithStatus(b, kind, "running")
}

// precheckDuplicate performs a strictly read-only lookup for an already-recorded
// commandId before session-lease admission so replaying an existing commandId
// while a session is busy returns the journal's deterministic duplicate/mismatch
// response instead of 409 session_busy. It writes nothing and consumes no seq.
func (j *commandJournal) precheckDuplicate(b reqBody, kind string) error {
	if j == nil || j.db == nil {
		return nil
	}
	j.diskFullBypassMu.RLock()
	defer j.diskFullBypassMu.RUnlock()
	if b.CommandId == nil || strings.TrimSpace(*b.CommandId) == "" {
		return nil
	}
	if b.StreamId == nil || strings.TrimSpace(*b.StreamId) == "" {
		return nil
	}
	if b.CommandSeq == nil || *b.CommandSeq <= 0 {
		return nil
	}
	commandID := strings.TrimSpace(*b.CommandId)
	var existing journalCommand
	if err := scanJournalCommand(j.db.QueryRow(`SELECT `+journalColumns+` FROM commands WHERE command_id=?`, commandID), &existing); err != nil {
		return nil
	}
	streamID := strings.TrimSpace(*b.StreamId)
	seq := *b.CommandSeq
	var head int64
	if err := j.db.QueryRow(`SELECT head_seq FROM streams WHERE stream_id=?`, streamID).Scan(&head); err != nil {
		head = 0
	}
	hash, _ := journalRequest(b, kind)
	if existing.RequestHash != hash {
		return &journalConflict{
			Reason:       "request_hash_mismatch",
			StreamID:     streamID,
			ExpectedSeq:  head + 1,
			ReceivedSeq:  seq,
			HeadSeq:      head,
			Existing:     &existing,
			ExpectedHash: existing.RequestHash,
			ReceivedHash: hash,
		}
	}
	class := kindOperationClass(kind)
	if class == classIdempotentMutation && (existing.Status == "succeeded" || existing.Status == "failed" || existing.Status == "timed_out" || existing.Status == "canceled") {
		return &journalReplay{Existing: &existing}
	}
	if class == classIdempotentMutation && (existing.Status == "accepted" || existing.Status == "running" || existing.Status == "unknown") {
		return &journalResume{Existing: &existing}
	}
	return &journalConflict{
		Reason:      "duplicate_command_id",
		StreamID:    streamID,
		ExpectedSeq: head + 1,
		ReceivedSeq: seq,
		HeadSeq:     head,
		Existing:    &existing,
	}
}

func isSqliteFullError(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, syscall.ENOSPC) {
		return true
	}
	var coded interface{ Code() int }
	if errors.As(err, &coded) && (coded.Code()&0xff) == 13 {
		return true
	}
	lower := strings.ToLower(err.Error())
	return strings.Contains(lower, "database or disk is full") ||
		strings.Contains(lower, "no space left on device") ||
		strings.Contains(lower, "not enough space on the disk")
}

// tryReclaimWalOnFull truncates committed WAL frames back to 0 bytes so OS
// filesystem blocks are returned immediately. Callers MUST ensure any active
// *sql.Tx on this SetMaxOpenConns(1) DB has already been rolled back first.
func (j *commandJournal) tryReclaimWalOnFull() {
	if j == nil || j.db == nil {
		return
	}
	_, _ = j.db.Exec(`PRAGMA wal_checkpoint(TRUNCATE)`)
}

func (j *commandJournal) setTestInjectSqliteFull(fn func(op string) error) {
	if j == nil {
		return
	}
	j.testInjectMu.Lock()
	j.testInjectSqliteFull = fn
	j.testInjectMu.Unlock()
}

func (j *commandJournal) injectedFullErr(op string) error {
	if j == nil {
		return nil
	}
	j.testInjectMu.Lock()
	fn := j.testInjectSqliteFull
	j.testInjectMu.Unlock()
	if fn != nil {
		return fn(op)
	}
	return nil
}

func (j *commandJournal) beginWithStatus(b reqBody, kind, initialStatus string) (*journalHandle, error) {
	if j != nil {
		j.diskFullBypassMu.RLock()
		defer j.diskFullBypassMu.RUnlock()
	}
	h, err := j.beginWithStatusOnce(b, kind, initialStatus)
	if err != nil && isSqliteFullError(err) {
		j.tryReclaimWalOnFull()
		return j.beginWithStatusOnce(b, kind, initialStatus)
	}
	return h, err
}

func (j *commandJournal) beginWithStatusOnce(b reqBody, kind, initialStatus string) (*journalHandle, error) {
	if b.CommandId == nil || strings.TrimSpace(*b.CommandId) == "" {
		return nil, errors.New("commandId is required")
	}
	if b.StreamId == nil || strings.TrimSpace(*b.StreamId) == "" {
		return nil, errors.New("streamId is required")
	}
	if b.CommandSeq == nil || *b.CommandSeq <= 0 {
		return nil, errors.New("commandSeq must be a positive integer")
	}
	if err := j.injectedFullErr("begin"); err != nil {
		return nil, err
	}
	commandID := strings.TrimSpace(*b.CommandId)
	streamID := strings.TrimSpace(*b.StreamId)
	seq := *b.CommandSeq
	hash, preview := journalRequest(b, kind)
	class := kindOperationClass(kind)
	now := time.Now().UnixMilli()

	tx, err := j.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	if _, err := tx.Exec(`INSERT OR IGNORE INTO streams(stream_id, head_seq, updated_at) VALUES(?, 0, ?)`, streamID, now); err != nil {
		return nil, err
	}
	var head int64
	if err := tx.QueryRow(`SELECT head_seq FROM streams WHERE stream_id=?`, streamID).Scan(&head); err != nil {
		return nil, err
	}
	// Duplicate commandId/idempotency-key handling is request-hash-aware and
	// class-aware so a lost HTTP response never produces a second side effect:
	//   - Same commandId, DIFFERENT request body (request hash mismatch): a
	//     machine-recognizable *journalConflict{Reason:"request_hash_mismatch"}
	//     (409). A different body under the same idempotency key is never safe
	//     to replay or resume, regardless of class or status — the caller must
	//     use a new commandId. Because Kind is part of the hashed payload, a
	//     different kind also surfaces here.
	//   - Same commandId, SAME body, finished idempotent-mutation: return the
	//     existing result (a safe replay) via *journalReplay;
	//   - Same commandId, SAME body, in-flight (accepted/running/unknown): a
	//     *journalResume for observation or operation-specific upload
	//     reattachment, never generic re-execution;
	//   - Same commandId, SAME body, everything else (at-most-once finished,
	//     or any class that is not safely resumable): an explicit
	//     *journalConflict{Reason:"duplicate_command_id"} carrying the existing
	//     record, so the caller must reconcile or wait rather than re-execute.
	var existing journalCommand
	if err := scanJournalCommand(tx.QueryRow(`SELECT `+journalColumns+` FROM commands WHERE command_id=?`, commandID), &existing); err == nil {
		if existing.RequestHash != hash {
			return nil, &journalConflict{Reason: "request_hash_mismatch", StreamID: streamID, ExpectedSeq: head + 1, ReceivedSeq: seq, HeadSeq: head, Existing: &existing, ExpectedHash: existing.RequestHash, ReceivedHash: hash}
		}
		if class == classIdempotentMutation && (existing.Status == "succeeded" || existing.Status == "failed" || existing.Status == "timed_out" || existing.Status == "canceled") {
			return nil, &journalReplay{Existing: &existing}
		}
		// A matching nonterminal mutation is observed, never re-executed.
		// Upload handlers may additionally resolve a native live resource;
		// this class alone provides no resumability guarantee.
		if class == classIdempotentMutation && (existing.Status == "accepted" || existing.Status == "running" || existing.Status == "unknown") {
			return nil, &journalResume{Existing: &existing}
		}
		return nil, &journalConflict{Reason: "duplicate_command_id", StreamID: streamID, ExpectedSeq: head + 1, ReceivedSeq: seq, HeadSeq: head, Existing: &existing}
	} else if !errors.Is(err, sql.ErrNoRows) {
		return nil, err
	}
	if err := scanJournalCommand(tx.QueryRow(`SELECT `+journalColumns+` FROM commands WHERE stream_id=? AND seq=?`, streamID, seq), &existing); err == nil {
		return nil, &journalConflict{Reason: "sequence_already_used", StreamID: streamID, ExpectedSeq: head + 1, ReceivedSeq: seq, HeadSeq: head, Existing: &existing}
	} else if !errors.Is(err, sql.ErrNoRows) {
		return nil, err
	}
	if seq != head+1 {
		return nil, &journalConflict{Reason: "sequence_gap", StreamID: streamID, ExpectedSeq: head + 1, ReceivedSeq: seq, HeadSeq: head}
	}
	var startedAt any
	if initialStatus == "running" {
		startedAt = now
	}
	if _, err := tx.Exec(`INSERT INTO commands(stream_id, seq, command_id, command_session, kind, operation_class, request_hash, preview, status, started_at, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
		streamID, seq, commandID, valueOrEmpty(b.CommandSessionId), kind, string(class), hash, preview, initialStatus, startedAt, now, now); err != nil {
		return nil, err
	}
	if _, err := tx.Exec(`UPDATE streams SET head_seq=?, updated_at=? WHERE stream_id=?`, seq, now, streamID); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	j.maybeMaintenance()
	return &journalHandle{streamID: streamID, seq: seq, commandID: commandID, commandSession: valueOrEmpty(b.CommandSessionId), kind: kind, class: class}, nil
}

func (j *commandJournal) markRunning(h *journalHandle, pid *int) error {
	if h == nil {
		return nil
	}
	now := time.Now().UnixMilli()
	// Guard like finish: if a reconcile/abort terminalized the row in the
	// microsecond window between begin and markRunning, a late markRunning must
	// not flip a terminal (e.g. canceled) row back to running.
	_, err := j.db.Exec(`UPDATE commands SET status='running', pid=?, started_at=COALESCE(started_at, ?), updated_at=? WHERE stream_id=? AND seq=? AND status IN ('accepted','unknown')`, nullableInt(pid), now, now, h.streamID, h.seq)
	return err
}

func (j *commandJournal) recordPID(h *journalHandle, pid int) error {
	if j == nil || j.db == nil || h == nil || pid <= 0 {
		return nil
	}
	now := time.Now().UnixMilli()
	_, err := j.db.Exec(
		`UPDATE commands SET pid = ?, updated_at = ? WHERE stream_id = ? AND seq = ? AND command_id = ? AND status IN ('accepted', 'running', 'unknown')`,
		pid, now, h.streamID, h.seq, h.commandID,
	)
	return err
}

func nullableInt(value *int) any {
	if value == nil {
		return nil
	}
	return *value
}

// journalTerminalConflict preserves an operator's terminal decision while
// reporting the different outcome observed by the executing operation.
type journalTerminalConflict struct {
	IntendedStatus string
	DurableStatus  string
}

func (e *journalTerminalConflict) Error() string {
	return fmt.Sprintf("journal terminal conflict: intended %s, durable %s", e.IntendedStatus, e.DurableStatus)
}

// validateReadOnlyForDiskFullBypass performs fail-closed read-only validation
// of commandId, streamId, and commandSeq when SQLITE_FULL prevents opening a
// write transaction prior to emergency /fs/rm cleanup.
func (j *commandJournal) validateReadOnlyForDiskFullBypass(b reqBody, kind string) (map[string]any, int) {
	if j == nil || j.db == nil {
		return nil, 0
	}
	if b.CommandId == nil || strings.TrimSpace(*b.CommandId) == "" {
		return map[string]any{"error": "commandId is required"}, http.StatusBadRequest
	}
	if b.StreamId == nil || strings.TrimSpace(*b.StreamId) == "" {
		return map[string]any{"error": "streamId is required"}, http.StatusBadRequest
	}
	if b.CommandSeq == nil || *b.CommandSeq <= 0 {
		return map[string]any{"error": "commandSeq must be a positive integer"}, http.StatusBadRequest
	}
	commandID := strings.TrimSpace(*b.CommandId)
	streamID := strings.TrimSpace(*b.StreamId)
	seq := *b.CommandSeq
	hash, _ := journalRequest(b, kind)
	class := kindOperationClass(kind)

	var head int64
	if err := j.db.QueryRow(`SELECT head_seq FROM streams WHERE stream_id=?`, streamID).Scan(&head); err != nil {
		if !errors.Is(err, sql.ErrNoRows) {
			return map[string]any{"error": "journal read failed: " + err.Error(), "errorCode": "command_journal_unavailable"}, http.StatusServiceUnavailable
		}
		head = 0
	}

	var existing journalCommand
	if err := scanJournalCommand(j.db.QueryRow(`SELECT `+journalColumns+` FROM commands WHERE command_id=?`, commandID), &existing); err == nil {
		if existing.RequestHash != hash {
			payload, status := journalConflictPayload(&journalConflict{
				Reason: "request_hash_mismatch", StreamID: streamID, ExpectedSeq: head + 1, ReceivedSeq: seq, HeadSeq: head,
				Existing: &existing, ExpectedHash: existing.RequestHash, ReceivedHash: hash,
			})
			return payload, status
		}
		if class == classIdempotentMutation && (existing.Status == "succeeded" || existing.Status == "failed" || existing.Status == "timed_out" || existing.Status == "canceled") {
			return replayPayload(&journalReplay{Existing: &existing}), http.StatusOK
		}
		if class == classIdempotentMutation && (existing.Status == "accepted" || existing.Status == "running" || existing.Status == "unknown") {
			return resumePayload(&journalResume{Existing: &existing}), http.StatusConflict
		}
		payload, status := journalConflictPayload(&journalConflict{
			Reason: "duplicate_command_id", StreamID: streamID, ExpectedSeq: head + 1, ReceivedSeq: seq, HeadSeq: head, Existing: &existing,
		})
		return payload, status
	} else if !errors.Is(err, sql.ErrNoRows) {
		return map[string]any{"error": "journal read failed: " + err.Error(), "errorCode": "command_journal_unavailable"}, http.StatusServiceUnavailable
	}

	if err := scanJournalCommand(j.db.QueryRow(`SELECT `+journalColumns+` FROM commands WHERE stream_id=? AND seq=?`, streamID, seq), &existing); err == nil {
		payload, status := journalConflictPayload(&journalConflict{
			Reason: "sequence_already_used", StreamID: streamID, ExpectedSeq: head + 1, ReceivedSeq: seq, HeadSeq: head, Existing: &existing,
		})
		return payload, status
	} else if !errors.Is(err, sql.ErrNoRows) {
		return map[string]any{"error": "journal read failed: " + err.Error(), "errorCode": "command_journal_unavailable"}, http.StatusServiceUnavailable
	}

	if seq != head+1 {
		payload, status := journalConflictPayload(&journalConflict{
			Reason: "sequence_gap", StreamID: streamID, ExpectedSeq: head + 1, ReceivedSeq: seq, HeadSeq: head,
		})
		return payload, status
	}
	return nil, 0
}

// recordCompletedSingleTx atomically inserts a terminal command row, stores its
// finalResult, and advances streams.head_seq in a single SQLite transaction.
// Used after an emergency disk-full /fs/rm frees disk space so head_seq never
// splits from terminal completion if space is still tight.
func (j *commandJournal) recordCompletedSingleTx(b reqBody, kind, status string, payload any, exitCode *int, timedOut bool, errText string) (*journalHandle, error) {
	h, err := j.recordCompletedSingleTxOnce(b, kind, status, payload, exitCode, timedOut, errText)
	if err != nil && isSqliteFullError(err) {
		j.tryReclaimWalOnFull()
		return j.recordCompletedSingleTxOnce(b, kind, status, payload, exitCode, timedOut, errText)
	}
	return h, err
}

func (j *commandJournal) recordCompletedSingleTxOnce(b reqBody, kind, status string, payload any, exitCode *int, timedOut bool, errText string) (*journalHandle, error) {
	if err := j.injectedFullErr("recordCompleted"); err != nil {
		return nil, err
	}
	commandID := strings.TrimSpace(*b.CommandId)
	streamID := strings.TrimSpace(*b.StreamId)
	seq := *b.CommandSeq
	hash, preview := journalRequest(b, kind)
	class := kindOperationClass(kind)
	now := time.Now().UnixMilli()

	tx, err := j.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	if _, err := tx.Exec(`INSERT OR IGNORE INTO streams(stream_id, head_seq, updated_at) VALUES(?, 0, ?)`, streamID, now); err != nil {
		return nil, err
	}
	var head int64
	if err := tx.QueryRow(`SELECT head_seq FROM streams WHERE stream_id=?`, streamID).Scan(&head); err != nil {
		return nil, err
	}
	if seq != head+1 {
		return nil, &journalConflict{Reason: "sequence_gap", StreamID: streamID, ExpectedSeq: head + 1, ReceivedSeq: seq, HeadSeq: head}
	}
	if _, err := tx.Exec(
		`INSERT INTO commands(stream_id, seq, command_id, command_session, kind, operation_class, request_hash, preview, status, exit_code, timed_out, error, result_json, started_at, finished_at, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		streamID, seq, commandID, valueOrEmpty(b.CommandSessionId), kind, string(class), hash, preview,
		status, nullableInt(exitCode), boolInt(timedOut), journalText(errText, journalPreviewMax), "{}", now, now, now, now,
	); err != nil {
		return nil, err
	}
	summary, err := j.finalResult(tx, "command", commandID, resultRetention(kind), status, payload, status != "unknown")
	if err != nil {
		return nil, err
	}
	raw, err := json.Marshal(summary)
	if err != nil {
		return nil, err
	}
	if _, err := tx.Exec(`UPDATE commands SET result_json=? WHERE stream_id=? AND seq=?`, string(raw), streamID, seq); err != nil {
		return nil, err
	}
	if _, err := tx.Exec(`UPDATE streams SET head_seq=?, updated_at=? WHERE stream_id=?`, seq, now, streamID); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	j.maybeMaintenance()
	_ = j.gcResults()
	return &journalHandle{streamID: streamID, seq: seq, commandID: commandID, commandSession: valueOrEmpty(b.CommandSessionId), kind: kind, class: class}, nil
}

func (j *commandJournal) finish(h *journalHandle, status string, payload any, exitCode *int, timedOut bool, errText string) error {
	if h == nil {
		return nil
	}
	err := j.finishOnce(h, status, payload, exitCode, timedOut, errText)
	if err != nil && isSqliteFullError(err) {
		j.tryReclaimWalOnFull()
		return j.finishOnce(h, status, payload, exitCode, timedOut, errText)
	}
	return err
}

func (j *commandJournal) finishOnce(h *journalHandle, status string, payload any, exitCode *int, timedOut bool, errText string) error {
	if h == nil {
		return nil
	}
	if err := j.injectedFullErr("finish"); err != nil {
		return err
	}
	tx, err := j.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var current string
	if err = tx.QueryRow(`SELECT status FROM commands WHERE stream_id=? AND seq=? AND command_id=?`, h.streamID, h.seq, h.commandID).Scan(&current); err != nil {
		return err
	}
	if current != "accepted" && current != "running" && current != "unknown" {
		// Reconcile can finish the command before its process exits. Preserve the
		// operator's durable decision while sealing the now-finished collector so
		// its detail is neither lost nor protected from GC forever.
		detail := resultMap(payload)
		if current != status {
			detail["processStatus"] = status
			detail["status"] = current
		}
		if _, err = j.finalResult(tx, "command", h.commandID, resultRetention(h.kind), current, detail, true); err != nil {
			return err
		}
		if err = tx.Commit(); err != nil {
			return err
		}
		j.captureErrors.Delete(j.resultID("command", h.commandID))
		if gcErr := j.gcResults(); gcErr != nil {
			fmt.Fprintf(os.Stderr, "[node-agent] result GC after terminal finish failed: %v\n", gcErr)
		}
		if current != status {
			return &journalTerminalConflict{IntendedStatus: status, DurableStatus: current}
		}
		return nil
	}
	summary, err := j.finalResult(tx, "command", h.commandID, resultRetention(h.kind), status, payload, status != "unknown")
	if err != nil {
		return err
	}
	raw, err := json.Marshal(summary)
	if err != nil {
		return err
	}
	now := time.Now().UnixMilli()
	_, err = tx.Exec(`UPDATE commands SET status=?,exit_code=?,timed_out=?,error=?,result_json=?,finished_at=?,updated_at=? WHERE stream_id=? AND seq=?`, status, nullableInt(exitCode), boolInt(timedOut), journalText(errText, journalPreviewMax), string(raw), now, now, h.streamID, h.seq)
	if err != nil {
		return err
	}
	if err = tx.Commit(); err != nil {
		return err
	}
	j.captureErrors.Delete(j.resultID("command", h.commandID))
	j.maybeMaintenance()
	if gcErr := j.gcResults(); gcErr != nil {
		fmt.Fprintf(os.Stderr, "[node-agent] result GC after finish failed: %v\n", gcErr)
	}
	return nil
}

func boolInt(value bool) int {
	if value {
		return 1
	}
	return 0
}

// checkAndAdvanceFence atomically enforces monotonic (term, activationIndex)
// watermarks per cluster_id in a single SQLite transaction.
//   - incoming < seen: returns stale=true with the persisted high watermark;
//   - incoming > seen (or unseen): atomically upserts and commits the new watermark;
//   - incoming == seen: idempotent allow without writing.
func (j *commandJournal) checkAndAdvanceFence(clusterID string, term, activationIndex int64) (stale bool, seenTerm, seenActivationIndex int64, err error) {
	stale, seenTerm, seenActivationIndex, err = j.checkAndAdvanceFenceOnce(clusterID, term, activationIndex)
	if err != nil && isSqliteFullError(err) {
		j.tryReclaimWalOnFull()
		return j.checkAndAdvanceFenceOnce(clusterID, term, activationIndex)
	}
	return stale, seenTerm, seenActivationIndex, err
}

func (j *commandJournal) checkAndAdvanceFenceOnce(clusterID string, term, activationIndex int64) (stale bool, seenTerm, seenActivationIndex int64, err error) {
	if j == nil || j.db == nil {
		return false, 0, 0, errors.New("command journal is closed")
	}
	if err := j.injectedFullErr("fence"); err != nil {
		return false, 0, 0, err
	}
	tx, err := j.db.Begin()
	if err != nil {
		return false, 0, 0, err
	}
	defer tx.Rollback()

	var curTerm, curAct int64
	rowErr := tx.QueryRow(
		`SELECT term, activation_index FROM fence_watermarks WHERE cluster_id=?`,
		clusterID,
	).Scan(&curTerm, &curAct)
	if rowErr != nil && !errors.Is(rowErr, sql.ErrNoRows) {
		return false, 0, 0, rowErr
	}
	if rowErr == nil {
		if term < curTerm || (term == curTerm && activationIndex < curAct) {
			return true, curTerm, curAct, nil
		}
		if term == curTerm && activationIndex == curAct {
			return false, curTerm, curAct, nil
		}
	}

	now := time.Now().UnixMilli()
	if _, err := tx.Exec(
		`INSERT INTO fence_watermarks(cluster_id, term, activation_index, updated_at)
		 VALUES(?, ?, ?, ?)
		 ON CONFLICT(cluster_id) DO UPDATE SET
			term=excluded.term,
			activation_index=excluded.activation_index,
			updated_at=excluded.updated_at`,
		clusterID, term, activationIndex, now,
	); err != nil {
		return false, 0, 0, err
	}
	if err := tx.Commit(); err != nil {
		return false, 0, 0, err
	}
	return false, term, activationIndex, nil
}

func (j *commandJournal) readUpdateWatermark() (*updateWatermarkState, error) {
	if j == nil || j.db == nil {
		return nil, errors.New("command journal is closed")
	}
	var st updateWatermarkState
	err := j.db.QueryRow(
		`SELECT major, minor, patch, build_seq FROM update_watermarks WHERE id=1`,
	).Scan(&st.major, &st.minor, &st.patch, &st.buildSeq)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if st.major < 0 || st.minor < 0 || st.patch < 0 || st.buildSeq < 0 {
		return nil, fmt.Errorf("corrupt negative update watermark: %+v", st)
	}
	return &st, nil
}

// advanceUpdateWatermark atomically persists (major, minor, patch, buildSeq) in
// the singleton update_watermarks row if it is strictly greater than any stored
// watermark. Equal or lower candidates are left untouched.
func (j *commandJournal) advanceUpdateWatermark(major, minor, patch int, buildSeq int64) error {
	if j == nil || j.db == nil {
		return errors.New("command journal is closed")
	}
	if major < 0 || minor < 0 || patch < 0 || buildSeq < 0 {
		return fmt.Errorf("invalid negative update watermark (%d.%d.%d buildSeq=%d)", major, minor, patch, buildSeq)
	}
	tx, err := j.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()

	candidate := updateWatermarkState{
		major:    major,
		minor:    minor,
		patch:    patch,
		buildSeq: buildSeq,
	}
	var cur updateWatermarkState
	rowErr := tx.QueryRow(
		`SELECT major, minor, patch, build_seq FROM update_watermarks WHERE id=1`,
	).Scan(&cur.major, &cur.minor, &cur.patch, &cur.buildSeq)
	if rowErr != nil && !errors.Is(rowErr, sql.ErrNoRows) {
		return rowErr
	}
	if rowErr == nil {
		if cur.major < 0 || cur.minor < 0 || cur.patch < 0 || cur.buildSeq < 0 {
			return fmt.Errorf("corrupt negative update watermark: %+v", cur)
		}
		if compareUpdateWatermark(candidate, cur) <= 0 {
			return nil
		}
	}

	now := time.Now().UnixMilli()
	if _, err := tx.Exec(
		`INSERT INTO update_watermarks(id, major, minor, patch, build_seq, updated_at)
		 VALUES(1, ?, ?, ?, ?, ?)
		 ON CONFLICT(id) DO UPDATE SET
			major=excluded.major,
			minor=excluded.minor,
			patch=excluded.patch,
			build_seq=excluded.build_seq,
			updated_at=excluded.updated_at`,
		major, minor, patch, buildSeq, now,
	); err != nil {
		return err
	}
	return tx.Commit()
}
