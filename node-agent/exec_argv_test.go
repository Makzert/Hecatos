//go:build !windows

package main

import (
	"context"
	"net/http"
	"strings"
	"testing"
	"time"
)

// strSlicePtr returns a pointer to a copy of s, for building *[]string fields.
func strSlicePtr(s []string) *[]string {
	cp := append([]string(nil), s...)
	return &cp
}

// envMapPtr returns a pointer to a copy of m, for building *map[string]string.
func envMapPtr(m map[string]string) *map[string]string {
	cp := make(map[string]string, len(m))
	for k, v := range m {
		cp[k] = v
	}
	return &cp
}

// TestArgvDoesNotInterpretShellMetacharacters is the core Item 1 guarantee: in
// strict argv mode the program and its args are handed to exec.Command verbatim
// — no shell is ever invoked, so metacharacters (;, |, &&, $, *) are passed as
// literal argv elements, never interpreted. /bin/echo prints its argv joined by
// spaces; if a shell were in the path, ";", "&&", and "$X" would be acted on.
func TestArgvDoesNotInterpretShellMetacharacters(t *testing.T) {
	args := []string{"a;b", "c|d", "e&&f", "$X", "*"}
	res, status := handleExec(reqBody{
		Program: stringPtr("/bin/echo"),
		Args:    strSlicePtr(args),
	}, &config{}, context.Background())
	if status != http.StatusOK {
		t.Fatalf("status = %d, want 200: %+v", status, res)
	}
	want := strings.Join(args, " ")
	if got := strings.TrimSpace(res.Stdout); got != want {
		t.Fatalf("argv stdout = %q, want %q (metacharacters must be literal)", got, want)
	}
	if res.Reason != reasonCompleted {
		t.Fatalf("reason = %q, want %q", res.Reason, reasonCompleted)
	}
}

// TestLegacyShellStillInterpretsMetacharacters proves the shell compat path is
// still explicitly available and unchanged: `;` separates two commands. This
// guards against the shell mode being silently re-routed to argv.
func TestLegacyShellStillInterpretsMetacharacters(t *testing.T) {
	res, status := handleExec(reqBody{
		Command: stringPtr("echo a; echo b"),
	}, &config{}, context.Background())
	if status != http.StatusOK {
		t.Fatalf("status = %d, want 200: %+v", status, res)
	}
	if got := strings.TrimSpace(res.Stdout); got != "a\nb" {
		t.Fatalf("shell stdout = %q, want %q (shell must interpret `;`)", got, "a\\nb")
	}
}

// TestArgvAllowlistIsExactMatch: a program is a single binary, so the argv
// allowlist matches the program path EXACTLY — not by prefix (the prefix match
// the shell mode uses for command strings would let "/bin/ech" authorize
// "/bin/echo", which is wrong for a structured program field).
func TestArgvAllowlistIsExactMatch(t *testing.T) {
	cfg := &config{allowlist: []string{"/bin/echo"}}

	if res, status := handleExec(reqBody{
		Program: stringPtr("/bin/echo"),
		Args:    strSlicePtr([]string{"ok"}),
	}, cfg, context.Background()); status != http.StatusOK {
		t.Fatalf("exact match should be allowed: status=%d %+v", status, res)
	}

	// A different program is rejected even though it shares a prefix.
	if res, status := handleExec(reqBody{
		Program: stringPtr("/bin/ls"),
	}, cfg, context.Background()); status != http.StatusForbidden {
		t.Fatalf("non-allowlisted program should be 403: status=%d %+v", status, res)
	}

	// Prefix of an allowed program must NOT authorize it.
	prefixCfg := &config{allowlist: []string{"/bin/ech"}}
	if res, status := handleExec(reqBody{
		Program: stringPtr("/bin/echo"),
		Args:    strSlicePtr([]string{"no"}),
	}, prefixCfg, context.Background()); status != http.StatusForbidden {
		t.Fatalf("prefix match must not authorize a program: status=%d %+v", status, res)
	}
}

// TestArgvHonoursEnv: in argv mode the env map is applied on top of the agent's
// environment. The child shell expands $ARGENV from its environment — present
// only because argv mode forwarded it.
func TestArgvHonoursEnv(t *testing.T) {
	res, status := handleExec(reqBody{
		Program: stringPtr("/bin/sh"),
		Args:    strSlicePtr([]string{"-c", "printf %s \"$ARGENV\""}),
		Env:     envMapPtr(map[string]string{"ARGENV": "from-env"}),
	}, &config{}, context.Background())
	if status != http.StatusOK {
		t.Fatalf("status = %d, want 200: %+v", status, res)
	}
	if got := res.Stdout; got != "from-env" {
		t.Fatalf("env not honoured: stdout = %q, want %q", got, "from-env")
	}
}

// TestCommandAndProgramMutuallyExclusive: the shell compat path and the strict
// argv path must never be disguised as one another. Supplying both, or neither,
// is a clear 400.
func TestCommandAndProgramMutuallyExclusive(t *testing.T) {
	if res, status := handleExec(reqBody{
		Command: stringPtr("echo hi"),
		Program: stringPtr("/bin/echo"),
	}, &config{}, context.Background()); status != http.StatusBadRequest {
		t.Fatalf("both set should be 400: status=%d %+v", status, res)
	}
	if res, status := handleExec(reqBody{}, &config{}, context.Background()); status != http.StatusBadRequest {
		t.Fatalf("neither set should be 400: status=%d %+v", status, res)
	}
}

// TestArgvAdvertisedAsCapability: the gateway capability-negotiates argv before
// sending program/args, so exec-argv-v1 must appear in /health.
func TestArgvAdvertisedAsCapability(t *testing.T) {
	health := handleHealth(&config{}, testStartedTime())
	caps, ok := health["capabilities"].([]string)
	if !ok {
		t.Fatalf("capabilities = %#v", health["capabilities"])
	}
	for _, c := range caps {
		if c == "exec-argv-v1" {
			return
		}
	}
	t.Fatalf("exec-argv-v1 not advertised: %v", caps)
}

// TestJobCancelAdvertisedAsCapability: /job/cancel + /job/status are gated on
// job-cancel-v1.
func TestJobCancelAdvertisedAsCapability(t *testing.T) {
	health := handleHealth(&config{}, testStartedTime())
	caps, ok := health["capabilities"].([]string)
	if !ok {
		t.Fatalf("capabilities = %#v", health["capabilities"])
	}
	for _, c := range caps {
		if c == "job-cancel-v1" {
			return
		}
	}
	t.Fatalf("job-cancel-v1 not advertised: %v", caps)
}

func testStartedTime() time.Time { return time.Unix(0, 0) }
