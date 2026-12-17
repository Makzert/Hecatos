package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"runtime"
	"strings"
	"testing"
	"time"
)

func resultRequest(t *testing.T, h http.Handler, path string, body any, epoch string) (map[string]any, int) {
	t.Helper()
	raw, err := json.Marshal(body)
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPost, path, bytes.NewReader(raw))
	req.Header.Set("Authorization", "Bearer results-test")
	if epoch != "" {
		req.Header.Set("x-hecatos-journal-epoch", epoch)
	}
	res := httptest.NewRecorder()
	h.ServeHTTP(res, req)
	var out map[string]any
	if err = json.Unmarshal(res.Body.Bytes(), &out); err != nil {
		t.Fatal(err, res.Body.String())
	}
	return out, res.Code
}

func readResultBytes(t *testing.T, j *commandJournal, id, section string) []byte {
	t.Helper()
	var out []byte
	var offset int64
	for {
		page, status := j.resultRead(id, section, offset, 1024)
		if status != 200 {
			t.Fatal(status, page)
		}
		raw, _ := json.Marshal(page)
		if len(raw)+1 > modelResultBytes {
			t.Fatalf("oversized page: %d", len(raw))
		}
		data := []byte(page["data"].(string))
		if page["encoding"] == "base64" {
			var err error
			data, err = base64.StdEncoding.DecodeString(string(data))
			if err != nil {
				t.Fatal(err)
			}
		}
		out = append(out, data...)
		next := page["nextOffset"].(int64)
		if page["eof"] == true {
			return out
		}
		if next <= offset {
			t.Fatal("page made no progress", page)
		}
		offset = next
	}
}

func TestResultOutputChild(t *testing.T) {
	if os.Getenv("HECATOS_RESULT_CHILD") != "1" {
		return
	}
	count := 30000
	if os.Getenv("HECATOS_RESULT_LARGE") == "1" {
		count = 300000
	}
	_, _ = io.WriteString(os.Stdout, strings.Repeat("中\n", count))
	os.Exit(0)
}

