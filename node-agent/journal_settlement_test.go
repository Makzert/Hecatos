package main

import (
	"errors"
	"net/http/httptest"
	"os"
	"path/filepath"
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
			code, res := postTestJSONURL(t, srv.URL, "t", endpoint, req)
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
			code, _ = postTestJSONURL(t, srv.URL, "t", endpoint, req)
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

func TestPublishedFileFailureRemainsUnknownInJournal(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "target")
	tmp, err := os.CreateTemp(dir, "temp-")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = tmp.WriteString("published"); err != nil {
		t.Fatal(err)
	}
	err = commitTempFileWithDirectorySync(tmp, tmp.Name(), target, func(string) error { return errors.New("injected directory sync failure") })
	if err == nil {
		t.Fatal("missing failure")
	}
	data, _ := os.ReadFile(target)
	if string(data) != "published" {
		t.Fatal("replacement did not publish")
	}
	res, code := writeError(err, target)
	if code != 500 || res["published"] != true {
		t.Fatal(code, res)
	}
	j, err := openCommandJournal(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()
	req := reqBody{CommandId: stringPtr("published"), StreamId: stringPtr("s"), CommandSeq: int64Ptr(1)}
	h, err := j.begin(req, "write")
	if err != nil {
		t.Fatal(err)
	}
	if err := finishHTTPCommand(&config{journal: j}, h, code, res); err != nil {
		t.Fatal(err)
	}
	row, err := j.commandStatus("published")
	if err != nil || row["status"] != "unknown" {
		t.Fatal(row, err)
	}
}

func TestGenericInflightMutationOnlyObserves(t *testing.T) {
	for _, kind := range []string{"write", "edit", "fs-cp"} {
		t.Run(kind, func(t *testing.T) {
			j, err := openCommandJournal(t.TempDir())
			if err != nil {
				t.Fatal(err)
			}
			defer j.close()
			cfg := &config{journal: j, token: "t"}
			req := reqBody{CommandId: stringPtr("observe"), StreamId: stringPtr("s"), CommandSeq: int64Ptr(1), Path: stringPtr(filepath.Join(t.TempDir(), "out")), Content: stringPtr("new")}
			if _, err := j.begin(req, kind); err != nil {
				t.Fatal(err)
			}
			h, res, code := commandJournalBegin(cfg, req, kind)
			if h != nil || code != 409 || res["resumed"] != false || res["errorCode"] != "command_observation_required" {
				t.Fatal(code, res)
			}
			if kind == "write" {
				srv := httptest.NewServer(handler(cfg, time.Now()))
				defer srv.Close()
				code, res = postTestJSONURL(t, srv.URL, "t", "/write", req)
				if code != 409 {
					t.Fatal(code, res)
				}
				if _, err := os.Stat(*req.Path); !os.IsNotExist(err) {
					t.Fatal("duplicate executed", err)
				}
			}
		})
	}
}

func TestHTTPWriteJournalFailureIsNotSuccessOrReexecuted(t *testing.T) {
	j, err := openCommandJournal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()
	defer stopBgJournalRetryLoop()
	if _, err = j.db.Exec(`CREATE TRIGGER fail_terminal BEFORE UPDATE ON commands WHEN NEW.status='succeeded' BEGIN SELECT RAISE(FAIL, 'injected journal write failure'); END`); err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(handler(&config{journal: j, token: "t"}, time.Now()))
	defer srv.Close()
	path := filepath.Join(t.TempDir(), "out")
	req := reqBody{CommandId: stringPtr("write-failure"), StreamId: stringPtr("s"), CommandSeq: int64Ptr(1), Path: &path, Content: stringPtr("first")}
	code, res := postTestJSONURL(t, srv.URL, "t", "/write", req)
	if code != 503 || res["errorCode"] != "command_journal_unavailable" {
		t.Fatal(code, res)
	}
	data, _ := os.ReadFile(path)
	if string(data) != "first" {
		t.Fatal("write did not execute")
	}
	if err := os.WriteFile(path, []byte("external-change"), 0600); err != nil {
		t.Fatal(err)
	}
	code, res = postTestJSONURL(t, srv.URL, "t", "/write", req)
	if code != 409 || res["errorCode"] != "command_observation_required" {
		t.Fatal(code, res)
	}
	data, _ = os.ReadFile(path)
	if string(data) != "external-change" {
		t.Fatal("duplicate reexecuted write")
	}
}
