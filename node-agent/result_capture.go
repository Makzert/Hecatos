package main

import (
	"errors"
	"io"
	"sync"
	"time"
)

func (j *commandJournal) loadResultSection(id, section string) ([]byte, error) {
	rows, err := j.db.Query(`SELECT data FROM result_chunks WHERE result_id=? AND section=? ORDER BY byte_offset`, id, section)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []byte
	for rows.Next() {
		var part []byte
		if err = rows.Scan(&part); err != nil {
			return nil, err
		}
		out = append(out, part...)
	}
	return out, rows.Err()
}

type resultCapture struct {
	j       *commandJournal
	id      string
	mu      sync.Mutex
	offsets map[string]int64
	err     error
}

func (j *commandJournal) capture(kind, source, retention string) *resultCapture {
	if j == nil || source == "" {
		return nil
	}
	id, err := j.ensureResult(j.db, kind, source, retention)
	c := &resultCapture{j: j, id: id, offsets: map[string]int64{}, err: err}
	if err == nil {
		rows, e := j.db.Query(`SELECT section,MAX(byte_offset+length(data)) FROM result_chunks WHERE result_id=? GROUP BY section`, id)
		if e != nil {
			c.recordError(e)
		} else {
			for rows.Next() {
				var section string
				var offset int64
				if e = rows.Scan(&section, &offset); e != nil {
					c.recordError(e)
					break
				}
				c.offsets[section] = offset
			}
			if e = rows.Err(); e != nil {
				c.recordError(e)
			}
			rows.Close()
		}
	}
	if c.err != nil {
		c.recordError(c.err)
	}
	return c
}

// Caller holds c.mu or has not published the collector yet. Keep the first
// failure independently of SQLite so transient DB outages cannot erase it.
func (c *resultCapture) recordError(err error) {
	if c.err == nil {
		c.err = err
	}
	if c.err != nil {
		c.j.captureErrors.LoadOrStore(c.id, journalText(c.err.Error(), 256))
	}
}

