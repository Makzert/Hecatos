//go:build !windows

package main

import (
	"context"
	"net/http"
	"strings"
	"testing"
)

func TestUnixSessionLargeOutputPreservesExitCodeWithoutJournal(t *testing.T) {
	cfg := &config{} // explicitly journal == nil
	created, status := handleSessionCreateWithConfig(cfg, reqBody{})
	if status != http.StatusOK {
		t.Fatalf("session create failed: status=%d res=%#v", status, created)
	}
	sessionID, _ := created["sessionId"].(string)
	if sessionID == "" {
		t.Fatalf("empty sessionId: %#v", created)
	}
	t.Cleanup(func() {
		_, _ = handleSessionClose(reqBody{SessionId: stringPtr(sessionID)})
	})

	sess := getSession(sessionID)
	if sess == nil {
		t.Fatalf("session %q missing after create", sessionID)
	}
	script := buildSessionScript(sess, "false", "tok123")
	if !strings.HasSuffix(script, "exit \"$rc\"\n") {
		t.Fatalf("buildSessionScript did not end with exit \"$rc\": %q", script)
	}

	// Print >120 KiB so stdout exceeds maxOutput (100 KiB) and truncates the
	// trailing metadata marker, while awk exits 7 (not top-level shell exit).
	cmd := `awk 'BEGIN { line = sprintf("%099d", 0); for (i = 0; i < 1300; i++) print line; exit 7 }'`
	res, status := handleSessionExec(reqBody{
		SessionId: stringPtr(sessionID),
		Command:   stringPtr(cmd),
	}, cfg, context.Background())
	if status != http.StatusOK {
		t.Fatalf("session exec status = %d, want 200; res=%+v", status, res)
	}
	if res.Error != "" {
		t.Fatalf("session exec error = %q, want empty", res.Error)
	}
	if !res.Truncated {
		t.Fatalf("expected truncated=true for >120 KiB stdout")
	}
	if res.ExitCode == nil || *res.ExitCode != 7 {
		t.Fatalf("session exitCode = %v, want 7", res.ExitCode)
	}
}
