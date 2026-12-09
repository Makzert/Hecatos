package main

import (
	"bytes"
	"io"
	"net/http"
	"os/exec"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
)

type bgTestBuffer struct {
	sync.Mutex
	bytes.Buffer
}

func (b *bgTestBuffer) Write(p []byte) (int, error) {
	b.Lock()
	defer b.Unlock()
	return b.Buffer.Write(p)
}
func (b *bgTestBuffer) Close() error { return nil }
func (b *bgTestBuffer) text() string { b.Lock(); defer b.Unlock(); return b.Buffer.String() }

func waitBgInput(t *testing.T, in *bgInput, seq int64) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		s := in.snapshot()
		if s["lastSeq"] == seq && s["pendingSeq"] == int64(0) {
			return
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatal("stdin receipt did not settle", in.snapshot())
}
func TestBgInputSingleSlotAndBoundedReplay(t *testing.T) {
	writer := &bgTestBuffer{}
	in := newBgInput(writer, "utf8")
	go in.run()
	defer in.close()
	if _, code := in.admit(1, "一次\n"); code != 202 {
		t.Fatal(code)
	}
	waitBgInput(t, in, 1)
	if r, code := in.admit(1, "一次\n"); code != 200 || r["duplicate"] != true {
		t.Fatal(code, r)
	}
	if _, code := in.admit(1, "不同\n"); code != 409 {
		t.Fatal("different input reused seq", code)
	}
	if _, code := in.admit(3, "gap"); code != 409 {
		t.Fatal("sequence gap accepted", code)
	}
	if _, code := in.admit(2, "第二次\n"); code != 202 {
		t.Fatal(code)
	}
	waitBgInput(t, in, 2)
	if r, code := in.admit(1, "一次\n"); code != 409 || r["admissionClosed"] != true {
		t.Fatal(code, r)
	}
	if writer.text() != "一次\n第二次\n" {
		t.Fatal("input was replayed", writer.text())
	}
	if _, code := in.admit(3, string(make([]byte, maxBgInputBytes+1))); code != 413 {
		t.Fatal(code)
	}
}

type blockedBgWriter struct {
	entered chan struct{}
	release chan struct{}
	once    sync.Once
}

func (w *blockedBgWriter) Write([]byte) (int, error) {
	select {
	case w.entered <- struct{}{}:
	default:
	}
	<-w.release
	return 0, io.ErrClosedPipe
}
func (w *blockedBgWriter) Close() error { w.once.Do(func() { close(w.release) }); return nil }
func TestBgInputBlockedWriterKeepsStateAndCloseAvailable(t *testing.T) {
	writer := &blockedBgWriter{entered: make(chan struct{}, 1), release: make(chan struct{})}
	in := newBgInput(writer, "utf8")
	go in.run()
	if _, code := in.admit(1, "blocked"); code != 202 {
		t.Fatal(code)
	}
	select {
	case <-writer.entered:
	case <-time.After(time.Second):
		t.Fatal("writer not entered")
	}
	finished := make(chan struct{})
	go func() {
		defer close(finished)
		if r, code := in.admit(2, "extra"); code != 429 || r["thisAttemptAccepted"] != false {
			t.Errorf("pending slot escaped: %d %v", code, r)
		}
		_ = in.snapshot()
		in.close()
	}()
	select {
	case <-finished:
	case <-time.After(time.Second):
		t.Fatal("state/close waited for writer")
	}
	waitBgInput(t, in, 1)
	if s := in.snapshot(); s["status"] != "failed" || s["closed"] != true {
		t.Fatal(s)
	}
}

type shortBgWriter struct{ bgTestBuffer }

func (w *shortBgWriter) Write(p []byte) (int, error) {
	if len(p) > 1 {
		p = p[:1]
	}
	return w.bgTestBuffer.Write(p)
}
func TestBgInputShortWritesContinueWithinOneInput(t *testing.T) {
	w := &shortBgWriter{}
	in := newBgInput(w, "utf8")
	go in.run()
	defer in.close()
	_, _ = in.admit(1, "中文😀")
	waitBgInput(t, in, 1)
	if w.text() != "中文😀" {
		t.Fatal(w.text())
	}
	if s := in.snapshot(); s["writtenBytes"] != len("中文😀") {
		t.Fatal(s)
	}
}

type gatedCloseBgWriter struct {
	closeEntered chan struct{}
	closeRelease chan struct{}
}

func (w *gatedCloseBgWriter) Write(p []byte) (int, error) {
	return len(p), nil
}

func (w *gatedCloseBgWriter) Close() error {
	select {
	case w.closeEntered <- struct{}{}:
	default:
	}
	<-w.closeRelease
	return nil
}

type gatedWriteBgWriter struct {
	writeEntered chan struct{}
	writeRelease chan struct{}
}

func (w *gatedWriteBgWriter) Write([]byte) (int, error) {
	select {
	case w.writeEntered <- struct{}{}:
	default:
	}
	<-w.writeRelease
	return 0, io.ErrClosedPipe
}

