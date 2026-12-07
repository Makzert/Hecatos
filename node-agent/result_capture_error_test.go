package main

import (
	"fmt"
	"testing"
	"time"
)

// Inject real, reversible SQLite errors. Renaming the table targets the two
// capture queries; query_only also prevents the best-effort failure UPDATE.
func injectCaptureStorageFault(t *testing.T, c *resultCapture, fault string) {
	t.Helper()
	j := c.j
	switch fault {
	case "state-query", "usage-query":
		table := "result_objects"
		if fault == "usage-query" {
			table = "journal_meta"
		}
		if _, err := j.db.Exec(`ALTER TABLE ` + table + ` RENAME TO capture_fault_unavailable`); err != nil {
			t.Fatal(err)
		}
		_, _ = c.writer("stdout").Write([]byte("lost during query failure\n"))
		if _, err := j.db.Exec(`ALTER TABLE capture_fault_unavailable RENAME TO ` + table); err != nil {
			t.Fatal(err)
		}
	case "chunk-write", "failure-update":
		if _, err := j.db.Exec(`PRAGMA query_only=ON`); err != nil {
			t.Fatal(err)
		}
		if fault == "chunk-write" {
			_, _ = c.writer("stdout").Write([]byte("lost during readonly storage\n"))
		} else {
			c.fail("output drain interrupted while SQLite was readonly")
		}
		if _, err := j.db.Exec(`PRAGMA query_only=OFF`); err != nil {
			t.Fatal(err)
		}
	default:
		t.Fatal("unknown fault", fault)
	}
	if c.err == nil {
		t.Fatal("fault did not reach collector")
	}
	// The dropped chunk cannot be reconstructed from its small process receipt.
	if got := string(readResultBytes(t, j, c.id, "stdout")); got != "saved before fault\n" {
		t.Fatal(got)
	}
}

func TestCaptureFailureSurvivesSQLiteRecoveryAndTerminalPublication(t *testing.T) {
	for _, fault := range []string{"state-query", "usage-query", "chunk-write", "failure-update"} {
		t.Run("command/"+fault, func(t *testing.T) {
			dir := t.TempDir()
			j, err := openCommandJournal(dir)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = j.close() }()
			source := "collector-fault"
			h, err := j.begin(journalReq("node:collector-fault", source, 1), "exec")
			if err != nil {
				t.Fatal(err)
			}
			c := j.capture("command", source, resultRetention("command"))
			_, _ = c.writer("stdout").Write([]byte("saved before fault\n"))
			injectCaptureStorageFault(t, c, fault)
			// A failed publication must retain the memory flag for the next attempt.
			if _, err = j.db.Exec(`PRAGMA query_only=ON`); err != nil {
				t.Fatal(err)
			}
			err = j.finish(h, "succeeded", map[string]any{"status": "done", "exitCode": 0}, nil, false, "")
			if _, resetErr := j.db.Exec(`PRAGMA query_only=OFF`); resetErr != nil {
				t.Fatal(resetErr)
			}
			if err == nil {
				t.Fatal("readonly terminal publication unexpectedly succeeded")
			}
			if err = j.finish(h, "succeeded", map[string]any{"status": "done", "exitCode": 0}, nil, false, ""); err != nil {
				t.Fatal(err)
			}
			command, err := j.commandStatus(source)
			if err != nil || command["status"] != "succeeded" {
				t.Fatal(command, err)
			}
			meta, code := j.resultStatus(c.id)
			if code != 200 || meta["state"] != "incomplete" || meta["captureComplete"] != false || meta["captureError"] == nil {
				t.Fatal(code, meta)
			}
			if _, ok := j.captureErrors.Load(c.id); ok {
				t.Fatal("committed failure was not released from memory")
			}
			if err = j.close(); err != nil {
				t.Fatal(err)
			}
			j, err = openCommandJournal(dir)
			if err != nil {
				t.Fatal(err)
			}
			if meta, code = j.resultStatus(c.id); code != 200 || meta["state"] != "incomplete" || meta["captureComplete"] != false {
				t.Fatal("failure flag did not survive restart", code, meta)
			}
		})
	}
}

