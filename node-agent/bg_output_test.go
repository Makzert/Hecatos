package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math/rand"
	"net/http"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"
)

func TestBgReadCannotPairOldOutputWithNewTerminalCompletion(t *testing.T) {
	out, _ := newBgTextRing(128, "utf8")
	errRing, _ := newBgTextRing(128, "utf8")
	_, _ = out.Write([]byte("before\n"))
	// stderr may close before the last stdout bytes arrive. Hold its read
	// lock to pause a real handler after its stdout page has been copied.
	errRing.closeText()
	errRing.mu.Lock()
	stderrLocked := true
	defer func() {
		if stderrLocked {
			errRing.mu.Unlock()
		}
	}()
	job := &bgJob{id: randHex(16), stdout: out, stderr: errRing, status: "running", started: time.Now(), retention: "manual"}
	bgMu.Lock()
	bgJobs[job.id] = job
	bgMu.Unlock()
	defer func() { bgMu.Lock(); delete(bgJobs, job.id); bgMu.Unlock() }()
	type response struct {
		body map[string]any
		code int
	}
	read := make(chan response, 1)
	go func() {
		body, code := handleBgRead(reqBody{BgId: &job.id})
		read <- response{body, code}
	}()
	// Observe the handler actually waiting in textPage's mutex, instead of
	// relying on a sleep to guess whether it has already copied stdout. The
	// only held ring lock is stderr's; no production test hook is necessary.
	blocked := false
	deadline := time.Now().Add(2 * time.Second)
	stack := make([]byte, 256<<10)
	for !blocked && time.Now().Before(deadline) {
		n := runtime.Stack(stack, true)
		for _, goroutine := range strings.Split(string(stack[:n]), "\n\n") {
			if strings.Contains(goroutine, ".handleBgRead(") && strings.Contains(goroutine, "(*ringBuf).textPage(") && strings.Contains(goroutine, "runtime_SemacquireMutex(") {
				blocked = true
				break
			}
		}
		runtime.Gosched()
	}
	if !blocked {
		t.Fatal("read handler did not pause between its output pages")
	}
	// Complete the actual producer while the handler is holding an older
	// stdout page. Completion must never retroactively apply to that page.
	_, _ = out.Write([]byte("最后输出\n"))
	out.closeText()
	bgMu.Lock()
	job.status, job.ended, job.done = "done", time.Now(), true
	bgMu.Unlock()
	errRing.mu.Unlock()
	stderrLocked = false
	var first response
	select {
	case first = <-read:
	case <-time.After(time.Second):
		t.Fatal("read remained blocked after stderr unlock")
	}
	if first.code != 200 || first.body["stdout"] != "before\n" || first.body["status"] != "running" {
		t.Fatalf("old output was paired with a new terminal state: %d %+v", first.code, first.body)
	}
	cursor := first.body["cursor"].(map[string]int64)
	last, code := handleBgRead(reqBody{BgId: &job.id, Cursor: &cursor})
	if code != 200 || last["status"] != "done" || last["finalizing"] != false || last["stdout"] != "最后输出\n" {
		t.Fatalf("terminal read lost the sealed final output: %d %+v", code, last)
	}
}

func TestBgTextRingIncrementalUTF8CursorsAndOverwrite(t *testing.T) {
	r, err := newBgTextRing(10, "utf8")
	if err != nil {
		t.Fatal(err)
	}
	for _, b := range []byte("甲乙😀") {
		_, _ = r.Write([]byte{b})
	}
	a, err := r.textPage(0)
	if err != nil {
		t.Fatal(err)
	}
	b, _ := r.textPage(0)
	if a.data != "甲乙😀" || b.data != a.data || a.rawBytes != 10 || a.warning {
		t.Fatal(a, b)
	}
	_, _ = r.Write([]byte("丙"))
	a, err = r.textPage(0)
	if err != nil {
		t.Fatal(err)
	}
	if !a.gap || a.start != 3 || a.end != 13 || a.rawBytes != 13 || a.data != "乙😀丙" || !utf8.ValidString(r.Tail(4)) {
		t.Fatal(a, r.Tail(4))
	}
	if _, err = r.textPage(4); err == nil {
		t.Fatal("accepted middle-of-character cursor")
	}
	if r.Len() != 13 {
		t.Fatal("raw count stopped at buffer limit", r.Len())
	}
}