func (w *gatedWriteBgWriter) Close() error {
	// Return immediately so waitBgDrain can only remain blocked if
	// handleBgStartWithLease itself tracked job.input.run() on bgWaitGroup.
	return nil
}

func TestBgWaitDrainWaitsForStdinGoroutines(t *testing.T) {
	t.Run("killBgTreeLocked_tracks_input_close", func(t *testing.T) {
		w := &gatedCloseBgWriter{
			closeEntered: make(chan struct{}, 1),
			closeRelease: make(chan struct{}),
		}
		in := newBgInput(w, "utf8")
		waitRelease := make(chan struct{})
		waitExited := make(chan struct{})
		id := "drain-close-test-" + randHex(8)
		job := &bgJob{
			id:     id,
			status: "running",
			input:  in,
		}

		bgMu.Lock()
		bgJobs[id] = job
		bgMu.Unlock()
		defer func() {
			bgMu.Lock()
			delete(bgJobs, id)
			bgMu.Unlock()
		}()

		// Only track the simulated process wait goroutine (NOT in.run());
		// once waitExited fires, bgWaitGroup can only remain >0 if killBgTreeLocked
		// itself tracked job.input.close().
		bgWaitGroup.Add(1)
		go func() {
			defer close(waitExited)
			defer bgWaitGroup.Done()
			<-waitRelease
		}()

		killBgTree(id, "canceled")
		select {
		case <-w.closeEntered:
		case <-time.After(time.Second):
			t.Fatal("killBgTree did not invoke input.close()")
		}

		close(waitRelease)
		select {
		case <-waitExited:
		case <-time.After(time.Second):
			t.Fatal("simulated wait goroutine did not exit")
		}

		drained := make(chan struct{})
		go func() {
			waitBgDrain(5 * time.Second)
			close(drained)
		}()

		select {
		case <-drained:
			t.Fatal("waitBgDrain returned before killBgTreeLocked's input.close() finished")
		case <-time.After(80 * time.Millisecond):
		}

		close(w.closeRelease)
		select {
		case <-drained:
		case <-time.After(2 * time.Second):
			t.Fatal("waitBgDrain did not finish after input.close() unblocked")
		}
	})

	t.Run("handleBgStartWithLease_tracks_input_run", func(t *testing.T) {
		w := &gatedWriteBgWriter{
			writeEntered: make(chan struct{}, 1),
			writeRelease: make(chan struct{}),
		}
		origPipe := bgStdinPipe
		bgStdinPipe = func(*exec.Cmd) (io.WriteCloser, error) {
			return w, nil
		}
		defer func() {
			bgStdinPipe = origPipe
		}()

		stdinTrue := true
		cmdText := "sleep 30"
		if runtime.GOOS == "windows" {
			cmdText = "ping -n 30 127.0.0.1 >nul"
		}
		res, status, _ := handleBgStartWithLease(reqBody{Command: &cmdText, Stdin: &stdinTrue}, &config{}, nil, nil)
		if status != http.StatusOK {
			t.Fatalf("handleBgStartWithLease status=%d res=%+v", status, res)
		}
		bgID, _ := res["bgId"].(string)
		job := getBg(bgID)
		if job == nil || job.input == nil {
			t.Fatalf("expected running bgJob with stdin for %q", bgID)
		}
		defer func() {
			killBgTree(bgID, "canceled")
			jobMu.Lock()
			delete(jobs, bgID)
			jobMu.Unlock()
			bgMu.Lock()
			delete(bgJobs, bgID)
			bgMu.Unlock()
		}()

		// Admit one stdin write while the long-lived child is still running so
		// job.input.run() deterministically blocks in w.Write() without racing child exit.
		if _, code := job.input.admit(1, "blocked"); code != 202 {
			t.Fatalf("admit = %d, want 202", code)
		}
		select {
		case <-w.writeEntered:
		case <-time.After(2 * time.Second):
			t.Fatal("job.input.run() did not enter Write()")
		}

		// Now terminate the child and wait until its wait goroutine finishes
		// (w.Close() returns nil immediately, so only job.input.run() remains active).
		killBgTree(bgID, "canceled")
		deadline := time.Now().Add(5 * time.Second)
		for {
			bgMu.Lock()
			done := job.done
			bgMu.Unlock()
			if done {
				break
			}
			if time.Now().After(deadline) {
				t.Fatal("background child did not finish in time")
			}
			time.Sleep(10 * time.Millisecond)
		}
		// Give the wait goroutine's defer bgWaitGroup.Done() a brief moment to run.
		time.Sleep(30 * time.Millisecond)

		drained := make(chan struct{})
		go func() {
			waitBgDrain(5 * time.Second)
			close(drained)
		}()

		select {
		case <-drained:
			t.Fatal("waitBgDrain returned before handleBgStartWithLease's job.input.run() finished")
		case <-time.After(80 * time.Millisecond):
		}

		close(w.writeRelease)
		select {
		case <-drained:
		case <-time.After(2 * time.Second):
			t.Fatal("waitBgDrain did not finish after job.input.run() unblocked")
		}
	})
}

