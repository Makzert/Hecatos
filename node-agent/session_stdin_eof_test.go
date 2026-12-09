package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestSidebandWrapperBuildersCrossOS(t *testing.T) {
	// 1. PowerShell sideband wrapper: apostrophe escaping, FileSystem provider, comment isolation.
	metaWithQuote := `C:\Users\O'Connor\AppData\Local\Temp\hecatos-smeta-123.txt`
	ps := buildPowerShellSidebandSessionScript("Write-Output 'ok' # trailing comment", metaWithQuote)
	if !strings.Contains(ps, `'C:\Users\O''Connor\AppData\Local\Temp\hecatos-smeta-123.txt'`) {
		t.Fatalf("PowerShell wrapper did not escape single quote in metaPath:\n%s", ps)
	}
	if !strings.Contains(ps, "(Get-Location -PSProvider FileSystem).ProviderPath") {
		t.Fatalf("PowerShell wrapper missing -PSProvider FileSystem:\n%s", ps)
	}
	if !strings.Contains(ps, "# trailing comment\r\n\r\n") {
		t.Fatalf("PowerShell wrapper missing \\r\\n\\r\\n comment/backtick guard:\n%s", ps)
	}

	// 2. Windows >28K PowerShell staging via prepareSessionCommand produces rawScriptFile with UTF-8 BOM and cleans up.
	tmp := t.TempDir()
	cfg := &config{stateDir: tmp}
	s := newSession("win-ps-large", tmp, []string{"SECRET_TOKEN=super-secret-value", "Foo=old"})
	largeCmd := "Write-Output '" + strings.Repeat("A", 16000) + "'"
	spec := commandSpec{
		mode:           "shell",
		program:        largeCmd,
		env:            map[string]string{"FOO": "new"},
		sourceEncoding: "auto",
	}
	if errmsg, code := prepareSessionCommand(cfg, s, reqBody{}, &spec, "windows"); code != 0 {
		t.Fatalf("prepareSessionCommand windows large PS failed: code=%d err=%s", code, errmsg)
	}
	if !spec.rawScriptFile {
		t.Fatalf("expected rawScriptFile=true for >28K PowerShell script")
	}
	if spec.visibleCommand() != largeCmd {
		t.Fatalf("visibleCommand leaked wrapper: got len=%d", len(spec.visibleCommand()))
	}
	if v, ok := spec.env["FOO"]; !ok || v != "new" {
		t.Fatalf("expected case-insensitive Windows env override FOO=new, got %#v", spec.env)
	}
	if _, dup := spec.env["Foo"]; dup {
		t.Fatalf("expected old case variant Foo to be removed on Windows: %#v", spec.env)
	}
	psBytes, err := os.ReadFile(spec.program)
	if err != nil {
		t.Fatalf("read staged .ps1: %v", err)
	}
	if !bytes.HasPrefix(psBytes, []byte{0xEF, 0xBB, 0xBF}) {
		t.Fatalf("staged .ps1 missing UTF-8 BOM")
	}
	stagedPS := spec.program
	stagedMeta := spec.metaPath
	spec.runCleanup()
	if _, err := os.Stat(stagedPS); !os.IsNotExist(err) {
		t.Fatalf("staged .ps1 not removed by cleanup: %v", err)
	}
	if _, err := os.Stat(stagedMeta); !os.IsNotExist(err) {
		t.Fatalf("staged meta not removed by cleanup: %v", err)
	}

	// 3. Windows cmd two-file call + built-in cd metadata writer.
	wrapContent, userContent := buildCmdSidebandSessionFiles(`C:\Program Files (x86)\App&Dir`, "cd sub & npm test\nrem trailing", `C:\tmp\user.cmd`, `C:\tmp\meta.txt`, `C:\Windows`)
	if !strings.Contains(wrapContent, `call "C:\tmp\user.cmd"`) || !strings.Contains(wrapContent, `>> "C:\tmp\meta.txt" cd`) {
		t.Fatalf("unexpected cmd wrapper content:\n%s", wrapContent)
	}
	if strings.Contains(wrapContent, "%CD%") {
		t.Fatalf("cmd wrapper must not use fragile %%CD%% expansion:\n%s", wrapContent)
	}
	if !strings.HasSuffix(userContent, "rem trailing\r\n") {
		t.Fatalf("unexpected user cmd content:\n%q", userContent)
	}

	// 4. parseSidebandMeta with and without rc=.
	cwd, rc, hasMeta, hasRC := parseSidebandMeta("cwd=C:\\Program Files (x86)\\App&Dir\r\nrc=42\r\n")
	if !hasMeta || !hasRC || cwd != `C:\Program Files (x86)\App&Dir` || rc != 42 {
		t.Fatalf("parseSidebandMeta mismatch: cwd=%q rc=%d hasMeta=%v hasRC=%v", cwd, rc, hasMeta, hasRC)
	}
	cwd2, _, hasMeta2, hasRC2 := parseSidebandMeta("cwd=/tmp/only-cwd\n")
	if !hasMeta2 || hasRC2 || cwd2 != "/tmp/only-cwd" {
		t.Fatalf("parseSidebandMeta optional rc mismatch: cwd=%q hasMeta=%v hasRC=%v", cwd2, hasMeta2, hasRC2)
	}
}