func TestBgTextRingBudgetAndEOF(t *testing.T) {
	var budget atomic.Int64
	r, _ := newBgTextRing(20, "utf8")
	r.budget = &budget
	r.budgetMax = 5
	_, _ = r.Write([]byte("中"))
	_, _ = r.Write([]byte("文"))
	if budget.Load() != int64(cap(r.buf)) || budget.Load() > 5 || !utf8.ValidString(r.Tail(20)) {
		t.Fatal("budget corrupt", budget.Load(), r.Tail(20))
	}
	_, _ = r.Write([]byte{0xf0, 0x9f})
	r.closeText()
	p, err := r.textPage(0)
	if err != nil || !p.warning || !utf8.ValidString(p.data) {
		t.Fatal(p, err)
	}
	r.Reset()
	r.Reset()
	if budget.Load() != 0 {
		t.Fatal("reset released twice", budget.Load())
	}
}

func TestBgTextRingNeverBridgesOverDiscardedCharacters(t *testing.T) {
	for capacity := 0; capacity <= 12; capacity++ {
		r, _ := newBgTextRing(capacity, "utf8")
		full := ""
		for _, piece := range []string{"x", "中", "ab😀", "末尾", "z"} {
			full += piece
			_, _ = r.Write([]byte(piece))
			page, err := r.textPage(0)
			if err != nil {
				t.Fatal(err)
			}
			base, end, retained := page.start, page.end, page.data
			if end != int64(len(full)) || base < 0 || retained != full[base:end] || !utf8.ValidString(retained) {
				t.Fatalf("capacity=%d full=%q base=%d retained=%q", capacity, full, base, retained)
			}
		}
	}
}

func TestBgTextRingEvictionKeepsOldReaderCursorSafe(t *testing.T) {
	r, _ := newBgTextRing(64, "utf8")
	_, _ = r.Write([]byte("原始输出😀"))
	before, err := r.textPage(0)
	if err != nil {
		t.Fatal(err)
	}
	r.closeText()
	r.Reset()
	for _, cursor := range []int64{0, 3, before.end} {
		p, err := r.textPage(cursor)
		if err != nil || p.start != before.end || p.end != before.end || p.data != "" || p.gap != (cursor < before.end) {
			t.Fatal(cursor, p, err)
		}
	}
}

func TestBgTextRingZeroAndSharedBudgetDuringExpansion(t *testing.T) {
	for _, budgetLimit := range []int64{0, 1, 2, 3, 5, 8} {
		var budget atomic.Int64
		a, _ := newBgTextRing(32, "utf16le")
		b, _ := newBgTextRing(32, "utf16le")
		for _, r := range []*ringBuf{a, b} {
			r.budget = &budget
			r.budgetMax = budgetLimit
		}
		full := [2]string{}
		for i := 0; i < 100; i++ {
			idx := i % 2
			r := []*ringBuf{a, b}[idx]
			piece := []string{"X", "中文", "😀", "y"}[i%4]
			full[idx] += piece
			encoded, err := encodeTextInput(piece, "utf16le")
			if err != nil {
				t.Fatal(err)
			}
			_, _ = r.Write(encoded)
			retained := int64(cap(a.buf) + cap(b.buf))
			if budget.Load() != retained || retained > budgetLimit {
				t.Fatalf("budget=%d retained=%d charged=%d", budgetLimit, retained, budget.Load())
			}
			for j, s := range []*ringBuf{a, b} {
				page, err := s.textPage(0)
				if err != nil || !utf8.ValidString(page.data) || page.data != full[j][page.start:page.end] {
					t.Fatalf("budget=%d noncontiguous expansion %+v (%v)", budgetLimit, page, err)
				}
			}
		}
		a.Reset()
		b.Reset()
		if budget.Load() != 0 {
			t.Fatal("retained budget leaked", budget.Load())
		}
	}
}

