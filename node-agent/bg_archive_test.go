package main

import (
	"bytes"
	"testing"
)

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