func (c *resultCapture) fail(message string) {
	if c == nil {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.err == nil {
		c.recordError(errors.New(message))
	}
	_, _ = c.j.db.Exec(`UPDATE result_objects SET capture_complete=0,capture_error=? WHERE result_id=? AND publication_complete=0`, journalText(c.err.Error(), 256), c.id)
}

func (c *resultCapture) writer(section string) io.Writer {
	return resultSectionWriter{capture: c, section: section}
}

type resultSectionWriter struct {
	capture *resultCapture
	section string
}

func (w resultSectionWriter) Write(p []byte) (int, error) {
	return w.writeSynchronous(p)
}

func (w resultSectionWriter) writeSynchronous(p []byte) (int, error) {
	if w.capture == nil {
		return len(p), nil
	}
	c := w.capture
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.err != nil {
		return len(p), nil
	}

	// Single-transaction capture write: amortizes SQLite synchronous=FULL fsync
	// across all chunks in this batch. Any capture failure rolls back partial
	// chunks FIRST before recording capture_complete=0 outside the rolled-back tx.
	for attempt := 0; attempt < 2; attempt++ {
		tx, err := c.j.db.Begin()
		if err != nil {
			c.recordError(err)
			return len(p), nil
		}
		var state string
		if err := tx.QueryRow(`SELECT state FROM result_objects WHERE result_id=?`, c.id).Scan(&state); err != nil {
			_ = tx.Rollback()
			c.recordError(err)
			return len(p), nil
		}
		if state == "ready" {
			_ = tx.Rollback()
			// Late output arriving after finalResult already sealed the result
			// must not silently leave that snapshot advertising a complete stream.
			c.recordError(errors.New("output arrived after result was sealed"))
			_, _ = c.j.db.Exec(`UPDATE result_objects SET state='incomplete',capture_complete=0,capture_error=? WHERE result_id=? AND state='ready'`, c.err.Error(), c.id)
			return len(p), nil
		}
		if state == "expired" {
			_ = tx.Rollback()
			return len(p), nil
		}
		var used int64
		if err := tx.QueryRow(`SELECT CAST(value AS INTEGER) FROM journal_meta WHERE key='result_chunk_bytes'`).Scan(&used); err != nil {
			_ = tx.Rollback()
			c.recordError(err)
			return len(p), nil
		}
		if used+int64(len(p)) > c.j.resultBudget && c.j.resultBudget > 0 {
			_ = tx.Rollback()
			if attempt == 0 {
				// Release single SQLite connection before running GC transaction,
				// then re-open a clean transaction and re-verify state & budget.
				_ = c.j.gcResultsPending(int64(len(p)))
				continue
			}
			c.recordError(errors.New("result byte budget exhausted"))
			_, _ = c.j.db.Exec(`UPDATE result_objects SET capture_complete=0,capture_error=? WHERE result_id=?`, c.err.Error(), c.id)
			return len(p), nil
		}

		offset := c.offsets[w.section]
		var insertErr error
		for at := 0; at < len(p); at += resultChunkBytes {
			end := min(len(p), at+resultChunkBytes)
			if _, err := tx.Exec(`INSERT INTO result_chunks(result_id,section,byte_offset,data) VALUES(?,?,?,?)`, c.id, w.section, offset, p[at:end]); err != nil {
				insertErr = err
				break
			}
			offset += int64(end - at)
		}
		if insertErr != nil {
			_ = tx.Rollback()
			c.recordError(insertErr)
			_, _ = c.j.db.Exec(`UPDATE result_objects SET capture_complete=0,capture_error=? WHERE result_id=?`, journalText(insertErr.Error(), 256), c.id)
			return len(p), nil
		}
		if err := tx.Commit(); err != nil {
			_ = tx.Rollback()
			c.recordError(err)
			_, _ = c.j.db.Exec(`UPDATE result_objects SET capture_complete=0,capture_error=? WHERE result_id=?`, journalText(err.Error(), 256), c.id)
			return len(p), nil
		}
		c.offsets[w.section] = offset
		return len(p), nil
	}
	return len(p), nil
}

// bufferedCaptureWriter coalesces small subprocess pipe reads into chunk-sized
// SQLite transactions while preserving strict FIFO ordering and zero idle goroutines.
// Lock order is strictly writeMu -> mu.
type bufferedCaptureWriter struct {
	writeMu       sync.Mutex
	mu            sync.Mutex
	dst           io.Writer
	buf           []byte
	maxBytes      int
	flushInterval time.Duration
	timer         *time.Timer
	closed        bool
}

func newBufferedCaptureWriter(c *resultCapture, section string, maxBytes int, flushInterval time.Duration) *bufferedCaptureWriter {
	if c == nil {
		return &bufferedCaptureWriter{}
	}
	if maxBytes <= 0 {
		maxBytes = resultChunkBytes
	}
	return &bufferedCaptureWriter{
		dst:           c.writer(section),
		maxBytes:      maxBytes,
		flushInterval: flushInterval,
	}
}

func (b *bufferedCaptureWriter) Write(p []byte) (int, error) {
	if b == nil || b.dst == nil || len(p) == 0 {
		return len(p), nil
	}
	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		return len(p), nil
	}
	b.buf = append(b.buf, p...)
	needFlush := len(b.buf) >= b.maxBytes
	if !needFlush && b.flushInterval > 0 && b.timer == nil {
		b.timer = time.AfterFunc(b.flushInterval, func() {
			b.Flush()
		})
	}
	b.mu.Unlock()
	if needFlush {
		b.Flush()
	}
	return len(p), nil
}

func (b *bufferedCaptureWriter) Flush() {
	if b == nil || b.dst == nil {
		return
	}
	b.writeMu.Lock()
	defer b.writeMu.Unlock()
	b.mu.Lock()
	if b.timer != nil {
		b.timer.Stop()
		b.timer = nil
	}
	chunk := b.buf
	b.buf = nil
	b.mu.Unlock()
	if len(chunk) > 0 {
		_, _ = b.dst.Write(chunk)
	}
}

func (b *bufferedCaptureWriter) Close() {
	if b == nil || b.dst == nil {
		return
	}
	b.writeMu.Lock()
	defer b.writeMu.Unlock()
	b.mu.Lock()
	b.closed = true
	if b.timer != nil {
		b.timer.Stop()
		b.timer = nil
	}
	chunk := b.buf
	b.buf = nil
	b.mu.Unlock()
	if len(chunk) > 0 {
		_, _ = b.dst.Write(chunk)
	}
}