func TestBgReadJSONBudgetAndIndependentReaders(t *testing.T) {
	out, _ := newBgTextRing(64<<10, "utf8")
	errRing, _ := newBgTextRing(32<<10, "utf8")
	text := strings.Repeat("中文😀\n\"\\\t", 3000)
	_, _ = out.Write([]byte(text))
	_, _ = errRing.Write([]byte("stderr\n"))
	job := &bgJob{id: randHex(16), stdout: out, stderr: errRing, status: "running", started: time.Now(), retention: "manual"}
	bgMu.Lock()
	bgJobs[job.id] = job
	bgMu.Unlock()
	defer func() { bgMu.Lock(); delete(bgJobs, job.id); bgMu.Unlock() }()
	cursor := map[string]int64{}
	got := ""
	for i := 0; i < 100; i++ {
		result, code := handleBgRead(reqBody{BgId: &job.id, Cursor: &cursor})
		if code != 200 {
			t.Fatal(code, result)
		}
		data, _ := json.Marshal(result)
		if len(data)+1 > modelResultBytes || !utf8.Valid(data) {
			t.Fatal("invalid page", len(data))
		}
		got += result["stdout"].(string)
		next := result["cursor"].(map[string]int64)
		if next["stdout"] == cursor["stdout"] && next["stderr"] == cursor["stderr"] {
			break
		}
		cursor = next
	}
	if got != text {
		t.Fatalf("stream mismatch: got %d wanted %d", len(got), len(text))
	}
	first, code := handleBgRead(reqBody{BgId: &job.id})
	if code != 200 || first["stdout"] == "" {
		t.Fatal("another reader consumed output", first)
	}
	if first["stdoutBytes"] != int64(len(text)) {
		t.Fatal(first)
	}
}

func TestBgTextRingUTF16RawCountAndTextCursorRemainDistinct(t *testing.T) {
	r, err := newBgTextRing(64, "auto")
	if err != nil {
		t.Fatal(err)
	}
	encoded, err := encodeTextInput("中文😀", "utf16le")
	if err != nil {
		t.Fatal(err)
	}
	raw := append([]byte{0xff, 0xfe}, encoded...)
	for _, b := range raw {
		_, _ = r.Write([]byte{b})
	}
	r.closeText()
	p, err := r.textPage(0)
	if err != nil || p.data != "中文😀" || p.rawBytes != int64(len(raw)) || p.end != int64(len("中文😀")) || p.warning {
		t.Fatal(p, err)
	}
}

func TestBgReadDoesNotQueryClosedResultDatabase(t *testing.T) {
	j, err := openCommandJournal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	_ = j.db.Close()
	out, _ := newBgTextRing(64, "utf8")
	stderr, _ := newBgTextRing(64, "utf8")
	_, _ = out.Write([]byte("live"))
	job := &bgJob{id: randHex(16), commandId: "closed-store", stdout: out, stderr: stderr, status: "running", started: time.Now(), retention: "manual", cj: j}
	bgMu.Lock()
	bgJobs[job.id] = job
	bgMu.Unlock()
	defer func() { bgMu.Lock(); delete(bgJobs, job.id); bgMu.Unlock() }()
	result, code := handleBgRead(reqBody{BgId: &job.id})
	if code != 200 || result["stdout"] != "live" || result["resultRef"] == nil {
		t.Fatal(code, result)
	}
}

func TestBgReadLongRuntimeIdentityDoesNotDisplaceOutput(t *testing.T) {
	out, _ := newBgTextRing(64, "utf8")
	stderr, _ := newBgTextRing(64, "utf8")
	_, _ = out.Write([]byte("可读"))
	job := &bgJob{id: randHex(16), runtimeTaskID: strings.Repeat("&", 6000), ownerId: strings.Repeat("&", 128), stdout: out, stderr: stderr, status: "running", started: time.Now(), retention: "auto"}
	bgMu.Lock()
	bgJobs[job.id] = job
	bgMu.Unlock()
	defer func() { bgMu.Lock(); delete(bgJobs, job.id); bgMu.Unlock() }()
	r, code := handleBgRead(reqBody{BgId: &job.id})
	raw, _ := json.Marshal(r)
	if code != 200 || r["stdout"] != "可读" || r["cursor"] == nil || len(raw)+1 > modelResultBytes {
		t.Fatal(code, len(raw), r)
	}
}

