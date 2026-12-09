package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestResultBudgetReclaimsForPendingAppend(t *testing.T) {
	j, err := openCommandJournal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()
	h, err := j.begin(journalReq("node:review-budget", "old", 1), "write")
	if err != nil {
		t.Fatal(err)
	}
	if err = j.finish(h, "succeeded", map[string]any{"content": strings.Repeat("x", 600)}, nil, false, ""); err != nil {
		t.Fatal(err)
	}
	var used int64
	j.db.QueryRow(`SELECT SUM(length(data)) FROM result_chunks`).Scan(&used)
	j.resultBudget = used + 10
	c := j.capture("command", "next", "foreground")
	c.writer("stdout").Write([]byte(strings.Repeat("n", 20)))
	old, _ := j.resultStatus(j.resultID("command", "old"))
	t.Logf("used=%d budget=%d oldState=%v captureError=%v", used, j.resultBudget, old["state"], c.err)
	if c.err != nil {
		t.Fatalf("capture rejected while %d reclaimable bytes remain", used)
	}
}

func TestInterruptedResultSealsWithoutChangingCommandUnknown(t *testing.T) {
	dir := t.TempDir()
	j, err := openCommandJournal(dir)
	if err != nil {
		t.Fatal(err)
	}
	h, err := j.begin(journalReq("node:review-crash", "crashed", 1), "exec")
	if err != nil {
		t.Fatal(err)
	}
	j.markRunning(h, nil)
	c := j.capture("command", "crashed", "foreground")
	c.writer("stdout").Write([]byte(strings.Repeat("x", 600)))
	id := c.id
	j.close()
	j, err = openCommandJournal(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()
	before, err := j.commandStatus("crashed")
	if err != nil || before["status"] != "unknown" {
		t.Fatal(before, err)
	}
	metaBefore, _ := j.resultStatus(id)
	if metaBefore["resultBytes"].(int64) < 600 || metaBefore["captureComplete"] != false {
		t.Fatal(metaBefore)
	}
	if _, err = j.reconcile("crashed", "canceled", "unknown", "process was interrupted"); err != nil {
		t.Fatal(err)
	}
	j.resultBudget = 1
	if err = j.gcResults(); err != nil {
		t.Fatal(err)
	}
	var publication int
	j.db.QueryRow(`SELECT publication_complete FROM result_objects WHERE result_id=?`, id).Scan(&publication)
	meta, _ := j.resultStatus(id)
	t.Logf("after restart + terminal reconcile + budget=1: publication=%d status=%v", publication, meta)
	if meta["state"] != "expired" {
		t.Fatal("terminal interrupted collector can never enter GC")
	}
}

func TestObservationAfterGCGetsFreshReadableIdentity(t *testing.T) {
	j, err := openCommandJournal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()
	largeX := strings.Repeat("x", modelResultBytes+1024)
	first := j.publishObservation("/read", map[string]any{"content": largeX})
	id := first["resultRef"].(map[string]any)["id"].(string)
	j.resultBudget = 1
	j.gcResults()
	j.resultBudget = defaultResultBudget
	again := j.publishObservation("/read", map[string]any{"content": largeX})
	nextID := again["resultRef"].(map[string]any)["id"].(string)
	if nextID == id {
		t.Fatal("new observation reused an expired identity")
	}
	if old, code := j.resultStatus(id); code != 410 || old["state"] != "expired" {
		t.Fatal(old, code)
	}
	state, code := j.resultStatus(nextID)
	if code != 200 || state["state"] != "ready" || again["resultState"] != "ready" {
		t.Fatal(again, state, code)
	}
	if got := readResultBytes(t, j, nextID, "payload"); !strings.Contains(string(got), largeX) {
		t.Fatal("snapshot detail lost")
	}
	j.resultBudget = 1
	tiny := j.publishObservation("/read", map[string]any{"content": strings.Repeat("y", modelResultBytes+1024)})
	if tiny["resultState"] != "expired" || tiny["captureComplete"] != false {
		t.Fatal("advertises ready immediately reclaimed snapshot", tiny)
	}
}

func TestHealthDoesNotWriteResultObjectsAndGCPrunesExpiredTombstones(t *testing.T) {
	j, err := openCommandJournal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()

	srv := handler(&config{token: "tok", journal: j}, time.Now())
	req := httptest.NewRequest(http.MethodGet, "/health", nil)
	req.Header.Set("Authorization", "Bearer tok")
	rec := httptest.NewRecorder()
	srv.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("/health status = %d", rec.Code)
	}
	var count int
	if err := j.db.QueryRow(`SELECT COUNT(*) FROM result_objects`).Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != 0 {
		t.Fatalf("/health wrote %d rows to result_objects; want 0", count)
	}

	// Verify reconcile seals unfinalized command results for interrupted (unknown) commands so GC can reclaim them.
	h, err := j.begin(journalReq("node:reconcile-seal", "cmd-rec", 1), "exec")
	if err != nil {
		t.Fatal(err)
	}
	cap := j.capture("command", h.commandID, "foreground")
	_, _ = cap.writer("stdout").Write([]byte("partial"))
	if _, err := j.db.Exec(`UPDATE commands SET status='unknown' WHERE command_id=?`, h.commandID); err != nil {
		t.Fatal(err)
	}
	if _, err := j.reconcile(h.commandID, "failed", "unknown", "abandoned"); err != nil {
		t.Fatal(err)
	}
	var pub, capComplete int
	var finalizedAt, totalBytes int64
	var state string
	if err := j.db.QueryRow(`SELECT publication_complete, capture_complete, COALESCE(finalized_at, 0), total_bytes, state FROM result_objects WHERE source_id=?`, h.commandID).Scan(&pub, &capComplete, &finalizedAt, &totalBytes, &state); err != nil {
		t.Fatal(err)
	}
	if pub != 1 || capComplete != 0 || finalizedAt <= 0 || totalBytes != int64(len("partial")) || state != "incomplete" {
		t.Fatalf("reconcile did not seal result_object cleanly: pub=%d cap=%d finalizedAt=%d bytes=%d state=%q", pub, capComplete, finalizedAt, totalBytes, state)
	}

	// Seed 1030 expired tombstones and ensure gcResults prunes down to cap (1024).
	tx, err := j.db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 1030; i++ {
		if _, err := tx.Exec(`INSERT INTO result_objects(result_id,source_kind,source_id,retention_class,state,summary_json,total_bytes,capture_complete,publication_complete,created_at,finalized_at,expired_at) VALUES(?,'observation',?,'other','expired','{}',0,1,1,1,1,?)`,
			fmt.Sprintf("obs-exp-%04d", i), fmt.Sprintf("src-%04d", i), int64(i+1)); err != nil {
			tx.Rollback()
			t.Fatal(err)
		}
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	if err := j.gcResults(); err != nil {
		t.Fatal(err)
	}
	if err := j.db.QueryRow(`SELECT COUNT(*) FROM result_objects WHERE state='expired'`).Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count > 1024 {
		t.Fatalf("expired tombstone count = %d; want <= 1024", count)
	}
}

func TestSmallObservationsSkipSQLiteWhileLargePersist(t *testing.T) {
	j, err := openCommandJournal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()

	dir := t.TempDir()
	smallFile := filepath.Join(dir, "small.txt")
	smallContent := strings.Repeat("small-line\n", 100) // ~1.1 KiB <= 12 KiB
	if err := os.WriteFile(smallFile, []byte(smallContent), 0o600); err != nil {
		t.Fatal(err)
	}
	largeFile := filepath.Join(dir, "large.txt")
	largeContent := strings.Repeat("large-line-0123456789\n", 1600) // ~35.2 KiB > 12 KiB
	if err := os.WriteFile(largeFile, []byte(largeContent), 0o600); err != nil {
		t.Fatal(err)
	}

	outRing, _ := newBgTextRing(1024, "utf8")
	errRing, _ := newBgTextRing(1024, "utf8")
	_, _ = outRing.Write([]byte("bg-live\n"))
	bgID := randHex(16)
	bgMu.Lock()
	bgJobs[bgID] = &bgJob{id: bgID, stdout: outRing, stderr: errRing, status: "running", started: time.Now(), retention: "manual"}
	bgMu.Unlock()
	defer func() { bgMu.Lock(); delete(bgJobs, bgID); bgMu.Unlock() }()

	h := handler(&config{token: "results-test", journal: j}, time.Now())

	// Small /bg/status, /command/head, /fs/stat, /read (<= 12 KiB) must write 0 rows.
	for _, tc := range []struct {
		path string
		body map[string]any
	}{
		{path: "/bg/status", body: map[string]any{"bgId": bgID}},
		{path: "/command/head", body: map[string]any{"streamId": "node:small-probe"}},
		{path: "/fs/stat", body: map[string]any{"path": smallFile}},
		{path: "/read", body: map[string]any{"path": smallFile}},
	} {
		res, code := resultRequest(t, h, tc.path, tc.body, "")
		if code != http.StatusOK {
			t.Fatalf("POST %s status = %d: %+v", tc.path, code, res)
		}
		if _, hasRef := res["resultRef"]; hasRef {
			t.Fatalf("small POST %s unexpectedly wrote resultRef: %+v", tc.path, res)
		}
	}
	var obsRows int
	if err := j.db.QueryRow(`SELECT COUNT(*) FROM result_objects`).Scan(&obsRows); err != nil {
		t.Fatal(err)
	}
	if obsRows != 0 {
		t.Fatalf("small observations wrote %d rows to result_objects; want 0", obsRows)
	}

	// Large /read (> 12 KiB) must persist and expose resultRef.
	readRes, code := resultRequest(t, h, "/read", map[string]any{"path": largeFile}, "")
	if code != http.StatusOK || readRes["resultRef"] == nil || readRes["content"] != largeContent {
		t.Fatalf("large /read failed to persist: %d %+v", code, readRes)
	}
	readID := readRes["resultRef"].(map[string]any)["id"].(string)
	var storedRead map[string]any
	if err := json.Unmarshal(readResultBytes(t, j, readID, "payload"), &storedRead); err != nil || storedRead["content"] != largeContent {
		t.Fatalf("large /read stored payload mismatch: %v", err)
	}

	// Large /command/list (> 12 KiB) must persist and expose resultRef.
	for i := int64(1); i <= 60; i++ {
		handle, err := j.begin(journalReq("node:big-list", fmt.Sprintf("big-list-%d", i), i), "write")
		if err != nil {
			t.Fatal(err)
		}
		if err := j.finish(handle, "succeeded", map[string]any{"bytes": 1}, nil, false, ""); err != nil {
			t.Fatal(err)
		}
	}
	listRes, code := resultRequest(t, h, "/command/list", map[string]any{"streamId": "node:big-list"}, "")
	if code != http.StatusOK || listRes["resultRef"] == nil || listRes["commands"] == nil {
		t.Fatalf("large /command/list failed to persist: %d %+v", code, listRes)
	}
	if err := j.db.QueryRow(`SELECT COUNT(*) FROM result_objects WHERE source_kind='observation'`).Scan(&obsRows); err != nil {
		t.Fatal(err)
	}
	if obsRows != 2 {
		t.Fatalf("large observations wrote %d observation rows; want 2", obsRows)
	}
}

func TestGCObservationTombstonePruningPreservesCommandTombstones(t *testing.T) {
	j, err := openCommandJournal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()

	// Create and expire 5 real command results with older expired_at timestamps.
	cmdIDs := []string{"cmd-tomb-1", "cmd-tomb-2", "cmd-tomb-3", "cmd-tomb-4", "cmd-tomb-5"}
	for i, cmdID := range cmdIDs {
		h, err := j.begin(journalReq("node:tomb-iso", cmdID, int64(i+1)), "write")
		if err != nil {
			t.Fatal(err)
		}
		if err := j.finish(h, "succeeded", map[string]any{"bytes": 100, "content": strings.Repeat("a", 500)}, nil, false, ""); err != nil {
			t.Fatal(err)
		}
	}
	j.resultBudget = 1
	if err := j.gcResults(); err != nil {
		t.Fatal(err)
	}
	j.resultBudget = defaultResultBudget
	// Give command tombstones older expired_at than all 1030 observation tombstones
	// so any un-scoped tombstone pruning would have evicted them first.
	if _, err := j.db.Exec(`UPDATE result_objects SET expired_at=10 WHERE source_kind='command' AND state='expired'`); err != nil {
		t.Fatal(err)
	}

	// Seed 1030 expired observation tombstones with newer expired_at timestamps.
	tx, err := j.db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 1030; i++ {
		if _, err := tx.Exec(`INSERT INTO result_objects(result_id,source_kind,source_id,retention_class,state,summary_json,total_bytes,capture_complete,publication_complete,created_at,finalized_at,expired_at) VALUES(?,'observation',?,'other','expired','{}',0,1,1,1,1,?)`,
			fmt.Sprintf("obs-iso-%04d", i), fmt.Sprintf("obs-src-%04d", i), int64(1000+i)); err != nil {
			tx.Rollback()
			t.Fatal(err)
		}
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}

	if err := j.gcResults(); err != nil {
		t.Fatal(err)
	}

	var obsExpired, cmdExpired int
	if err := j.db.QueryRow(`SELECT COUNT(*) FROM result_objects WHERE source_kind='observation' AND state='expired'`).Scan(&obsExpired); err != nil {
		t.Fatal(err)
	}
	if obsExpired > 1024 {
		t.Fatalf("expired observation tombstones = %d; want <= 1024", obsExpired)
	}
	if err := j.db.QueryRow(`SELECT COUNT(*) FROM result_objects WHERE source_kind='command' AND state='expired'`).Scan(&cmdExpired); err != nil {
		t.Fatal(err)
	}
	if cmdExpired != len(cmdIDs) {
		t.Fatalf("expired command tombstones = %d; want %d (100%% preserved)", cmdExpired, len(cmdIDs))
	}

	for _, cmdID := range cmdIDs {
		resID := j.resultID("command", cmdID)
		if res, code := j.resultStatus(resID); code != 410 || res["errorCode"] != "result_expired" {
			t.Fatalf("resultStatus(%s) = %d %+v; want 410 result_expired", cmdID, code, res)
		}
		if res, code := j.resultRead(resID, "payload", 0, 1024); code != 410 || res["errorCode"] != "result_expired" {
			t.Fatalf("resultRead(%s) = %d %+v; want 410 result_expired", cmdID, code, res)
		}
		st, err := j.commandStatus(cmdID)
		if err != nil || st["resultState"] != "expired" {
			t.Fatalf("commandStatus(%s) = %+v (err=%v); want resultState=expired", cmdID, st, err)
		}
	}

	// Orphaned expired command tombstones are cleaned up in maintenance only after
	// their owning commands row has been deleted.
	if _, err := j.db.Exec(`DELETE FROM commands WHERE command_id=?`, cmdIDs[0]); err != nil {
		t.Fatal(err)
	}
	if err := j.pruneOrphanedCommandTombstones(); err != nil {
		t.Fatal(err)
	}
	if _, code := j.resultStatus(j.resultID("command", cmdIDs[0])); code != 404 {
		t.Fatalf("orphaned expired command tombstone was not pruned: status=%d", code)
	}
	for _, cmdID := range cmdIDs[1:] {
		if res, code := j.resultStatus(j.resultID("command", cmdID)); code != 410 || res["errorCode"] != "result_expired" {
			t.Fatalf("non-orphaned command tombstone %s was unexpectedly pruned: %d %+v", cmdID, code, res)
		}
	}
}

func TestBGStopReasonSurvivesResultFallbackAndGC(t *testing.T) {
	for _, tc := range []struct {
		name, status, journalStatus, stopReason string
		crowdedMetadata                         bool
	}{
		{name: "lease_expired", status: "canceled", journalStatus: "canceled", stopReason: "lease_expired"},
		{name: "lease_expired_crowded_metadata", status: "canceled", journalStatus: "canceled", stopReason: "lease_expired", crowdedMetadata: true},
		{name: "manual_cancel", status: "canceled", journalStatus: "canceled"},
		{name: "natural_exit", status: "done", journalStatus: "succeeded"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			j, err := openCommandJournal(t.TempDir())
			if err != nil {
				t.Fatal(err)
			}
			defer j.close()
			commandID, bgID := "stop-reason-"+tc.name, randHex(16)
			handle, err := j.begin(journalReq("node:stop-reason", commandID, 1), "bg-start")
			if err != nil {
				t.Fatal(err)
			}
			output := strings.Repeat("中文 log line\n", 2500)
			payload := map[string]any{"bgId": bgID, "status": tc.status, "stdout": output, "stderr": ""}
			if tc.stopReason != "" {
				payload["stopReason"] = tc.stopReason
			}
			if tc.crowdedMetadata {
				payload["path"] = "/" + strings.Repeat("directory/", 4000)
			}
			if err = j.finish(handle, tc.journalStatus, payload, nil, false, ""); err != nil {
				t.Fatal(err)
			}
			id := j.resultID("command", commandID)
			var full map[string]any
			if err = json.Unmarshal(readResultBytes(t, j, id, "payload"), &full); err != nil {
				t.Fatal(err)
			}
			if full["stdout"] != output || full["stopReason"] != payload["stopReason"] {
				t.Fatalf("full payload changed: %+v", full)
			}
			if tc.crowdedMetadata && full["path"] != payload["path"] {
				t.Fatal("full result lost metadata before summary trimming")
			}
			h := handler(&config{token: "results-test", journal: j}, time.Now())
			assertFallback := func(state string) {
				t.Helper()
				if getBg(bgID) != nil {
					t.Fatal("test must exercise the persistent fallback, not the live BG map")
				}
				result, code := resultRequest(t, h, "/bg/status", map[string]any{"bgId": bgID}, "")
				if code != 200 || result["status"] != tc.status || result["resultState"] != state || result["resultMode"] != "reference" {
					t.Fatalf("fallback status: %d %+v", code, result)
				}
				if result["stopReason"] != payload["stopReason"] {
					t.Fatalf("fallback changed stop cause: got %v, want %v", result["stopReason"], payload["stopReason"])
				}
				encoded, err := json.Marshal(result)
				if err != nil || len(encoded)+1 > modelResultBytes {
					t.Fatalf("fallback exceeds JSON budget: %d %v", len(encoded)+1, err)
				}
				if tc.crowdedMetadata && result["path"] != nil {
					t.Fatal("oversized routing metadata did not exercise the second trim")
				}
			}
			assertFallback("ready")
			j.resultBudget = 1
			if err = j.gcResults(); err != nil {
				t.Fatal(err)
			}
			assertFallback("expired")
			if expired, code := j.resultRead(id, "payload", 0, 1024); code != 410 || expired["errorCode"] != "result_expired" {
				t.Fatalf("GC must discard log content while keeping terminal cause: %d %+v", code, expired)
			}
		})
	}
}
