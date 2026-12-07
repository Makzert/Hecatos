package main

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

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