func TestPersistentExecDetailsSurviveRestart(t *testing.T) {
	dir := t.TempDir()
	j, err := openCommandJournal(dir)
	if err != nil {
		t.Fatal(err)
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	h := handler(&config{journal: j, token: "results-test"}, time.Now())
	live, code := resultRequest(t, h, "/exec", map[string]any{"program": exe, "args": []string{"-test.run=^TestResultOutputChild$"}, "env": map[string]string{"HECATOS_RESULT_CHILD": "1"}, "commandId": "large-exec", "streamId": "node:results", "commandSeq": 1}, j.epoch)
	if code != 200 || live["resultMode"] != "reference" || live["captureComplete"] != true {
		t.Fatal(code, live)
	}
	raw, _ := json.Marshal(live)
	if len(raw) > modelResultBytes {
		t.Fatalf("response exceeds result budget: %d", len(raw))
	}
	id := live["resultRef"].(map[string]any)["id"].(string)
	epoch := j.epoch
	if err = j.close(); err != nil {
		t.Fatal(err)
	}
	j, err = openCommandJournal(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()
	if j.epoch != epoch {
		t.Fatal("restart changed journal epoch")
	}
	if got := string(readResultBytes(t, j, id, "stdout")); got != strings.Repeat("中\n", 30000) {
		t.Fatalf("lost durable output: %d bytes", len(got))
	}
	status, err := j.commandStatus("large-exec")
	if err != nil || status["status"] != "succeeded" {
		t.Fatal(status, err)
	}
	if !json.Valid([]byte(status["result"].(string))) {
		t.Fatal("journal stored invalid JSON")
	}
}

func TestPersistentResultGCPreservesHistoryAndIdentity(t *testing.T) {
	j, err := openCommandJournal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()
	b := journalReq("node:gc", "original", 1)
	handle, err := j.begin(b, "write")
	if err != nil {
		t.Fatal(err)
	}
	if err = j.finish(handle, "succeeded", map[string]any{"path": "a", "bytes": 1}, nil, false, ""); err != nil {
		t.Fatal(err)
	}
	id := j.resultID("command", "original")
	if _, err = j.db.Exec(`UPDATE result_objects SET finalized_at=1 WHERE result_id=?`, id); err != nil {
		t.Fatal(err)
	}
	tx, err := j.db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 512; i++ {
		if _, err = j.finalResult(tx, "command", fmt.Sprintf("new-%d", i), "foreground", "succeeded", map[string]any{"bytes": 1}, true); err != nil {
			tx.Rollback()
			t.Fatal(err)
		}
	}
	if err = tx.Commit(); err != nil {
		t.Fatal(err)
	}
	if err = j.gcResults(); err != nil {
		t.Fatal(err)
	}
	if result, status := j.resultRead(id, "payload", 0, 1024); status != 410 || result["errorCode"] != "result_expired" {
		t.Fatal(status, result)
	}
	row, err := j.commandStatus("original")
	if err != nil || row["status"] != "succeeded" || row["resultState"] != "expired" {
		t.Fatal(row, err)
	}
	if _, err = j.begin(b, "write"); err == nil {
		t.Fatal("GC discarded command deduplication")
	}
	if result, status := j.resultStatus("never-created"); status != 404 || result["errorCode"] != "result_not_found" {
		t.Fatal(status, result)
	}
}

func TestResultPagesAreLosslessForEscapesAndBinary(t *testing.T) {
	j, err := openCommandJournal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()
	c := j.capture("command", "pages", "foreground")
	data := append([]byte(strings.Repeat("\"\\\n中", 2000)), 0xff, 0x00, 0xfe)
	if _, err = c.writer("stdout").Write(data); err != nil {
		t.Fatal(err)
	}
	if got := readResultBytes(t, j, c.id, "stdout"); !bytes.Equal(got, data) {
		t.Fatalf("paging changed output: %d != %d", len(got), len(data))
	}
}

func TestPersistentResultGrepReportsCompleteAndCollectingSections(t *testing.T) {
	j, err := openCommandJournal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()

	capture := j.capture("command", "grep-ready", "foreground")
	if _, err := capture.writer("stdout").Write([]byte("first\nNEEDLE ready\nlast\n")); err != nil {
		t.Fatal(err)
	}
	tx, err := j.db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	if _, err = j.finalResult(tx, "command", "grep-ready", "foreground", "succeeded", map[string]any{"status": "done"}, true); err != nil {
		_ = tx.Rollback()
		t.Fatal(err)
	}
	if err = tx.Commit(); err != nil {
		t.Fatal(err)
	}
	pattern := "NEEDLE"
	request := reqBody{Grep: &pattern}
	result, status := j.resultSearch(context.Background(), &config{journal: j}, capture.id, "stdout", request)
	if status != http.StatusOK || result["complete"] != true || result["matches"] != 1 || !strings.Contains(result["content"].(string), "2: NEEDLE ready") {
		t.Fatalf("ready result search = %d %#v", status, result)
	}

	partial := j.capture("command", "grep-collecting", "foreground")
	if _, err := partial.writer("stdout").Write([]byte("NEEDLE unfinished")); err != nil {
		t.Fatal(err)
	}
	result, status = j.resultSearch(context.Background(), &config{journal: j}, partial.id, "stdout", request)
	if status != http.StatusOK || result["complete"] != false || result["matches"] != 0 || !result["truncated"].(bool) {
		t.Fatalf("collecting result must not flush an unfinished final line: %d %#v", status, result)
	}
}

func TestResultSectionSearchReaderClosesRowsAfterScanFailure(t *testing.T) {
	j, err := openCommandJournal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()
	capture := j.capture("command", "grep-bad-offset", "foreground")
	if _, err = j.db.Exec(`INSERT INTO result_chunks(result_id,section,byte_offset,data) VALUES(?,?,?,?)`, capture.id, "stdout", 0.5, []byte("payload")); err != nil {
		t.Fatal(err)
	}
	reader := &resultSectionSearchReader{ctx: context.Background(), db: j.db, id: capture.id, section: "stdout", end: 100}
	if _, err = reader.Read(make([]byte, 32)); err == nil {
		t.Fatal("fractional SQLite offset should fail scanning into int64")
	} else if errors.Is(err, io.EOF) {
		t.Fatal("fractional SQLite offset was filtered out before Rows.Scan")
	}
	var count int
	if err = j.db.QueryRow(`SELECT COUNT(*) FROM result_chunks WHERE result_id=?`, capture.id).Scan(&count); err != nil {
		t.Fatalf("scan failure retained a SQLite row or transaction: %v", err)
	}
}

func TestJournalEpochRejectsLateRequestAfterDatabaseReplacement(t *testing.T) {
	old, err := openCommandJournal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer old.close()
	j, err := openCommandJournal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()
	h := handler(&config{journal: j, token: "results-test"}, time.Now())
	result, status := resultRequest(t, h, "/write", map[string]any{"path": t.TempDir() + "/never-written", "content": "x", "commandId": "late", "streamId": "node:epoch", "commandSeq": 1}, old.epoch)
	if status != 409 || result["errorCode"] != "journal_epoch_mismatch" {
		t.Fatal(status, result)
	}
	if head, err := j.head("node:epoch"); err != nil || head["headSeq"] != int64(0) {
		t.Fatal("rejected request occupied a slot", head, err)
	}
}

func TestBGFullDetailsRemainAfterMemoryIndexLoss(t *testing.T) {
	j, err := openCommandJournal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cfg := &config{journal: j, token: "results-test"}
	h := handler(cfg, time.Now())
	start, status := resultRequest(t, h, "/bg/start", map[string]any{"program": exe, "args": []string{"-test.run=^TestResultOutputChild$"}, "env": map[string]string{"HECATOS_RESULT_CHILD": "1", "HECATOS_RESULT_LARGE": "1"}, "commandId": "persistent-bg", "streamId": "node:persistent-bg", "commandSeq": 1}, j.epoch)
	if status != 200 {
		t.Fatal(status, start)
	}
	bgID := start["bgId"].(string)
	deadline := time.Now().Add(10 * time.Second)
	for {
		jobMu.Lock()
		job := jobs[bgID]
		done := job != nil && job.bgDone
		jobMu.Unlock()
		if done {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("BG completion deadline")
		}
		time.Sleep(10 * time.Millisecond)
	}
	id := j.resultID("command", "persistent-bg")
	if len(readResultBytes(t, j, id, "stdout")) != 1200000 {
		t.Fatal("BG source was truncated to its ring buffer")
	}
	// This is the same externally visible registry state as a Node restart or
	// completed-job eviction. Durable details are not coupled to either map.
	jobMu.Lock()
	delete(jobs, bgID)
	delete(jobsCI, "persistent-bg")
	jobMu.Unlock()
	bgMu.Lock()
	delete(bgJobs, bgID)
	bgMu.Unlock()
	result, status := resultRequest(t, h, "/bg/status", map[string]any{"bgId": bgID}, "")
	if status != 200 || result["resultRef"] == nil || result["status"] != "done" {
		t.Fatal(status, result)
	}
}

func TestResultBudgetFailureIsExplicitAndUnpublishedBytesAreProtected(t *testing.T) {
	j, err := openCommandJournal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()
	j.resultBudget = 4
	c := j.capture("command", "budget", "foreground")
	_, _ = c.writer("stdout").Write([]byte("too much output"))
	var complete int
	var message string
	if err = j.db.QueryRow(`SELECT capture_complete,capture_error FROM result_objects WHERE result_id=?`, c.id).Scan(&complete, &message); err != nil {
		t.Fatal(err)
	}
	if complete != 0 || message != "result byte budget exhausted" {
		t.Fatal(complete, message)
	}
	if err = j.gcResults(); err != nil {
		t.Fatal(err)
	}
	if result, status := j.resultStatus(c.id); status != 200 || result["state"] == "expired" {
		t.Fatal("GC removed unpublished collector", status, result)
	}
}

func TestCommandStatusDistinguishesPrunedHistoryFromNotAccepted(t *testing.T) {
	j, err := openCommandJournal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()
	handle, err := j.begin(journalReq("node:history", "pruned", 1), "write")
	if err != nil {
		t.Fatal(err)
	}
	if err = j.finish(handle, "succeeded", map[string]any{"bytes": 1}, nil, false, ""); err != nil {
		t.Fatal(err)
	}
	if _, err = j.db.Exec(`DELETE FROM commands WHERE command_id='pruned'`); err != nil {
		t.Fatal(err)
	}
	h := handler(&config{journal: j, token: "results-test"}, time.Now())
	result, status := resultRequest(t, h, "/command/status", map[string]any{"commandId": "pruned", "streamId": "node:history", "commandSeq": 1}, "")
	if status != 410 || result["errorCode"] != "command_history_expired" {
		t.Fatal(status, result)
	}
	result, status = resultRequest(t, h, "/command/status", map[string]any{"commandId": "not-accepted", "streamId": "node:history", "commandSeq": 2}, "")
	if status != 404 || result["errorCode"] != "command_not_found" {
		t.Fatal(status, result)
	}
}

func TestSessionPersistentStdoutOmitsInternalMetadata(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("session wrapper uses the Unix shell protocol")
	}
	j, err := openCommandJournal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	h := handler(&config{journal: j, token: "results-test"}, time.Now())
	session, status := resultRequest(t, h, "/session/create", map[string]any{"cwd": t.TempDir(), "commandId": "session-start", "streamId": "node:session-detail", "commandSeq": 1}, j.epoch)
	if status != 200 {
		t.Fatal(status, session)
	}
	out, status := resultRequest(t, h, "/session/exec", map[string]any{"sessionId": session["sessionId"], "command": "HECATOS_RESULT_CHILD=1 " + shQuote(exe) + " -test.run=^TestResultOutputChild$", "commandId": "session-output", "streamId": "node:session-detail", "commandSeq": 2}, j.epoch)
	if status != 200 || out["captureComplete"] != true {
		t.Fatal(status, out)
	}
	id := j.resultID("command", "session-output")
	if got := string(readResultBytes(t, j, id, "stdout")); got != strings.Repeat("中\n", 30000) {
		t.Fatalf("session stdout retained runtime metadata or lost bytes: %d", len(got))
	}
}

func TestLargeReadAndCommandListExposeDurableSnapshotRefs(t *testing.T) {
	j, err := openCommandJournal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()
	h := handler(&config{journal: j, token: "results-test"}, time.Now())
	path := t.TempDir() + "/data.txt"
	content := strings.Repeat("read detail\n", 3000)
	if err = os.WriteFile(path, []byte(content), 0600); err != nil {
		t.Fatal(err)
	}
	result, status := resultRequest(t, h, "/read", map[string]any{"path": path}, "")
	if status != 200 || result["content"] != content || result["resultRef"] == nil {
		t.Fatal(status, result)
	}
	id := result["resultRef"].(map[string]any)["id"].(string)
	var payload map[string]any
	if json.Unmarshal(readResultBytes(t, j, id, "payload"), &payload) != nil || payload["content"] != content {
		t.Fatal("observation detail lost")
	}
	for i := int64(1); i <= 60; i++ {
		handle, e := j.begin(journalReq("node:list", fmt.Sprintf("list-%d", i), i), "write")
		if e != nil {
			t.Fatal(e)
		}
		if e = j.finish(handle, "succeeded", map[string]any{"bytes": 1}, nil, false, ""); e != nil {
			t.Fatal(e)
		}
	}
	result, status = resultRequest(t, h, "/command/list", map[string]any{"streamId": "node:list"}, "")
	if status != 200 || result["commands"] == nil || result["resultRef"] == nil {
		t.Fatal(status, result)
	}
}

func TestReconciledBGSealsLateDetailWithoutChangingDecision(t *testing.T) {
	j, err := openCommandJournal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()
	handle, err := j.begin(journalReq("node:late-detail", "late-detail", 1), "bg-start")
	if err != nil {
		t.Fatal(err)
	}
	if err = j.markRunning(handle, nil); err != nil {
		t.Fatal(err)
	}
	c := j.capture("command", "late-detail", "background")
	_, _ = c.writer("stdout").Write([]byte("actual process output"))
	if _, err = j.reconcile("late-detail", "canceled", "running", "operator resolved"); err != nil {
		t.Fatal(err)
	}
	err = j.finish(handle, "succeeded", map[string]any{"bgId": "late-bg", "status": "done", "exitCode": 0}, intPtr(0), false, "")
	var conflict *journalTerminalConflict
	if !errors.As(err, &conflict) {
		t.Fatal("lost terminal conflict diagnostic", err)
	}
	row, err := j.commandStatus("late-detail")
	if err != nil || row["status"] != "canceled" || row["resultState"] != "ready" {
		t.Fatal(row, err)
	}
	var published int
	if err = j.db.QueryRow(`SELECT publication_complete FROM result_objects WHERE result_id=?`, c.id).Scan(&published); err != nil || published != 1 {
		t.Fatal(published, err)
	}
	if got := string(readResultBytes(t, j, c.id, "stdout")); got != "actual process output" {
		t.Fatal(got)
	}
}

func TestResultRead32KiBBinaryAndEscapedUTF8BinarySearch(t *testing.T) {
	j, err := openCommandJournal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()

	cases := []struct {
		name     string
		payload  []byte
		encoding string
	}{
		{"ansi_escaped_utf8", []byte(strings.Repeat("\x1b[31m中😀\x00", 4000)), "utf8"},
		{"binary_base64", append([]byte{0xff, 0xfe, 0x00, 0x80}, []byte(strings.Repeat("\xff\x00\xab\xcd", 9000))...), "base64"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h, err := j.begin(journalReq("node:binsearch-"+tc.name, "cmd-"+tc.name, 1), "exec")
			if err != nil {
				t.Fatal(err)
			}
			c := j.capture("command", h.commandID, "foreground")
			if _, err := c.writer("stdout").Write(tc.payload); err != nil {
				t.Fatal(err)
			}
			if err := j.finish(h, "succeeded", map[string]any{"exitCode": 0}, intPtr(0), false, ""); err != nil {
				t.Fatal(err)
			}
			start := time.Now()
			var got []byte
			var offset int64
			pages := 0
			for {
				out, code := j.resultRead(c.id, "stdout", offset, modelResultBytes)
				if code != 200 || out["encoding"] != tc.encoding {
					t.Fatalf("page %d code=%d encoding=%v want %s", pages, code, out["encoding"], tc.encoding)
				}
				raw, _ := json.Marshal(out)
				if len(raw)+1 > modelResultBytes {
					t.Fatalf("page %d encoded %d exceeds modelResultBytes %d", pages, len(raw)+1, modelResultBytes)
				}
				next := out["nextOffset"].(int64)
				if next <= offset {
					t.Fatalf("page %d made no forward progress: offset=%d nextOffset=%d", pages, offset, next)
				}
				chunk := []byte(out["data"].(string))
				if tc.encoding == "base64" {
					chunk, err = base64.StdEncoding.DecodeString(string(chunk))
					if err != nil {
						t.Fatal(err)
					}
				}
				got = append(got, chunk...)
				pages++
				offset = next
				if out["eof"] == true {
					break
				}
			}
			elapsed := time.Since(start)
			if pages < 2 {
				t.Fatalf("expected multi-page binary-search pagination at 32 KiB limit, got %d pages", pages)
			}
			if elapsed > 500*time.Millisecond {
				t.Fatalf("multi-page resultRead took %v (binary search should be fast)", elapsed)
			}
			if !bytes.Equal(got, tc.payload) {
				t.Fatalf("round-trip mismatch: got %d bytes, want %d", len(got), len(tc.payload))
			}
		})
	}
}

