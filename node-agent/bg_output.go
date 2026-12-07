package main

import (
	"encoding/json"
	"fmt"
	"io"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"
)

const bgHeadPreviewBytes = 4 << 10

type ringBuf struct {
	mu        sync.Mutex
	buf       []byte // contiguous raw bytes, or text's circular backing storage
	max       int
	truncated bool
	budget    *atomic.Int64
	budgetMax int64
	text      *bgTextState
}

func newRingBuf(max int) *ringBuf { return &ringBuf{max: max} }

func (r *ringBuf) Write(p []byte) (int, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.text != nil {
		return r.writeTextLocked(p)
	}
	original := len(p)
	if r.budget != nil {
		size := min(r.max, len(r.buf)+len(p))
		growth := size - len(r.buf)
		if growth > 0 && r.budget.Add(int64(growth)) > r.budgetMax {
			r.budget.Add(-int64(growth))
			size = len(r.buf)
			r.truncated = true
		}
		if len(r.buf)+len(p) > size {
			r.truncated = true
		}
		take := min(len(p), size)
		next := make([]byte, size)
		copy(next, r.buf[len(r.buf)-(size-take):])
		copy(next[size-take:], p[len(p)-take:])
		r.buf = next
		return original, nil
	}
	if len(p) > r.max {
		p = p[len(p)-r.max:]
		r.truncated = true
	}
	if len(r.buf)+len(p) > r.max {
		r.buf = r.buf[len(r.buf)+len(p)-r.max:]
		r.truncated = true
	}
	r.buf = append(r.buf, p...)
	return original, nil
}

func (r *ringBuf) Tail(n int) string {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.text != nil {
		return r.textTailLocked(n)
	}
	if len(r.buf) <= n {
		return string(r.buf)
	}
	return string(r.buf[len(r.buf)-n:])
}

func (r *ringBuf) Len() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.text != nil {
		return int(r.text.rawBytes)
	}
	return len(r.buf)
}

func (r *ringBuf) WasTruncated() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.truncated
}

// Reset drops all buffered bytes so the runtime can reclaim the backing array.
// The *ringBuf stays non-nil and usable (later Writes refill it). Called when a
// finished background job is evicted from the registry so its ~1MB of retained
// output does not linger while the entry is being torn down; because the
// pointer remains valid, any in-flight reader that already grabbed the bgJob
// sees an empty tail instead of a nil deref.
func (r *ringBuf) Reset() {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.budget != nil {
		r.budget.Add(-int64(len(r.buf)))
	}
	r.buf = nil
	r.truncated = false
	if r.text != nil {
		r.text.head, r.text.size = 0, 0
		r.text.start = r.text.end
		r.text.headPreview = nil
		r.text.headSealed = false
		r.truncated = r.text.end > 0
	}
}

type bgTextState struct {
	decoder     *textStreamDecoder
	head, size  int // logical text occupies at most two spans of ringBuf.buf
	rawBytes    int64
	start, end  int64
	lastOutput  time.Time
	closed      bool
	headPreview []byte
	headSealed  bool
}
type bgTextPage struct {
	start, end, rawBytes int64
	data                 string
	gap                  bool
	lastOutput           time.Time
	warning              bool
}

func bgReadableTaskID(id string) bool {
	if len(id) > 192 || !strings.HasPrefix(id, "read:") {
		return false
	}
	for _, b := range []byte(id) {
		if b < 0x21 || b > 0x7e || strings.ContainsRune("\\\"<>&", rune(b)) {
			return false
		}
	}
	return true
}

type bgOutputWriter struct {
	live *ringBuf
	raw  io.Writer
}

func (w bgOutputWriter) Write(p []byte) (int, error) {
	_, _ = w.live.Write(p)
	// The collector records its own sticky incompleteness. Display counters
	// and pipe draining must continue even if persistence has already failed.
	_, _ = w.raw.Write(p)
	return len(p), nil
}