func waitBgReadText(t *testing.T, job *bgJob, cursor *map[string]int64, want string) string {
	t.Helper()
	deadline := time.Now().Add(4 * time.Second)
	var out strings.Builder
	for time.Now().Before(deadline) {
		r, code := handleBgRead(reqBody{BgId: &job.id, Cursor: cursor})
		if code != 200 {
			t.Fatal(code, r)
		}
		out.WriteString(r["stdout"].(string))
		*cursor = r["cursor"].(map[string]int64)
		if strings.Contains(out.String(), want) {
			return out.String()
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("missing output %q in %q", want, out.String())
	return ""
}

func startBgProcessTest(t *testing.T, program string, args []string) *bgJob {
	t.Helper()
	enabled := true
	r, code := handleBgStart(reqBody{Program: &program, Args: &args, Stdin: &enabled}, &config{}, nil)
	if code != 200 {
		t.Fatal(code, r)
	}
	job := getBg(r["bgId"].(string))
	if job == nil {
		t.Fatal("job missing")
	}
	t.Cleanup(func() {
		killBgTree(job.id, "canceled")
		deadline := time.Now().Add(4 * time.Second)
		for time.Now().Before(deadline) {
			bgMu.Lock()
			done := job.done
			bgMu.Unlock()
			if done {
				return
			}
			time.Sleep(time.Millisecond)
		}
		t.Error("test BG did not stop")
	})
	return job
}

func TestBgPersistentShellAcceptsRepeatedInput(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Unix shell test")
	}
	job := startBgProcessTest(t, "/bin/sh", nil)
	cursor := map[string]int64{}
	first := "export HECATOS_BG_TEST='跨输入'; cd /tmp; printf '%s\\n' \"$HECATOS_BG_TEST\"\n"
	seq := int64(1)
	if _, code := handleBgWrite(reqBody{BgId: &job.id, Input: &first, InputSeq: &seq}); code != 202 {
		t.Fatal(code)
	}
	if out := waitBgReadText(t, job, &cursor, "跨输入"); !strings.Contains(out, "跨输入") {
		t.Fatal(out)
	}
	waitBgInput(t, job.input, 1)
	if r, code := handleBgWrite(reqBody{BgId: &job.id, Input: &first, InputSeq: &seq}); code != 200 || r["duplicate"] != true {
		t.Fatal(code, r)
	}
	second := "printf '%s:%s\\n' \"$HECATOS_BG_TEST\" \"$PWD\"\n"
	seq = 2
	if _, code := handleBgWrite(reqBody{BgId: &job.id, Input: &second, InputSeq: &seq}); code != 202 {
		t.Fatal(code)
	}
	out := waitBgReadText(t, job, &cursor, "跨输入:/tmp")
	if strings.Count(out, "跨输入") != 1 {
		t.Fatal("duplicate input executed", out)
	}
	exit := "exit\n"
	seq = 3
	waitBgInput(t, job.input, 2)
	if _, code := handleBgWrite(reqBody{BgId: &job.id, Input: &exit, InputSeq: &seq}); code != 202 {
		t.Fatal(code)
	}
}

func TestBgBlockedProcessStdinCanBeCanceled(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Unix process test")
	}
	job := startBgProcessTest(t, "/bin/sleep", []string{"60"})
	data := strings.Repeat("x", maxBgInputBytes)
	blocked := false
	for seq := int64(1); seq <= 16; seq++ {
		if _, code := handleBgWrite(reqBody{BgId: &job.id, Input: &data, InputSeq: &seq}); code != 202 {
			t.Fatal(code)
		}
		deadline := time.Now().Add(80 * time.Millisecond)
		for time.Now().Before(deadline) {
			s := job.input.snapshot()
			if s["pendingSeq"] == int64(0) {
				break
			}
			time.Sleep(time.Millisecond)
		}
		if job.input.snapshot()["pendingSeq"] != int64(0) {
			blocked = true
			break
		}
	}
	if !blocked {
		t.Fatal("pipe did not fill within bounded input attempts")
	}
	readDone := make(chan struct{})
	go func() {
		defer close(readDone)
		_, _ = handleBgRead(reqBody{BgId: &job.id})
		_, _ = handleBgKill(reqBody{BgId: &job.id})
	}()
	select {
	case <-readDone:
	case <-time.After(time.Second):
		t.Fatal("read/cancel waited behind stdin Write")
	}
	deadline := time.Now().Add(4 * time.Second)
	for time.Now().Before(deadline) {
		bgMu.Lock()
		done := job.done
		bgMu.Unlock()
		if done {
			return
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatal("blocked BG survived cancellation")
}