func TestTrimSessionMetaHandlesSplitChunksBeyondTwoRows(t *testing.T) {
	j, err := openCommandJournal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()
	c := j.capture("command", "sess-split-meta", "session")
	w := c.writer("stdout")
	tok := "abc123tok"
	// Write user output + meta split across 5 tiny chunks (previously LIMIT 2 missed the marker!)
	chunks := []string{
		"hello user stdout\n",
		"\n%__NODE_AGENT_",
		"META_" + tok + "__%\n",
		"cwd=/srv/project\n",
		"rc=7\n",
	}
	for _, ch := range chunks {
		if _, err := w.Write([]byte(ch)); err != nil {
			t.Fatal(err)
		}
	}
	cwd, rc, ok := c.trimSessionMeta(tok)
	if !ok || cwd != "/srv/project" || rc != 7 {
		t.Fatalf("trimSessionMeta failed across 5 split chunks: ok=%v cwd=%q rc=%d", ok, cwd, rc)
	}
	remaining := string(readResultBytes(t, j, c.id, "stdout"))
	if strings.Contains(remaining, "__NODE_AGENT_META_") {
		t.Fatalf("meta marker leaked into persisted result_chunks: %q", remaining)
	}
	if remaining != "hello user stdout\n" {
		t.Fatalf("unexpected cleaned stdout: %q", remaining)
	}

	// P2-1 regression: pipe split right between synthetic leading '\n' and '%__NODE_AGENT_META_...'
	c2 := j.capture("command", "sess-split-leading-nl", "session")
	w2 := c2.writer("stdout")
	for _, ch := range []string{"exact-output", "\n", "%__NODE_AGENT_META_" + tok + "__%\ncwd=/tmp\nrc=0\n"} {
		if _, err := w2.Write([]byte(ch)); err != nil {
			t.Fatal(err)
		}
	}
	cwd2, rc2, ok2 := c2.trimSessionMeta(tok)
	if !ok2 || cwd2 != "/tmp" || rc2 != 0 {
		t.Fatalf("trimSessionMeta failed on leading-newline boundary split: ok=%v cwd=%q rc=%d", ok2, cwd2, rc2)
	}
	if rem2 := string(readResultBytes(t, j, c2.id, "stdout")); rem2 != "exact-output" {
		t.Fatalf("synthetic leading newline leaked across chunk boundary: got %q, want %q", rem2, "exact-output")
	}
}