func newBgTextRing(max int, source string) (*ringBuf, error) {
	decoder, err := newTextStreamDecoder(source)
	if err != nil {
		return nil, err
	}
	return &ringBuf{max: max, text: &bgTextState{decoder: decoder}}, nil
}
func (r *ringBuf) writeTextLocked(raw []byte) (int, error) {
	n := len(raw)
	if r.text.closed {
		return n, nil
	}
	r.text.rawBytes += int64(n)
	if n > 0 {
		r.text.lastOutput = time.Now()
	}
	r.appendTextLocked(r.text.decoder.Write(raw))
	return n, nil
}
func (r *ringBuf) appendTextLocked(text []byte) {
	if len(text) == 0 {
		return
	}
	t := r.text
	if !t.headSealed {
		rem := bgHeadPreviewBytes - len(t.headPreview)
		if len(text) <= rem {
			t.headPreview = append(t.headPreview, text...)
			if len(t.headPreview) == bgHeadPreviewBytes {
				t.headSealed = true
			}
		} else {
			cut := rem
			for cut > 0 && !utf8.RuneStart(text[cut]) {
				cut--
			}
			if cut > 0 {
				t.headPreview = append(t.headPreview, text[:cut]...)
			}
			t.headSealed = true
		}
	}
	t.end += int64(len(text))
	r.growTextLocked(t.size + len(text))
	capacity := len(r.buf)
	if capacity > 0 {
		if len(text) >= capacity {
			at := len(text) - capacity
			for at < len(text) && !utf8.RuneStart(text[at]) {
				at++
			}
			// New input lost a prefix; no older bytes may bridge that gap.
			text = text[at:]
			t.head, t.size = 0, 0
		} else {
			drop := max(0, t.size+len(text)-capacity)
			for drop < t.size && !utf8.RuneStart(r.buf[(t.head+drop)%capacity]) {
				drop++
			}
			t.head = (t.head + drop) % capacity
			t.size -= drop
		}
		at := (t.head + t.size) % capacity
		n := copy(r.buf[at:], text)
		copy(r.buf, text[n:])
		t.size += len(text)
	}
	t.start = t.end - int64(t.size)
	r.truncated = r.truncated || t.start > 0
}

// Grow only when required, so short-lived jobs do not reserve a full tail.
// Charge retained backing storage, including spare room, rather than text size.
func (r *ringBuf) growTextLocked(need int) {
	need = min(r.max, need)
	if need <= len(r.buf) {
		return
	}
	reserve := func(size int) bool {
		if r.budget == nil {
			return true
		}
		growth := int64(size - len(r.buf))
		for {
			used := r.budget.Load()
			if used+growth > r.budgetMax {
				return false
			}
			if r.budget.CompareAndSwap(used, used+growth) {
				return true
			}
		}
	}
	next := min(r.max, max(need, max(256, len(r.buf)*2)))
	if !reserve(next) {
		next = need
		if !reserve(next) {
			return
		}
	}
	storage := make([]byte, next)
	r.copyTextLocked(storage[:r.text.size], 0)
	r.buf, r.text.head = storage, 0
}

// Caller holds r.mu; at is an offset from the oldest retained text byte.
func (r *ringBuf) copyTextLocked(dst []byte, at int) {
	if len(dst) == 0 {
		return
	}
	at = (r.text.head + at) % len(r.buf)
	n := copy(dst, r.buf[at:])
	copy(dst[n:], r.buf[:len(dst)-n])
}

func (r *ringBuf) textTailLocked(limit int) string {
	t := r.text
	if limit <= 0 || t.size == 0 {
		return ""
	}
	at := max(0, t.size-limit)
	for at < t.size && !utf8.RuneStart(r.buf[(t.head+at)%len(r.buf)]) {
		at++
	}
	data := make([]byte, t.size-at)
	r.copyTextLocked(data, at)
	return string(data)
}
func (r *ringBuf) Head(limit int) string {
	r.mu.Lock()
	defer r.mu.Unlock()
	if limit <= 0 {
		return ""
	}
	if r.text != nil {
		return textPrefix(string(r.text.headPreview), limit)
	}
	return textPrefix(string(r.buf), limit)
}
func (r *ringBuf) closeText() {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.text == nil || r.text.closed {
		return
	}
	r.appendTextLocked(r.text.decoder.Flush())
	r.text.closed = true
}

func (r *ringBuf) textBytes() int64 {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.text != nil {
		return r.text.end
	}
	return int64(len(r.buf))
}
func textPrefix(text string, limit int) string {
	if limit >= len(text) {
		return text
	}
	if limit <= 0 {
		return ""
	}
	for limit > 0 && !utf8.RuneStart(text[limit]) {
		limit--
	}
	return text[:limit]
}
func textTail(data []byte, limit int) string {
	if limit >= len(data) {
		return string(data)
	}
	if limit <= 0 {
		return ""
	}
	at := len(data) - limit
	for at < len(data) && !utf8.RuneStart(data[at]) {
		at++
	}
	return string(data[at:])
}
func (r *ringBuf) textPage(cursor int64) (bgTextPage, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.text == nil {
		if cursor < 0 || cursor > int64(len(r.buf)) {
			return bgTextPage{}, fmt.Errorf("invalid output cursor")
		}
		return bgTextPage{start: cursor, end: int64(len(r.buf)), rawBytes: int64(len(r.buf)), data: string(r.buf[cursor:])}, nil
	}
	t := r.text
	if cursor < 0 || cursor > t.end {
		return bgTextPage{}, fmt.Errorf("output cursor is outside this stream")
	}
	start := max(cursor, t.start)
	at := int(start - t.start)
	if at < t.size && !utf8.RuneStart(r.buf[(t.head+at)%len(r.buf)]) {
		return bgTextPage{}, fmt.Errorf("output cursor is not at a UTF-8 boundary")
	}
	// A live query copies at most one response page per stream, irrespective
	// of the size of the retained ring.
	page := make([]byte, min(t.size-at, modelResultBytes+utf8.UTFMax))
	r.copyTextLocked(page, at)
	data := textPrefix(string(page), modelResultBytes)
	return bgTextPage{start: start, end: t.end, rawBytes: t.rawBytes, data: data, gap: cursor < t.start, lastOutput: t.lastOutput, warning: t.decoder.Warning()}, nil
}