func TestBgStartSessionFirstClassAndLeaseAdmission(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell commands tested on unix")
	}
	baseDir := t.TempDir()
	subA := filepath.Join(baseDir, "subA")
	subB := filepath.Join(subA, "subB")
	if err := os.MkdirAll(subB, 0o755); err != nil {
		t.Fatal(err)
	}

	j, err := openCommandJournal(filepath.Join(t.TempDir(), "journal.sqlite3"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = j.close() })

	cfg := &config{
		token:         "secret-tok",
		journal:       j,
		stateDir:      t.TempDir(),
		mutationQueue: newMutationQueue(32),
		runtime:       newNodeRuntimeState(),
	}
	srv := httptest.NewServer(handler(cfg, time.Now()))
	t.Cleanup(func() {
		killAllBg()
		waitBgDrain(3 * time.Second)
		srv.Close()
	})

	post := func(path string, body map[string]any) (int, map[string]any) {
		t.Helper()
		raw, _ := json.Marshal(body)
		req, _ := http.NewRequest(http.MethodPost, srv.URL+path, bytes.NewReader(raw))
		req.Header.Set("Authorization", "Bearer secret-tok")
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("POST %s: %v", path, err)
		}
		defer resp.Body.Close()
		var out map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&out)
		return resp.StatusCode, out
	}

	waitBgTerminal := func(bgId string) map[string]any {
		t.Helper()
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			code, st := post("/bg/status", map[string]any{"bgId": bgId})
			if code != 200 {
				t.Fatalf("/bg/status code=%d body=%#v", code, st)
			}
			if st["status"] != "running" && st["finalizing"] != true {
				return st
			}
			time.Sleep(20 * time.Millisecond)
		}
		t.Fatalf("bgId %s did not finish in time", bgId)
		return nil
	}

	// Create session with secret env var.
	code, created := post("/session/create", map[string]any{
		"commandId":  "cmd-screate",
		"streamId":   "stream-s",
		"commandSeq": 1,
		"cwd":        baseDir,
		"env":        map[string]string{"API_SECRET": "top-secret-val", "BASE_VAR": "from-session"},
	})
	if code != 200 {
		t.Fatalf("session create code=%d body=%#v", code, created)
	}
	sid := created["sessionId"].(string)

	// 1. /bg/start with sessionId + early `exit 0` updates cwd, hides secret from command, zero stdout pollution.
	code, s1 := post("/bg/start", map[string]any{
		"commandId":  "cmd-s1",
		"streamId":   "stream-s",
		"commandSeq": 2,
		"sessionId":  sid,
		"command":    "cd subA && printf 'clean-out' && exit 0",
	})
	if code != 200 {
		t.Fatalf("/bg/start s1 code=%d body=%#v", code, s1)
	}
	if strings.Contains(s1["command"].(string), "top-secret-val") || s1["command"].(string) != "cd subA && printf 'clean-out' && exit 0" {
		t.Fatalf("/bg/start leaked wrapper in command field: %q", s1["command"])
	}
	st1 := waitBgTerminal(s1["bgId"].(string))
	if st1["stdout"] != "clean-out" {
		t.Fatalf("expected unpolluted stdout 'clean-out', got %q", st1["stdout"])
	}
	if int(st1["exitCode"].(float64)) != 0 {
		t.Fatalf("expected exitCode 0, got %#v", st1["exitCode"])
	}
	// Verify /bg/read cursor stays strictly exact with zero marker bytes.
	code, rd1 := post("/bg/read", map[string]any{"bgId": s1["bgId"]})
	if code != 200 || rd1["stdout"] != "clean-out" {
		t.Fatalf("/bg/read mismatch: code=%d body=%#v", code, rd1)
	}

	// 2. /bg/start with user EXIT trap + `exit 42` still captures subB and exitCode 42!
	code, s2 := post("/bg/start", map[string]any{
		"commandId":  "cmd-s2",
		"streamId":   "stream-s",
		"commandSeq": 3,
		"sessionId":  sid,
		"command":    "trap 'printf -- \"-trap\"' EXIT\ncd subB\nprintf 'body'\n(exit 42)",
	})
	if code != 200 {
		t.Fatalf("/bg/start s2 code=%d body=%#v", code, s2)
	}
	st2 := waitBgTerminal(s2["bgId"].(string))
	if st2["stdout"] != "body-trap" || int(st2["exitCode"].(float64)) != 42 {
		t.Fatalf("user EXIT trap + rc 42 mismatch: stdout=%q exitCode=%#v", st2["stdout"], st2["exitCode"])
	}

	// 3. /bg/start argv mode (`program + args`) + stdinData + per-call env overlay inherits subB!
	code, s3 := post("/bg/start", map[string]any{
		"commandId":  "cmd-s3",
		"streamId":   "stream-s",
		"commandSeq": 4,
		"sessionId":  sid,
		"program":    "/bin/sh",
		"args":       []string{"-c", `printf '%s|%s|%s|' "$PWD" "$BASE_VAR" "$EXTRA_VAR"; cat`},
		"env":        map[string]string{"EXTRA_VAR": "per-call"},
		"stdinData":  "from-stdin-eof",
	})
	if code != 200 {
		t.Fatalf("/bg/start argv+stdinData code=%d body=%#v", code, s3)
	}
	st3 := waitBgTerminal(s3["bgId"].(string))
	resolvedSubB, _ := filepath.EvalSymlinks(subB)
	gotOut3 := st3["stdout"].(string)
	if !strings.HasSuffix(gotOut3, "|from-session|per-call|from-stdin-eof") || (!strings.HasPrefix(gotOut3, subB+"|") && !strings.HasPrefix(gotOut3, resolvedSubB+"|")) {
		t.Fatalf("argv+session+stdinData output mismatch: %q (subB=%q)", gotOut3, subB)
	}

	// 4. Busy session lease rejects 409 session_busy BEFORE burning commandSeq or holding exclusive mq.active!
	code, sHold := post("/bg/start", map[string]any{
		"commandId":  "cmd-shold",
		"streamId":   "stream-s",
		"commandSeq": 5,
		"sessionId":  sid,
		"command":    "sleep 10",
	})
	if code != 200 {
		t.Fatalf("/bg/start hold code=%d body=%#v", code, sHold)
	}
	holdBgId := sHold["bgId"].(string)

	// Attempt second command on same session with exclusive lane and short queueWaitMs=40, commandSeq=6.
	code, busyRes := post("/bg/start", map[string]any{
		"commandId":    "cmd-sbusy",
		"streamId":     "stream-s",
		"commandSeq":   6,
		"sessionId":    sid,
		"mutationLane": "exclusive",
		"queueWaitMs":  40,
		"command":      "echo should-not-run",
	})
	if code != http.StatusConflict || busyRes["errorCode"] != "session_busy" || busyRes["holderBgId"] != holdBgId || busyRes["retryable"] != true {
		t.Fatalf("expected 409 session_busy with holderBgId=%s, got code=%d body=%#v", holdBgId, code, busyRes)
	}
	// Verify commandSeq 6 was NOT burned in SQLite journal!
	code, headRes := post("/command/head", map[string]any{"streamId": "stream-s"})
	if code != 200 || int64(headRes["headSeq"].(float64)) != 5 {
		t.Fatalf("expected headSeq to stay 5 after 409 session_busy, got code=%d head=%#v", code, headRes)
	}

	// CleanupIdle must NOT evict busy session even with 1ns maxIdle!
	if removed := cfg.runtimeState().sessions.CleanupIdle(time.Nanosecond); removed != 0 {
		t.Fatalf("CleanupIdle evicted busy session: removed=%d", removed)
	}

	// Closing the session kills holdBgId cleanly without deadlocking.
	code, closeRes := post("/session/close", map[string]any{
		"commandId":  "cmd-sclose",
		"streamId":   "stream-s",
		"commandSeq": 6,
		"sessionId":  sid,
	})
	if code != 200 || closeRes["closed"] != true {
		t.Fatalf("/session/close failed: code=%d body=%#v", code, closeRes)
	}
	stHold := waitBgTerminal(holdBgId)
	if stHold["status"] != "canceled" {
		t.Fatalf("expected holdBgId status=canceled after session close, got %#v", stHold)
	}
}