func TestHandleBgStatusTerminalInlineAndDisjointHeadTail(t *testing.T) {
	registerJob := func(outBytes, errBytes string, ringMax int) (map[string]any, int) {
		t.Helper()
		out, err := newBgTextRing(ringMax, "utf8")
		if err != nil {
			t.Fatal(err)
		}
		errRing, err := newBgTextRing(ringMax, "utf8")
		if err != nil {
			t.Fatal(err)
		}
		if outBytes != "" {
			_, _ = out.Write([]byte(outBytes))
		}
		if errBytes != "" {
			_, _ = errRing.Write([]byte(errBytes))
		}
		out.closeText()
		errRing.closeText()
		job := &bgJob{
			id:        randHex(16),
			commandId: "cmd-" + randHex(4),
			status:    "done",
			exitCode:  intPtr(0),
			done:      true,
			stdout:    out,
			stderr:    errRing,
			started:   time.Now().Add(-time.Second),
			ended:     time.Now(),
			retention: "manual",
		}
		bgMu.Lock()
		bgJobs[job.id] = job
		bgMu.Unlock()
		t.Cleanup(func() {
			bgMu.Lock()
			delete(bgJobs, job.id)
			bgMu.Unlock()
		})
		return handleBgStatus(reqBody{BgId: &job.id})
	}

	// 1. 10 KiB terminal output (> 4 KiB, <= 24 KiB) returns FULL output with tailTruncated=false and no stdoutHead.
	tenKB := "HEADER-START\n" + strings.Repeat("a", 10*1024-24) + "FOOTER-END\n"
	res, code := registerJob(tenKB, "", 1<<20)
	if code != 200 || res["stdout"] != tenKB || res["tailTruncated"] != false || res["stdoutHead"] != nil {
		t.Fatalf("10 KiB terminal output was truncated: code=%d tailTruncated=%v hasHead=%v len=%d", code, res["tailTruncated"], res["stdoutHead"] != nil, len(res["stdout"].(string)))
	}

	// 2. Asymmetric streams (5 KiB stdout + 22 KiB stderr = 27 KiB > 24 KiB):
	// stdout fits completely in 6 KiB tail so stdoutHead must NOT be emitted; stderr IS truncated so stderrHead IS emitted.
	fiveKB := "SMALL-STDOUT-" + strings.Repeat("s", 5000)
	twentyTwoKB := "ERR-HEAD\n" + strings.Repeat("e", 22*1024-18) + "\nERR-TAIL"
	res, code = registerJob(fiveKB, twentyTwoKB, 1<<20)
	if code != 200 || res["stdout"] != fiveKB || res["stdoutHead"] != nil {
		t.Fatalf("non-truncated stdout should not emit stdoutHead: hasHead=%v len=%d", res["stdoutHead"] != nil, len(res["stdout"].(string)))
	}
	errHead, _ := res["stderrHead"].(string)
	errTail, _ := res["stderr"].(string)
	if !strings.HasPrefix(errHead, "ERR-HEAD\n") || !strings.HasSuffix(errTail, "\nERR-TAIL") || len(errHead)+len(errTail) > len(twentyTwoKB) {
		t.Fatalf("stderr head/tail invalid or overlapping: head=%d tail=%d total=%d", len(errHead), len(errTail), len(twentyTwoKB))
	}

	// 3. > 1 MiB output triggers ring rollover, yet immutable headPreview still preserves the very first 4 KiB.
	huge := "VERY-FIRST-LINE\n" + strings.Repeat("m", 1<<20+4096) + "\nVERY-LAST-LINE"
	res, code = registerJob(huge, "", 1<<20)
	if code != 200 || res["outputTruncated"] != true || res["tailTruncated"] != true {
		t.Fatalf("huge output status unexpected: code=%d outputTruncated=%v tailTruncated=%v", code, res["outputTruncated"], res["tailTruncated"])
	}
	head, _ := res["stdoutHead"].(string)
	tail, _ := res["stdout"].(string)
	if !strings.HasPrefix(head, "VERY-FIRST-LINE\n") || !strings.HasSuffix(tail, "\nVERY-LAST-LINE") {
		t.Fatalf("head/tail lost boundaries after rollover: headPrefix=%q tailSuffix=%q", head[:min(20, len(head))], tail[max(0, len(tail)-20):])
	}
	if !utf8.ValidString(head) || !utf8.ValidString(tail) || len(head)+len(tail) > len(huge) {
		t.Fatalf("invalid UTF-8 or overlap: head=%d tail=%d", len(head), len(tail))
	}

	// 4. Sticky headSealed: once a multi-byte rune overflows 4 KiB, subsequent small ASCII writes must not splice into headPreview.
	r, _ := newBgTextRing(1<<20, "utf8")
	_, _ = r.Write([]byte(strings.Repeat("a", bgHeadPreviewBytes-1)))
	_, _ = r.Write([]byte("中")) // 3-byte rune overflows 1 remaining byte -> seals headPreview
	_, _ = r.Write([]byte("Z")) // must NOT be appended after seal
	if got := r.Head(bgHeadPreviewBytes); strings.HasSuffix(got, "Z") || len(got) != bgHeadPreviewBytes-1 {
		t.Fatalf("headPreview was not sealed on rune overflow: len=%d suffix=%q", len(got), got[max(0, len(got)-5):])
	}
}