type bgReadLifecycle struct {
	status, stopReason string
	ended              time.Time
	exitCode           *int
	done               bool
}

func bgReadPayload(job *bgJob, life bgReadLifecycle, out, errPage bgTextPage, budget int) (map[string]any, int) {
	running := time.Since(job.started).Milliseconds()
	if !life.ended.IsZero() {
		running = life.ended.Sub(job.started).Milliseconds()
	}
	last := out.lastOutput
	if errPage.lastOutput.After(last) {
		last = errPage.lastOutput
	}
	base := map[string]any{"bgId": job.id, "status": life.status, "stdout": "", "stderr": "", "cursor": map[string]int64{"stdout": out.start, "stderr": errPage.start}, "gap": map[string]bool{"stdout": out.gap, "stderr": errPage.gap}, "stdoutBytes": out.rawBytes, "stderrBytes": errPage.rawBytes, "runningMs": running, "lastOutputAt": int64(0), "stdin": job.input != nil, "retention": job.retention, "ownerId": job.ownerId, "input": job.input.snapshot(), "finalizing": life.status != "running" && !life.done}
	if !last.IsZero() {
		base["lastOutputAt"] = last.UnixMilli()
	}
	if life.exitCode != nil {
		base["exitCode"] = *life.exitCode
	}
	if bgReadableTaskID(job.runtimeTaskID) {
		base["taskId"] = job.runtimeTaskID
	}
	if life.stopReason != "" {
		base["stopReason"] = life.stopReason
	}
	if job.cj != nil && job.commandId != "" {
		base["resultRef"] = map[string]any{"id": job.cj.resultID("command", job.commandId)}
	}
	if out.warning || errPage.warning {
		base["decodeWarning"] = true
	}
	apply := func(total int) {
		a := min(len(out.data), (total+1)/2)
		b := min(len(errPage.data), total-a)
		a = min(len(out.data), total-b)
		x, y := textPrefix(out.data, a), textPrefix(errPage.data, b)
		base["stdout"], base["stderr"] = x, y
		base["cursor"] = map[string]int64{"stdout": out.start + int64(len(x)), "stderr": errPage.start + int64(len(y))}
	}
	apply(0)
	encoded, _ := json.Marshal(base)
	if len(encoded)+1 > budget {
		return map[string]any{"errorCode": "bg_read_metadata_exceeds_limit", "minimum": len(encoded) + 1}, 413
	}
	low, high := 0, min(budget, len(out.data)+len(errPage.data))
	for low < high {
		mid := (low + high + 1) / 2
		apply(mid)
		encoded, _ = json.Marshal(base)
		if len(encoded)+1 <= budget {
			low = mid
		} else {
			high = mid - 1
		}
	}
	apply(low)
	if (len(out.data) > 0 || len(errPage.data) > 0) && base["stdout"] == "" && base["stderr"] == "" {
		return map[string]any{"errorCode": "bg_read_limit_too_small", "error": "page budget cannot contain the next UTF-8 character"}, 413
	}
	return base, 200
}

func handleBgRead(b reqBody) (map[string]any, int) {
	if b.BgId == nil || *b.BgId == "" {
		return map[string]any{"errorCode": "bg_id_required"}, 400
	}
	job := getBg(*b.BgId)
	if job == nil {
		return map[string]any{"errorCode": "bg_not_found"}, 404
	}
	budget := modelResultBytes
	if b.Limit != nil {
		if *b.Limit < 1 {
			return map[string]any{"errorCode": "invalid_read_limit"}, 400
		}
		budget = int(min(*b.Limit, int64(modelResultBytes)))
	}
	cursor := map[string]int64{}
	if b.Cursor != nil {
		cursor = *b.Cursor
	}
	// done is published only after both output streams have been sealed. Read
	// lifecycle first so an older page can never be paired with a newer done
	// state and silently hide the last output from a reader stopping at EOF.
	bgMu.Lock()
	life := bgReadLifecycle{status: job.status, ended: job.ended, exitCode: job.exitCode, done: job.done, stopReason: job.stopReason}
	bgMu.Unlock()
	out, err := job.stdout.textPage(cursor["stdout"])
	if err != nil {
		return map[string]any{"errorCode": "invalid_output_cursor", "error": err.Error()}, 416
	}
	errPage, err := job.stderr.textPage(cursor["stderr"])
	if err != nil {
		return map[string]any{"errorCode": "invalid_output_cursor", "error": err.Error()}, 416
	}
	return bgReadPayload(job, life, out, errPage, budget)
}