func TestBgSessionRootEscapePreservesDoneVocabularyAndJournalHealth(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX symlink/chdir escape test")
	}
	rootDir := t.TempDir()
	outsideDir := t.TempDir()

	j, err := openCommandJournal(filepath.Join(t.TempDir(), "journal.sqlite3"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = j.close() })

	canonicalRoot, err := filepath.EvalSymlinks(rootDir)
	if err != nil {
		canonicalRoot = rootDir
	}
	rootHandle, err := os.OpenRoot(canonicalRoot)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = rootHandle.Close() })

	cfg := &config{
		roots:        []string{canonicalRoot},
		rawRoots:     []string{rootDir},
		sandboxRoots: map[string]*os.Root{canonicalRoot: rootHandle},
		journal:      j,
		stateDir:     t.TempDir(),
		runtime:      newNodeRuntimeState(),
	}
	t.Cleanup(func() {
		killAllBg()
		waitBgDrain(3 * time.Second)
	})

	created, code := handleSessionCreateWithConfig(cfg, reqBody{})
	if code != 200 {
		t.Fatalf("session create under --root failed: %d %#v", code, created)
	}
	sid := created["sessionId"].(string)

	// Shell process cds outside --root and exits 0; waitBgJob must catch the escape,
	// keep status="done", force exitCode=1, write stderr diagnostic before closeText,
	// keep s.cwd at canonicalRoot, and keep journal healthy for subsequent /bg/start!
	cmdID1 := "escape-cmd-1"
	stream := "escape-stream"
	seq1 := int64(1)
	escapeCmd := "cd " + shQuote(outsideDir)
	b1 := reqBody{
		CommandId:  &cmdID1,
		StreamId:   &stream,
		CommandSeq: &seq1,
		SessionId:  &sid,
		Command:    &escapeCmd,
	}
	jh1, replay, stCode := commandJournalBegin(cfg, b1, "bg-start")
	if replay != nil || stCode != 200 {
		t.Fatalf("journal begin 1 failed: %d %#v", stCode, replay)
	}
	res1, code1 := handleBgStart(b1, cfg, jh1)
	if code1 != 200 {
		t.Fatalf("handleBgStart escape failed: %d %#v", code1, res1)
	}
	bgId1 := res1["bgId"].(string)

	deadline := time.Now().Add(5 * time.Second)
	var finalSt map[string]any
	for time.Now().Before(deadline) {
		st, sc := handleBgStatus(reqBody{BgId: &bgId1})
		if sc != 200 {
			t.Fatalf("handleBgStatus: %d %#v", sc, st)
		}
		if st["status"] != "running" && st["finalizing"] != true {
			finalSt = st
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if finalSt == nil {
		t.Fatalf("escape bg job did not finish")
	}
	if finalSt["status"] != "done" {
		t.Fatalf("expected bg status='done', got %#v", finalSt["status"])
	}
	if ec, ok := finalSt["exitCode"].(*int); !ok || ec == nil || *ec != 1 {
		t.Fatalf("expected exitCode=1 on root escape, got %#v", finalSt["exitCode"])
	}
	if finalSt["stopReason"] != "cwd_escaped_root" {
		t.Fatalf("expected stopReason=cwd_escaped_root, got %#v", finalSt["stopReason"])
	}
	if !strings.Contains(finalSt["stderr"].(string), "session cwd escaped allowed roots") {
		t.Fatalf("expected stderr diagnostic on root escape, got %q", finalSt["stderr"])
	}
	stateRes, _ := handleSessionStateWithConfig(cfg, reqBody{SessionId: &sid})
	if stateRes["cwd"] != canonicalRoot {
		t.Fatalf("s.cwd was mutated after escape: got %q, want %q", stateRes["cwd"], canonicalRoot)
	}

	// Subsequent /bg/start must succeed (NOT 503 bg_journal_unavailable)!
	cmdID2 := "escape-cmd-2"
	seq2 := int64(2)
	okCmd := "printf 'still-healthy'"
	b2 := reqBody{
		CommandId:  &cmdID2,
		StreamId:   &stream,
		CommandSeq: &seq2,
		SessionId:  &sid,
		Command:    &okCmd,
	}
	jh2, _, _ := commandJournalBegin(cfg, b2, "bg-start")
	res2, code2 := handleBgStart(b2, cfg, jh2)
	if code2 != 200 {
		t.Fatalf("subsequent /bg/start after root escape failed with %d: %#v", code2, res2)
	}
}

func TestOneShotStdinAndBgWriteEOF(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX cat/sleep commands")
	}
	cfg := &config{stateDir: t.TempDir(), runtime: newNodeRuntimeState()}
	t.Cleanup(func() {
		killAllBg()
		waitBgDrain(3 * time.Second)
	})

	// 1. Foreground /exec with one-shot stdinData sends EOF automatically.
	catProg := "/bin/cat"
	stdinPayload := "line1\nline2\n中文\n"
	fgRes, fgCode := handleExec(reqBody{
		Program:   &catProg,
		StdinData: &stdinPayload,
	}, cfg, context.Background())
	if fgCode != 200 || fgRes.Stdout != stdinPayload {
		t.Fatalf("foreground /exec stdinData mismatch: code=%d res=%+v", fgCode, fgRes)
	}

	// 2. >256 KiB stdinData rejected with 413 before spawning.
	tooBig := strings.Repeat("x", maxOneShotStdinBytes+1)
	_, bigCode := handleBgStart(reqBody{Program: &catProg, StdinData: &tooBig}, cfg, nil)
	if bigCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("expected 413 for >256 KiB stdinData, got %d", bigCode)
	}

	// 3. Blocked full-pipe one-shot stdinData unblocks cleanly on killBgTree under -race.
	sleepCmd := "sleep 30"
	fullPipeData := strings.Repeat("Z", 250*1024)
	sleepRes, sleepCode := handleBgStart(reqBody{Command: &sleepCmd, StdinData: &fullPipeData}, cfg, nil)
	if sleepCode != 200 {
		t.Fatalf("start sleep with 250 KiB stdinData failed: %d %#v", sleepCode, sleepRes)
	}
	sleepBgId := sleepRes["bgId"].(string)
	time.Sleep(30 * time.Millisecond)
	_, killCode := handleBgKill(reqBody{BgId: &sleepBgId})
	if killCode != 200 {
		t.Fatalf("kill blocked stdin job failed: %d", killCode)
	}

	// 4. Initial stdinData + keepStdin (stdin: true) + /bg/write + /bg/write eof:true (omitted input) + replay idempotency.
	keepOpen := true
	initChunk := "init\n"
	bgRes, bgCode := handleBgStart(reqBody{
		Program:   &catProg,
		Stdin:     &keepOpen,
		StdinData: &initChunk,
	}, cfg, nil)
	if bgCode != 200 {
		t.Fatalf("start interactive cat failed: %d %#v", bgCode, bgRes)
	}
	bgId := bgRes["bgId"].(string)

	seq1 := int64(1)
	midChunk := "middle\n"
	if w1, c1 := handleBgWrite(reqBody{BgId: &bgId, Input: &midChunk, InputSeq: &seq1}); c1 != http.StatusAccepted {
		t.Fatalf("seq1 write failed: %d %#v", c1, w1)
	}
	// Wait until seq1 is written before sending seq2 EOF.
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		st, _ := handleBgStatus(reqBody{BgId: &bgId})
		inSnap, _ := st["input"].(map[string]any)
		if inSnap["lastSeq"] == int64(1) && inSnap["pendingSeq"] == int64(0) {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}

	seq2 := int64(2)
	eofTrue := true
	if w2, c2 := handleBgWrite(reqBody{BgId: &bgId, Eof: &eofTrue, InputSeq: &seq2}); c2 != http.StatusAccepted {
		t.Fatalf("seq2 eof write (omitted input) failed: %d %#v", c2, w2)
	}

	// Wait for cat to see EOF and exit cleanly!
	var doneSt map[string]any
	for time.Now().Before(deadline) {
		st, _ := handleBgStatus(reqBody{BgId: &bgId})
		if st["status"] != "running" && st["finalizing"] != true {
			doneSt = st
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if doneSt == nil || doneSt["stdout"] != "init\nmiddle\n" {
		t.Fatalf("interactive cat with initial+write+eof mismatch: %#v", doneSt)
	}

	// Duplicate replay of seq2 with eof:true returns 200 duplicate:true even after stdin closed;
	// conflicting eof:false on seq2 returns 409 input_binding_conflict!
	rep, repCode := handleBgWrite(reqBody{BgId: &bgId, Eof: &eofTrue, InputSeq: &seq2})
	if repCode != 200 || rep["duplicate"] != true || rep["eof"] != true {
		t.Fatalf("expected 200 duplicate:true on eof replay, got %d %#v", repCode, rep)
	}
	eofFalse := false
	emptyStr := ""
	conf, confCode := handleBgWrite(reqBody{BgId: &bgId, Input: &emptyStr, Eof: &eofFalse, InputSeq: &seq2})
	if confCode != 409 || conf["errorCode"] != "input_binding_conflict" {
		t.Fatalf("expected 409 input_binding_conflict on eof mismatch, got %d %#v", confCode, conf)
	}
}

func TestSessionSidebandWrapperAndOverrideEdgeCases(t *testing.T) {
	// 1. parseSidebandMeta structural parsing: preserves embedded newlines (defeats newline injection in $PWD) and CRLF.
	cwd, rc, hasMeta, hasRC := parseSidebandMeta("cwd=/tmp/evil\ncwd=/sandbox\nrc=0\n")
	if !hasMeta || !hasRC || rc != 0 || cwd != "/tmp/evil\ncwd=/sandbox" {
		t.Fatalf("newline injection in cwd was NOT preserved verbatim: cwd=%q rc=%d hasMeta=%v hasRC=%v", cwd, rc, hasMeta, hasRC)
	}
	winCwd, winRC, winMeta, winHasRC := parseSidebandMeta("cwd=C:\\work\\foo%20bar\r\nrc=7\r\n")
	if !winMeta || !winHasRC || winRC != 7 || winCwd != "C:\\work\\foo%20bar" {
		t.Fatalf("CRLF Windows meta parse failed: cwd=%q rc=%d", winCwd, winRC)
	}
	noRCCwd, _, noRCMeta, noRCHasRC := parseSidebandMeta("cwd=C:\\work\n")
	if !noRCMeta || noRCHasRC || noRCCwd != "C:\\work" {
		t.Fatalf("no-rc meta parse failed: cwd=%q hasMeta=%v hasRC=%v", noRCCwd, noRCMeta, noRCHasRC)
	}

	// 2. buildCmdSidebandSessionFiles escapes % as %% and @-prefixes epilogue lines;
	//    buildPosixSidebandSessionScript omits cd -- '' when effectiveCwd is empty.
	wrapper, _ := buildCmdSidebandSessionFiles(
		`C:\cache\foo%20bar%1`,
		"echo on\r\necho hi",
		`C:\temp\user%20script.cmd`,
		`C:\temp\meta%20file.txt`,
		`C:\Windows`,
	)
	if !strings.Contains(wrapper, `cd /d "C:\cache\foo%%20bar%%1"`) {
		t.Fatalf("expected %%-escaped effectiveCwd in cmd wrapper, got:\n%s", wrapper)
	}
	if !strings.Contains(wrapper, `call "C:\temp\user%%20script.cmd"`) || !strings.Contains(wrapper, `@> "C:\temp\meta%%20file.txt"`) {
		t.Fatalf("expected %%-escaped paths and @-prefixed epilogue in cmd wrapper, got:\n%s", wrapper)
	}
	if !strings.Contains(wrapper, "@set \"__hecatos_rc=%ERRORLEVEL%\"") || !strings.Contains(wrapper, "@exit /b %__hecatos_rc%") {
		t.Fatalf("expected @-prefixed set/exit epilogue in cmd wrapper, got:\n%s", wrapper)
	}
	emptyCwdPosix := buildPosixSidebandSessionScript("", nil, "echo ok", "/tmp/meta.txt")
	if strings.Contains(emptyCwdPosix, "cd -- ''") {
		t.Fatalf("empty effectiveCwd must not emit cd -- '':\n%s", emptyCwdPosix)
	}

	// 3. resolveFallbackSessionWait clamps huge QueueWaitMs to maxMutationQueueWait.
	hugeMs := 1 << 30
	if got := resolveFallbackSessionWait(reqBody{QueueWaitMs: &hugeMs}); got != maxMutationQueueWait {
		t.Fatalf("expected resolveFallbackSessionWait clamp to %v, got %v", maxMutationQueueWait, got)
	}

	if runtime.GOOS == "windows" {
		return
	}

	// 4. Live POSIX execution: trailing backslash ("false \" and "echo hi \") must NEVER fuse into __hecatos_saved_rc=$?!
	baseDir := t.TempDir()
	subA := filepath.Join(baseDir, "subA")
	subB := filepath.Join(baseDir, "subB")
	if err := os.MkdirAll(subA, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(subB, 0o755); err != nil {
		t.Fatal(err)
	}
	cfg := &config{stateDir: t.TempDir(), runtime: newNodeRuntimeState()}
	t.Cleanup(func() {
		killAllBg()
		waitBgDrain(3 * time.Second)
	})
	created, code := handleSessionCreateWithConfig(cfg, reqBody{Cwd: &baseDir})
	if code != 200 {
		t.Fatalf("session create failed: %d %#v", code, created)
	}
	sid := created["sessionId"].(string)
	initialSessionCwd := created["cwd"].(string)

	trailingFalse := "false \\"
	resFalse, codeFalse := handleExec(reqBody{SessionId: &sid, Command: &trailingFalse}, cfg, context.Background())
	if codeFalse != 200 || resFalse.ExitCode == nil || *resFalse.ExitCode != 1 {
		t.Fatalf("trailing backslash 'false \\' spoofed exitCode: code=%d res=%+v", codeFalse, resFalse)
	}
	trailingEcho := "printf 'hi' \\"
	resEcho, codeEcho := handleExec(reqBody{SessionId: &sid, Command: &trailingEcho}, cfg, context.Background())
	if codeEcho != 200 || resEcho.Stdout != "hi" {
		t.Fatalf("trailing backslash leaked epilogue into stdout: code=%d stdout=%q", codeEcho, resEcho.Stdout)
	}

	// 5. Per-call cwd override ("subA", then "subB") executes in each subdir WITHOUT mutating persistent s.cwd!
	relA := "subA"
	relB := "subB"
	pwdCmd := "pwd"
	rA, cA := handleExec(reqBody{SessionId: &sid, Cwd: &relA, Command: &pwdCmd}, cfg, context.Background())
	if cA != 200 || !strings.HasSuffix(strings.TrimSpace(rA.Stdout), "/subA") {
		t.Fatalf("per-call relative cwd subA failed: code=%d stdout=%q err=%q", cA, rA.Stdout, rA.Error)
	}
	// Second relative call "subB" must resolve against baseDir (NOT baseDir/subA/subB)!
	bgResB, bgCodeB := handleBgStart(reqBody{SessionId: &sid, Cwd: &relB, Command: &pwdCmd}, cfg, nil)
	if bgCodeB != 200 {
		t.Fatalf("second per-call relative cwd subB on /bg/start failed: code=%d res=%#v", bgCodeB, bgResB)
	}
	bgIdB := bgResB["bgId"].(string)
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		st, _ := handleBgStatus(reqBody{BgId: &bgIdB})
		if st["status"] != "running" && st["finalizing"] != true {
			if !strings.HasSuffix(strings.TrimSpace(st["stdout"].(string)), "/subB") {
				t.Fatalf("expected /subB stdout, got %q", st["stdout"])
			}
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	stateAfterOverrides, _ := handleSessionStateWithConfig(cfg, reqBody{SessionId: &sid})
	if stateAfterOverrides["cwd"] != initialSessionCwd {
		t.Fatalf("per-call cwd override mutated persistent s.cwd: got %q, want %q", stateAfterOverrides["cwd"], initialSessionCwd)
	}
}

func TestBusySessionCommandIdReplayPrecheck(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX sleep command")
	}
	j, err := openCommandJournal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = j.close() })

	cfg := &config{
		token:         "test-tok",
		journal:       j,
		stateDir:      t.TempDir(),
		runtime:       newNodeRuntimeState(),
		mutationQueue: newMutationQueue(32),
	}
	t.Cleanup(func() {
		killAllBg()
		waitBgDrain(3 * time.Second)
	})

	srv := httptest.NewServer(handler(cfg, time.Now()))
	t.Cleanup(srv.Close)

	postJSON := func(path string, payload map[string]any) (int, map[string]any) {
		t.Helper()
		raw, _ := json.Marshal(payload)
		req, _ := http.NewRequest(http.MethodPost, srv.URL+path, bytes.NewReader(raw))
		req.Header.Set("Authorization", "Bearer test-tok")
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("POST %s failed: %v", path, err)
		}
		defer resp.Body.Close()
		var out map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&out)
		return resp.StatusCode, out
	}

	cStatus, created := postJSON("/session/create", map[string]any{
		"commandId":  "create-busy-1",
		"streamId":   "stream-busy",
		"commandSeq": 1,
	})
	if cStatus != 200 {
		t.Fatalf("create session failed: %d %#v", cStatus, created)
	}
	sid := created["sessionId"].(string)

	// Launch a long-running /bg/start holding sid's sessionLease.
	sStatus, started := postJSON("/bg/start", map[string]any{
		"sessionId":  sid,
		"command":    "sleep 10",
		"commandId":  "bg-busy-1",
		"streamId":   "stream-busy",
		"commandSeq": 2,
	})
	if sStatus != 200 {
		t.Fatalf("bg/start failed: %d %#v", sStatus, started)
	}

	// 1. Replaying the SAME commandId with identical body while sid is busy must return
	//    409 duplicate_command_id immediately (NOT wait 5s and fail with 409 session_busy)!
	t0 := time.Now()
	dupStatus, dupBody := postJSON("/bg/start", map[string]any{
		"sessionId":   sid,
		"command":     "sleep 10",
		"commandId":   "bg-busy-1",
		"streamId":    "stream-busy",
		"commandSeq":  2,
		"queueWaitMs": 5000,
	})
	if elapsed := time.Since(t0); elapsed > 800*time.Millisecond {
		t.Fatalf("duplicate commandId replay waited on busy session lease (%v): %#v", elapsed, dupBody)
	}
	if dupStatus != http.StatusConflict || dupBody["reason"] != "duplicate_command_id" {
		t.Fatalf("expected 409 duplicate_command_id, got %d %#v", dupStatus, dupBody)
	}

	// 2. Replaying the SAME commandId with tampered body while sid is busy must return
	//    409 request_hash_mismatch immediately (NOT 409 session_busy)!
	mismatchStatus, mismatchBody := postJSON("/bg/start", map[string]any{
		"sessionId":   sid,
		"command":     "echo different",
		"commandId":   "bg-busy-1",
		"streamId":    "stream-busy",
		"commandSeq":  2,
		"queueWaitMs": 5000,
	})
	if mismatchStatus != http.StatusConflict || mismatchBody["reason"] != "request_hash_mismatch" {
		t.Fatalf("expected 409 request_hash_mismatch, got %d %#v", mismatchStatus, mismatchBody)
	}

	// 3. A genuinely new commandId on the busy session still returns 409 session_busy!
	busyStatus, busyBody := postJSON("/bg/start", map[string]any{
		"sessionId":   sid,
		"command":     "echo next",
		"commandId":   "bg-busy-2",
		"streamId":    "stream-busy",
		"commandSeq":  3,
		"queueWaitMs": 40,
	})
	if busyStatus != http.StatusConflict || busyBody["errorCode"] != "session_busy" {
		t.Fatalf("expected 409 session_busy for fresh commandId, got %d %#v", busyStatus, busyBody)
	}
}