func TestCaptureFailurePublicationDoesNotTakeCollectorMutex(t *testing.T) {
	j, err := openCommandJournal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()
	c := j.capture("command", "lock-order", "foreground")
	_, _ = c.writer("stdout").Write([]byte("saved before fault\n"))
	injectCaptureStorageFault(t, c, "state-query")
	tx, err := j.db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	// This is the inverse of a writer holding c.mu while waiting for the single
	// DB connection. Publication already owns the connection and must not wait
	// for c.mu to read the sticky failure.
	c.mu.Lock()
	done := make(chan error, 1)
	go func() {
		result, e := j.finalResult(tx, "command", "lock-order", "foreground", "succeeded", map[string]any{"status": "done"}, true)
		if e != nil {
			tx.Rollback()
			done <- e
			return
		}
		if result["captureComplete"] != false {
			tx.Rollback()
			done <- fmt.Errorf("lost capture failure: %v", result)
			return
		}
		done <- tx.Commit()
	}()
	select {
	case err = <-done:
		c.mu.Unlock()
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(time.Second):
		c.mu.Unlock()
		<-done
		t.Fatal("publication acquired capture.mu while owning the DB connection")
	}
}

func TestResultChunkBytesTriggersStayConsistent(t *testing.T) {
	dir := t.TempDir()
	j, err := openCommandJournal(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if j != nil {
			_ = j.close()
		}
	}()

	assertCounterMatchesSum := func(step string) {
		t.Helper()
		var metaBytes, sumBytes int64
		if err := j.db.QueryRow(`SELECT CAST(value AS INTEGER) FROM journal_meta WHERE key='result_chunk_bytes'`).Scan(&metaBytes); err != nil {
			t.Fatalf("%s: read journal_meta result_chunk_bytes: %v", step, err)
		}
		if err := j.db.QueryRow(`SELECT COALESCE(SUM(length(data)),0) FROM result_chunks`).Scan(&sumBytes); err != nil {
			t.Fatalf("%s: sum result_chunks: %v", step, err)
		}
		if metaBytes != sumBytes {
			t.Fatalf("%s: journal_meta result_chunk_bytes=%d != SUM(length(data))=%d", step, metaBytes, sumBytes)
		}
	}

	assertCounterMatchesSum("initial")

	// 1. INSERT via capture.writer (writeSynchronous)
	c := j.capture("command", "trigger-cmd-1", "foreground")
	if _, err := c.writer("stdout").Write([]byte("hello world\n%__NODE_AGENT_META_tok1__%\ncwd=/tmp\nrc=0\n")); err != nil {
		t.Fatal(err)
	}
	assertCounterMatchesSum("after writeSynchronous")

	// 2. UPDATE OF data + DELETE via trimSessionMeta
	if _, _, ok := c.trimSessionMeta("tok1"); !ok {
		t.Fatal("trimSessionMeta returned false")
	}
	assertCounterMatchesSum("after trimSessionMeta")

	// 3. DELETE + INSERT via putResultSection
	if err := putResultSection(j.db, c.id, "payload", []byte(`{"status":"done","extra":"1234567890"}`)); err != nil {
		t.Fatal(err)
	}
	assertCounterMatchesSum("after putResultSection first")
	if err := putResultSection(j.db, c.id, "payload", []byte(`{"status":"done"}`)); err != nil {
		t.Fatal(err)
	}
	assertCounterMatchesSum("after putResultSection overwrite")

	// 4. Rolled-back transaction must NOT drift counter
	tx, err := j.db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(`INSERT INTO result_chunks(result_id,section,byte_offset,data) VALUES(?,?,?,?)`, c.id, "stderr", 0, []byte("should rollback")); err != nil {
		t.Fatal(err)
	}
	if err := tx.Rollback(); err != nil {
		t.Fatal(err)
	}
	assertCounterMatchesSum("after rolled-back INSERT")

	// 5. Finalize and expire via gcResultsPending (DELETE trigger)
	tx2, err := j.db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := j.finalResult(tx2, "command", "trigger-cmd-1", "foreground", "succeeded", map[string]any{"status": "done"}, true); err != nil {
		_ = tx2.Rollback()
		t.Fatal(err)
	}
	if err := tx2.Commit(); err != nil {
		t.Fatal(err)
	}
	assertCounterMatchesSum("after finalResult")

	j.resultBudget = 1
	if err := j.gcResultsPending(10); err != nil {
		t.Fatal(err)
	}
	assertCounterMatchesSum("after gcResultsPending")

	// 6. Legacy DB upgrade: delete counter row and reopen to verify recalibration
	c2 := j.capture("command", "trigger-cmd-2", "foreground")
	if _, err := c2.writer("stdout").Write([]byte("legacy payload bytes")); err != nil {
		t.Fatal(err)
	}
	if _, err := j.db.Exec(`DELETE FROM journal_meta WHERE key='result_chunk_bytes'`); err != nil {
		t.Fatal(err)
	}
	if err := j.close(); err != nil {
		t.Fatal(err)
	}
	j, err = openCommandJournal(dir)
	if err != nil {
		t.Fatal(err)
	}
	assertCounterMatchesSum("after legacy reopen recalibration")
}
