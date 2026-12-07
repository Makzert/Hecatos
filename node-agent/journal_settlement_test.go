package main

import (
	"errors"
	"net/http/httptest"
	"runtime"
	"testing"
	"time"
)

func TestJournalFinishReportsTerminalConflict(t *testing.T) {
	j, err := openCommandJournal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()
	h, err := j.begin(journalReq("s", "terminal", 1), "exec")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := j.reconcile("terminal", "canceled", "accepted", "operator"); err != nil {
		t.Fatal(err)
	}
	err = j.finish(h, "succeeded", map[string]any{"stdout": "done"}, intPtr(0), false, "")
	var conflict *journalTerminalConflict
	if !errors.As(err, &conflict) || conflict.DurableStatus != "canceled" {
		t.Fatal(err)
	}
	payload, code := journalFinishFailure(err, "done")
	if code != 409 || payload["status"] != "canceled" || payload["operationResult"] != "done" {
		t.Fatal(code, payload)
	}
	if err := j.finish(h, "canceled", nil, nil, false, ""); err != nil {
		t.Fatal(err)
	}
	if _, err := j.db.Exec("DELETE FROM commands"); err != nil {
		t.Fatal(err)
	}
	if err := j.finish(h, "succeeded", nil, nil, false, ""); err == nil {
		t.Fatal("missing row reported success")
	}
}

func TestExecEndpointsExposeSettlementFailure(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("session shell is Unix")
	}
	for _, endpoint := range []string{"/exec", "/session/exec"} {
		t.Run(endpoint, func(t *testing.T) {
			j, err := openCommandJournal(t.TempDir())
			if err != nil {
				t.Fatal(err)
			}
			defer j.close()
			_, err = j.db.Exec(`CREATE TRIGGER fail_terminal BEFORE UPDATE ON commands WHEN NEW.status='succeeded' BEGIN SELECT RAISE(FAIL, 'injected'); END`)
			if err != nil {
				t.Fatal(err)
			}
			srv := httptest.NewServer(handler(&config{journal: j, token: "t"}, time.Now()))
			defer srv.Close()
			req := journalReq("s", "exec-settlement", 1)
			req.Command = stringPtr("echo settled")
			if endpoint == "/session/exec" {
				r, c := handleSessionCreate(reqBody{})
				if c != 200 {
					t.Fatal(c, r)
				}
				req.SessionId = stringPtr(r["sessionId"].(string))
				defer handleSessionClose(reqBody{SessionId: req.SessionId})
			}
			code, res := postJSON(t, srv, "t", endpoint, req)
			if code != 503 || res["errorCode"] != "command_journal_unavailable" || res["operationResult"] == nil {
				t.Fatal(code, res)
			}
			row, err := j.commandStatus("exec-settlement")
			if err != nil {
				t.Fatal(err)
			}
			if row["status"] == "succeeded" {
				t.Fatal(row)
			}
			code, _ = postJSON(t, srv, "t", endpoint, req)
			if code != 409 {
				t.Fatal("duplicate exec", code)
			}
		})
	}
}

func TestRunningBinaryIdentityIsStable(t *testing.T) {
	first := handleHealth(&config{}, time.Now())
	second := handleHealth(&config{}, time.Now())
	if first["instanceId"] == "" || first["instanceId"] != second["instanceId"] {
		t.Fatal(first, second)
	}
	if len(first["binarySha256"].(string)) != 64 {
		t.Fatal(first)
	}
}