func TestHandleBgStartWiresGlobalBgTailBytesBudgetAndResetReclaims(t *testing.T) {
	j, err := openCommandJournal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()
	defer waitBgDrain(5 * time.Second)
	cfg := &config{journal: j}
	before := bgTailBytes.Load()

	// Actually invoke handleBgStart to verify production wiring of &bgTailBytes / maxBgTailBytes.
	cmdStr := "echo hello-budget"
	cid := "budget-wire-" + randHex(4)
	res, status := handleBgStart(reqBody{Command: &cmdStr, CommandId: &cid}, cfg, nil)
	if status != http.StatusOK {
		t.Fatalf("handleBgStart failed: %d %#v", status, res)
	}
	bgID, _ := res["bgId"].(string)
	bgMu.Lock()
	job := bgJobs[bgID]
	bgMu.Unlock()
	if job == nil || job.stdout == nil || job.stderr == nil {
		t.Fatalf("missing bgJob or rings for %s", bgID)
	}
	if job.stdout.budget != &bgTailBytes || job.stdout.budgetMax != maxBgTailBytes || job.stderr.budget != &bgTailBytes || job.stderr.budgetMax != maxBgTailBytes {
		t.Fatalf("handleBgStart did not wire global bgTailBytes budget: out=(%v,%d) err=(%v,%d)", job.stdout.budget, job.stdout.budgetMax, job.stderr.budget, job.stderr.budgetMax)
	}

	// Wait for completion so output is written into the budgeted ring, then verify Reset reclaims it.
	finished := false
	for i := 0; i < 1000; i++ {
		st, _ := handleBgStatus(reqBody{BgId: &bgID})
		if st["status"] != "running" && st["finalizing"] != true {
			finished = true
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if !finished {
		t.Fatalf("handleBgStart job %s did not reach finalized terminal state within 10s", bgID)
	}
	if used := bgTailBytes.Load() - before; used <= 0 {
		t.Fatalf("expected handleBgStart output to charge bgTailBytes, delta=%d", used)
	}
	job.stdout.Reset()
	job.stderr.Reset()
	bgMu.Lock()
	delete(bgJobs, bgID)
	bgMu.Unlock()
	if after := bgTailBytes.Load(); after != before {
		t.Fatalf("Reset did not reclaim bgTailBytes: got %d want %d", after, before)
	}
}

func assertTextRingSuffix(t *testing.T, ring *ringBuf, original string) {
	t.Helper()
	first, err := ring.textPage(0)
	if err != nil || first.end != int64(len(original)) || first.start < 0 || first.gap != (first.start > 0) {
		t.Fatalf("invalid page for %q: %+v (%v)", original, first, err)
	}
	var retained strings.Builder
	cursor := first.start
	for cursor < first.end {
		page, err := ring.textPage(cursor)
		if err != nil || page.start != cursor || len(page.data) == 0 || !utf8.ValidString(page.data) {
			t.Fatalf("invalid continuation at %d: %+v (%v)", cursor, page, err)
		}
		retained.WriteString(page.data)
		cursor += int64(len(page.data))
	}
	if got, want := retained.String(), original[first.start:]; got != want {
		t.Fatalf("retained text is not a contiguous suffix: got %q, want %q", got, want)
	}
	for _, limit := range []int{0, 1, 3, 7, 32, 4096} {
		if got, want := ring.Tail(limit), textTail([]byte(retained.String()), limit); got != want {
			t.Fatalf("tail(%d) = %q, want %q", limit, got, want)
		}
	}
	if first.start < first.end {
		_, size := utf8.DecodeRuneInString(original[first.start:])
		if size > 1 {
			if _, err := ring.textPage(first.start + 1); err == nil {
				t.Fatal("accepted a cursor inside a retained UTF-8 character")
			}
		}
	}
}

func TestBgTextRingMatchesUTF8SuffixAcrossWrapAndSharedBudget(t *testing.T) {
	for _, capacity := range []int{0, 1, 4, 19, 63, 4096} {
		for _, limit := range []int64{0, 5, 64, 8192} {
			t.Run(fmt.Sprintf("capacity=%d/budget=%d", capacity, limit), func(t *testing.T) {
				var budget atomic.Int64
				var rings [2]*ringBuf
				var full [2]string
				for i := range rings {
					rings[i], _ = newBgTextRing(capacity, "utf8")
					rings[i].budget, rings[i].budgetMax = &budget, limit
				}
				rng := rand.New(rand.NewSource(139))
				pieces := []string{"a", "中文", "😀", "é", "末尾", strings.Repeat("x", 31)}
				for step := 0; step < 120; step++ {
					i := step % 2
					piece := pieces[rng.Intn(len(pieces))]
					full[i] += piece
					input := []byte(piece)
					for len(input) > 0 {
						n := min(len(input), 1+rng.Intn(7))
						rings[i].Write(input[:n])
						input = input[n:]
					}
					if budget.Load() > limit {
						t.Fatal("shared storage exceeded its byte budget", budget.Load())
					}
					for j, ring := range rings {
						assertTextRingSuffix(t, ring, full[j])
						if limit >= int64(2*capacity) {
							start := max(0, len(full[j])-capacity)
							for start < len(full[j]) && !utf8.RuneStart(full[j][start]) {
								start++
							}
							if got, want := ring.Tail(capacity), full[j][start:]; got != want {
								t.Fatalf("retained %q instead of the longest UTF-8 suffix %q", got, want)
							}
						}
					}
				}
				for _, ring := range rings {
					ring.Reset()
					ring.Reset()
				}
				if budget.Load() != 0 {
					t.Fatal("reset did not return shared storage", budget.Load())
				}
				rings[0].Write([]byte("新"))
				assertTextRingSuffix(t, rings[0], full[0]+"新")
				rings[0].Reset()
			})
		}
	}
}

func TestBgTextRingPagesAcrossWrappedStorage(t *testing.T) {
	ring, _ := newBgTextRing(4096, "utf8")
	full := strings.Repeat("中文😀x", 900)
	for at := 0; at < len(full); at += 11 {
		ring.Write([]byte(full[at:min(len(full), at+11)]))
	}
	ring.closeText()
	assertTextRingSuffix(t, ring, full)
}

func TestBgTextRingSmallWritesHaveBoundedAllocation(t *testing.T) {
	ring, _ := newBgTextRing(512<<10, "utf8")
	ring.Write(bytes.Repeat([]byte("x"), 512<<10))
	chunk := bytes.Repeat([]byte("x"), 4096)
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	for i := 0; i < 64; i++ {
		ring.Write(chunk)
	}
	runtime.ReadMemStats(&after)
	// Decoder allocations are included. Reallocating a 512KiB tail on every
	// small pipe read exceeds this generous bound by more than four times.
	if allocated := after.TotalAlloc - before.TotalAlloc; allocated > 8<<20 {
		t.Fatalf("256KiB of small writes allocated %d bytes", allocated)
	}
}

func BenchmarkBgTextRingWarmWrites(b *testing.B) {
	for _, size := range []int{128, 4096, 32768} {
		b.Run(fmt.Sprint(size), func(b *testing.B) {
			ring, _ := newBgTextRing(512<<10, "utf8")
			ring.Write(bytes.Repeat([]byte("x"), 512<<10))
			chunk := bytes.Repeat([]byte("x"), size)
			b.SetBytes(int64(size))
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				ring.Write(chunk)
			}
		})
	}
}
