package main

import (
	"runtime"
	"strings"
	"testing"
	"time"
)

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