func TestResultGCRemovesInlineBodyCopies(t *testing.T) {
	j, err := openCommandJournal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()
	body := strings.Repeat("inline-body", 130)
	for i := 0; i < 260; i++ {
		j.publishObservation("/read", map[string]any{"content": body})
	}
	var expired, retained int
	if err = j.db.QueryRow(`SELECT COUNT(*) FROM result_objects WHERE state='expired'`).Scan(&expired); err != nil {
		t.Fatal(err)
	}
	if err = j.db.QueryRow(`SELECT COUNT(*) FROM result_objects WHERE state='expired' AND json_extract(summary_json,'$.content') IS NOT NULL`).Scan(&retained); err != nil {
		t.Fatal(err)
	}
	if expired != 4 || retained != 0 {
		t.Fatalf("expired=%d, full expired bodies=%d", expired, retained)
	}
}

func TestLargeSessionResultPreservesNativeIdentity(t *testing.T) {
	j, err := openCommandJournal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()
	out, code := resultRequest(t, handler(&config{journal: j, token: "results-test"}, time.Now()), "/session/create", map[string]any{
		"commandId": "large-session", "streamId": "node:session-result", "commandSeq": 1,
		"env": map[string]string{"CONFIG": strings.Repeat("x", modelResultBytes+1024)},
	}, j.epoch)
	if code != 200 || out["resultMode"] != "reference" {
		t.Fatal(code, out)
	}
	var payload map[string]any
	id := out["resultRef"].(map[string]any)["id"].(string)
	if err = json.Unmarshal(readResultBytes(t, j, id, "payload"), &payload); err != nil {
		t.Fatal(err)
	}
	if out["sessionId"] == nil || out["sessionId"] != payload["sessionId"] {
		t.Fatalf("lost native session identity: %v", out)
	}
}

