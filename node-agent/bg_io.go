package main

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"net/http"
	"sync"
)

const maxBgInputBytes = 16 << 10
const maxBgInputSeq int64 = 1<<53 - 1

type bgInputReceipt struct {
	seq       int64
	hash      string
	eof       bool
	status    string
	written   int
	errorText string
}
type bgPendingInput struct {
	receipt bgInputReceipt
	data    []byte
}
type bgInput struct {
	mu      sync.Mutex
	writer  io.WriteCloser
	source  string
	initial []byte
	highest int64
	pending *bgPendingInput
	last    *bgInputReceipt
	closed  bool
	wake    chan struct{}
	done    chan struct{}
}

func newBgInput(writer io.WriteCloser, source string) *bgInput {
	return newBgInputWithInitial(writer, source, nil)
}

func newBgInputWithInitial(writer io.WriteCloser, source string, initial []byte) *bgInput {
	return &bgInput{writer: writer, source: source, initial: initial, wake: make(chan struct{}, 1), done: make(chan struct{})}
}

func (in *bgInput) snapshot() map[string]any {
	if in == nil {
		return map[string]any{"nextSeq": int64(1), "pendingSeq": int64(0), "lastSeq": int64(0), "status": "disabled", "writtenBytes": 0, "closed": true}
	}
	in.mu.Lock()
	defer in.mu.Unlock()
	return in.snapshotLocked()
}
func (in *bgInput) snapshotLocked() map[string]any {
	status := "ready"
	written, last, pending := 0, int64(0), int64(0)
	if in.last != nil {
		status, written, last = in.last.status, in.last.written, in.last.seq
	}
	if in.closed && in.last == nil {
		status = "closed"
	}
	if in.pending != nil {
		status, written, pending = in.pending.receipt.status, in.pending.receipt.written, in.pending.receipt.seq
	}
	return map[string]any{"nextSeq": in.highest + 1, "pendingSeq": pending, "lastSeq": last, "status": status, "writtenBytes": written, "closed": in.closed}
}

func (in *bgInput) admit(seq int64, text string) (map[string]any, int) {
	return in.admitWithEOFPolicy(seq, text, false, true)
}

func (in *bgInput) admitWithPolicy(seq int64, text string, allowNew bool) (map[string]any, int) {
	return in.admitWithEOFPolicy(seq, text, false, allowNew)
}

func (in *bgInput) admitWithEOFPolicy(seq int64, text string, eof bool, allowNew bool) (map[string]any, int) {
	if len(text) > maxBgInputBytes {
		return map[string]any{"errorCode": "input_too_large", "thisAttemptAccepted": false}, 413
	}
	data, err := encodeTextInput(text, in.source)
	if err != nil {
		return map[string]any{"errorCode": "input_encoding_error", "error": journalText(err.Error(), 256), "thisAttemptAccepted": false}, 400
	}
	if len(data) > maxBgInputBytes {
		return map[string]any{"errorCode": "input_too_large", "thisAttemptAccepted": false}, 413
	}
	sum := sha256.Sum256(data)
	hash := hex.EncodeToString(sum[:])
	in.mu.Lock()
	defer in.mu.Unlock()
	var previous *bgInputReceipt
	if in.pending != nil && in.pending.receipt.seq == seq {
		previous = &in.pending.receipt
	} else if in.last != nil && in.last.seq == seq {
		previous = in.last
	}
	if previous != nil {
		if previous.hash != hash || previous.eof != eof {
			return map[string]any{"errorCode": "input_binding_conflict", "thisAttemptAccepted": false}, 409
		}
		code := http.StatusAccepted
		if previous.status == "written" || previous.status == "failed" {
			code = 200
		}
		out := map[string]any{"status": previous.status, "inputSeq": seq, "writtenBytes": previous.written, "duplicate": true, "input": in.snapshotLocked()}
		if previous.eof {
			out["eof"] = true
		}
		return out, code
	}
	if seq <= in.highest {
		return map[string]any{"errorCode": "input_receipt_not_retained", "admissionClosed": true, "thisAttemptAccepted": false, "input": in.snapshotLocked()}, 409
	}
	// S can close admission before the process/pipe close reaches E. Retained
	// receipts above remain observable, but this path must never enqueue input.
	if !allowNew {
		return map[string]any{"errorCode": "bg_stopping", "admissionClosed": true, "thisAttemptAccepted": false, "input": in.snapshotLocked()}, 409
	}
	if in.closed {
		return map[string]any{"errorCode": "stdin_closed", "thisAttemptAccepted": false, "input": in.snapshotLocked()}, 409
	}
	if in.pending != nil {
		return map[string]any{"errorCode": "stdin_busy", "thisAttemptAccepted": false, "input": in.snapshotLocked()}, 429
	}
	if seq != in.highest+1 {
		return map[string]any{"errorCode": "input_sequence_conflict", "thisAttemptAccepted": false, "input": in.snapshotLocked()}, 409
	}
	in.highest = seq
	in.pending = &bgPendingInput{receipt: bgInputReceipt{seq: seq, hash: hash, eof: eof, status: "accepted"}, data: data}
	select {
	case in.wake <- struct{}{}:
	default:
	}
	out := map[string]any{"status": "accepted", "inputSeq": seq, "input": in.snapshotLocked()}
	if eof {
		out["eof"] = true
	}
	return out, http.StatusAccepted
}

