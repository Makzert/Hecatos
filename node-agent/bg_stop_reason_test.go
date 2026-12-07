package main

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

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