func TestResultGCCountsInlineSummaryBytesAndMigratesOldExpiredBodies(t *testing.T) {
	dir := t.TempDir()
	j, err := openCommandJournal(dir)
	if err != nil {
		t.Fatal(err)
	}
	value := j.publishObservation("/read", map[string]any{"content": strings.Repeat("正文", 100)})
	id := value["resultRef"].(map[string]any)["id"].(string)
	var chunks int64
	if err = j.db.QueryRow(`SELECT total_bytes FROM result_objects WHERE result_id=?`, id).Scan(&chunks); err != nil {
		t.Fatal(err)
	}
	j.resultBudget = chunks + 1
	if err = j.gcResults(); err != nil {
		t.Fatal(err)
	}
	if _, code := j.resultStatus(id); code != 410 {
		t.Fatal("summary body was omitted from the budget")
	}
	if _, err = j.db.Exec(`UPDATE result_objects SET summary_json='{"status":"succeeded","content":"old body","env":{"key":"old"}}' WHERE result_id=?`, id); err != nil {
		t.Fatal(err)
	}
	if _, err = j.db.Exec(`DELETE FROM journal_meta WHERE key='expired_summary_v1'`); err != nil {
		t.Fatal(err)
	}
	if err = j.close(); err != nil {
		t.Fatal(err)
	}
	j, err = openCommandJournal(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()
	var raw string
	if err = j.db.QueryRow(`SELECT summary_json FROM result_objects WHERE result_id=?`, id).Scan(&raw); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(raw, "old body") || strings.Contains(raw, "env") {
		t.Fatal("legacy expired body retained", raw)
	}
	if !strings.Contains(raw, "succeeded") {
		t.Fatal("migration lost terminal evidence", raw)
	}
}

func TestBGUTF8PreviewNeverReplacesMissingRawArchive(t *testing.T) {
	for _, separate := range []bool{false, true} {
		t.Run(map[bool]string{false: "legacy_fallback", true: "separate_raw_collector"}[separate], func(t *testing.T) {
			j, err := openCommandJournal(t.TempDir())
			if err != nil {
				t.Fatal(err)
			}
			defer j.close()
			tx, err := j.db.Begin()
			if err != nil {
				t.Fatal(err)
			}
			defer tx.Rollback()
			payload := map[string]any{"stdout": "中文预览", "rawOutputCaptured": separate, "outputEncoding": "utf8"}
			summary, err := j.finalResult(tx, "command", "preview", "background", "succeeded", payload, true)
			if err != nil {
				t.Fatal(err)
			}
			var count int
			if err = tx.QueryRow(`SELECT COUNT(*) FROM result_chunks WHERE result_id=? AND section='stdout'`, j.resultID("command", "preview")).Scan(&count); err != nil {
				t.Fatal(err)
			}
			if separate && (count != 0 || summary["captureComplete"] != false || summary["resultState"] != "incomplete") {
				t.Fatal(count, summary)
			}
			if !separate && (count == 0 || summary["captureComplete"] != true) {
				t.Fatal(count, summary)
			}
		})
	}
}

func TestBGTranscodedPreviewKeepsExistingGBKRawBytes(t *testing.T) {
	j, err := openCommandJournal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()
	tx, err := j.db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	id, err := j.ensureResult(tx, "command", "gbk", "background")
	if err != nil {
		t.Fatal(err)
	}
	raw := []byte{0xd6, 0xd0, 0xce, 0xc4}
	if err = putResultSection(tx, id, "stdout", raw); err != nil {
		t.Fatal(err)
	}
	if _, err = j.finalResult(tx, "command", "gbk", "background", "succeeded", map[string]any{"stdout": "中文", "rawOutputCaptured": true, "outputEncoding": "utf8"}, true); err != nil {
		t.Fatal(err)
	}
	var actual []byte
	if err = tx.QueryRow(`SELECT data FROM result_chunks WHERE result_id=? AND section='stdout'`, id).Scan(&actual); err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(actual, raw) {
		t.Fatal("raw archive was transcoded", actual)
	}
}

func TestResultGrepPaginationAndMatchOffsetValidation(t *testing.T) {
	j, err := openCommandJournal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()

	var buf bytes.Buffer
	for i := 1; i <= 250; i++ {
		fmt.Fprintf(&buf, "res-needle-%03d\n", i)
	}
	tx, err := j.db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	id, err := j.ensureResult(tx, "command", "grep-pages", "background")
	if err != nil {
		tx.Rollback()
		t.Fatal(err)
	}
	if err = putResultSection(tx, id, "stdout", buf.Bytes()); err != nil {
		tx.Rollback()
		t.Fatal(err)
	}
	if _, err = j.finalResult(tx, "command", "grep-pages", "background", "succeeded", map[string]any{"stdout": "preview", "rawOutputCaptured": true, "outputEncoding": "utf8"}, true); err != nil {
		tx.Rollback()
		t.Fatal(err)
	}
	if err = tx.Commit(); err != nil {
		t.Fatal(err)
	}

	srv := handler(&config{token: "tok", journal: j}, time.Now())
	code, p1 := postTestJSONHandler(t, srv, "tok", "/result/read", map[string]any{
		"resultId": id, "section": "stdout", "grep": "res-needle-",
	})
	if code != http.StatusOK || p1["matches"] != float64(200) || p1["hasMore"] != true || p1["nextMatchOffset"] != float64(200) {
		t.Fatalf("result grep page 1 mismatch: %d %+v", code, p1)
	}

	code, p2 := postTestJSONHandler(t, srv, "tok", "/result/read", map[string]any{
		"resultId": id, "section": "stdout", "grep": "res-needle-", "matchOffset": 200,
	})
	if code != http.StatusOK || p2["matches"] != float64(50) || p2["matchOffset"] != float64(200) || p2["hasMore"] != false || p2["complete"] != true || p2["truncated"] != false {
		t.Fatalf("result grep page 2 mismatch: %d %+v", code, p2)
	}
	if _, hasNext := p2["nextMatchOffset"]; hasNext {
		t.Fatalf("final result grep page must omit nextMatchOffset: %+v", p2)
	}

	code, bad := postTestJSONHandler(t, srv, "tok", "/result/read", map[string]any{
		"resultId": id, "section": "stdout", "matchOffset": 10,
	})
	if code != http.StatusBadRequest || bad["errorCode"] != "invalid_read_params" {
		t.Fatalf("matchOffset without grep on /result/read must fail 400: %d %+v", code, bad)
	}
}