func (in *bgInput) run() {
	if len(in.initial) > 0 {
		initialData := in.initial
		in.initial = nil
		written := 0
		var initErr error
		for written < len(initialData) {
			n, err := in.writer.Write(initialData[written:])
			if n < 0 || n > len(initialData)-written {
				n = 0
				err = fmt.Errorf("invalid stdin write count")
			}
			written += n
			if err != nil {
				initErr = err
				break
			}
			if n == 0 {
				initErr = io.ErrNoProgress
				break
			}
		}
		if initErr != nil {
			in.mu.Lock()
			if in.pending != nil {
				receipt := in.pending.receipt
				receipt.status = "failed"
				receipt.errorText = journalText(initErr.Error(), 256)
				in.last = &receipt
				in.pending = nil
			}
			closeWriter := !in.closed
			if closeWriter {
				in.closed = true
				close(in.done)
			}
			in.mu.Unlock()
			if closeWriter {
				_ = in.writer.Close()
			}
			return
		}
	}
	for {
		select {
		case <-in.done:
			return
		case <-in.wake:
		}
		in.mu.Lock()
		pending := in.pending
		if pending == nil || in.closed {
			in.mu.Unlock()
			continue
		}
		pending.receipt.status = "writing"
		in.mu.Unlock()
		written := 0
		var failure error
		for written < len(pending.data) {
			n, err := in.writer.Write(pending.data[written:])
			if n < 0 || n > len(pending.data)-written {
				n = 0
				err = fmt.Errorf("invalid stdin write count")
			}
			written += n
			in.mu.Lock()
			pending.receipt.written = written
			in.mu.Unlock()
			if err != nil {
				failure = err
				break
			}
			if n == 0 {
				failure = io.ErrNoProgress
				break
			}
		}
		in.mu.Lock()
		pending.receipt.status = "written"
		if failure != nil {
			pending.receipt.status = "failed"
			pending.receipt.errorText = journalText(failure.Error(), 256)
		}
		receipt := pending.receipt
		in.last = &receipt
		in.pending = nil
		shouldStop := failure != nil || receipt.eof
		closeWriter := shouldStop && !in.closed
		if closeWriter {
			in.closed = true
			close(in.done)
		}
		in.mu.Unlock()
		if shouldStop {
			if closeWriter {
				_ = in.writer.Close()
			}
			return
		}
	}
}

// Closing does not take a writer lock or wait for the native Write. The scope
// stop path remains independent even when a pipe consumer stops reading.
func (in *bgInput) close() {
	if in == nil {
		return
	}
	in.mu.Lock()
	if in.closed {
		in.mu.Unlock()
		return
	}
	in.closed = true
	if in.pending != nil && in.pending.receipt.status == "accepted" {
		receipt := in.pending.receipt
		receipt.status = "failed"
		receipt.errorText = "stdin closed before writing"
		in.last = &receipt
		in.pending = nil
	}
	close(in.done)
	writer := in.writer
	in.mu.Unlock()
	_ = writer.Close()
}

func handleBgWrite(b reqBody) (map[string]any, int) {
	return handleBgWriteAdmission(b, true)
}

func handleBgWriteAdmission(b reqBody, allowNew bool) (map[string]any, int) {
	eof := b.Eof != nil && *b.Eof
	if b.BgId == nil || *b.BgId == "" || (b.Input == nil && !eof) || b.InputSeq == nil || *b.InputSeq < 1 || *b.InputSeq > maxBgInputSeq {
		return map[string]any{"errorCode": "invalid_bg_input", "error": "bgId, input (or eof:true) and inputSeq (1..2^53-1) are required", "thisAttemptAccepted": false}, 400
	}
	inputText := ""
	if b.Input != nil {
		inputText = *b.Input
	}
	job := getBg(*b.BgId)
	if job == nil {
		return map[string]any{"errorCode": "bg_not_found", "thisAttemptAccepted": false}, 404
	}
	if job.input == nil {
		return map[string]any{"errorCode": "stdin_not_enabled", "thisAttemptAccepted": false}, 409
	}
	result, code := job.input.admitWithEOFPolicy(*b.InputSeq, inputText, eof, allowNew)
	result["bgId"] = job.id
	return result, code
}
