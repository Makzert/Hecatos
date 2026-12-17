package main

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"net/http"
)

const resultSearchBatchChunks = 8

// The size is sampled once, so a collecting result cannot extend a search
// indefinitely. Every batch is detached from SQLite before decoding or matching.
type resultSectionSearchReader struct {
	ctx     context.Context
	db      *sql.DB
	id      string
	section string
	end     int64
	offset  int64
	pending []byte
	missing bool
}

func (r *resultSectionSearchReader) Read(dst []byte) (int, error) {
	if len(r.pending) != 0 {
		n := copy(dst, r.pending)
		r.pending = r.pending[n:]
		return n, nil
	}
	if r.offset >= r.end || r.missing {
		return 0, io.EOF
	}
	rows, err := r.db.QueryContext(r.ctx, `SELECT byte_offset,data FROM result_chunks
		WHERE result_id=? AND section=? AND byte_offset>=? AND byte_offset<?
		ORDER BY byte_offset LIMIT ?`, r.id, r.section, r.offset, r.end, resultSearchBatchChunks)
	if err != nil {
		return 0, err
	}
	defer rows.Close()
	var batch []byte
	for rows.Next() {
		var at int64
		var chunk []byte
		if err := rows.Scan(&at, &chunk); err != nil {
			return 0, err
		}
		if at != r.offset || len(chunk) == 0 {
			r.missing = true
			break
		}
		chunk = chunk[:min(int64(len(chunk)), r.end-at)]
		batch = append(batch, chunk...)
		r.offset += int64(len(chunk))
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return 0, err
	}
	if err := rows.Close(); err != nil {
		return 0, err
	}
	if len(batch) == 0 {
		r.missing = true
		return 0, io.EOF
	}
	n := copy(dst, batch)
	r.pending = batch[n:]
	return n, nil
}

func (j *commandJournal) resultSearch(ctx context.Context, cfg *config, id, section string, body reqBody) (map[string]any, int) {
	if section != "payload" && section != "stdout" && section != "stderr" {
		return map[string]any{"errorCode": "invalid_result_section"}, http.StatusBadRequest
	}
	if body.Offset != nil || body.Limit != nil || body.Path != nil || body.Text != nil || body.Hash != nil ||
		body.SourceEncoding != nil || body.StartLine != nil || body.EndLine != nil || body.TailLines != nil {
		return map[string]any{"errorCode": "invalid_read_params", "error": "result grep accepts only grep options, section, and maxBytes"}, http.StatusBadRequest
	}
	state, payload, status := prepareGrep(ctx, body)
	if status != 0 {
		return payload, status
	}
	state.resultSearch = true
	release, err := reserveTextFileCreditWithConfig(cfg, streamingGrepCredit)
	if err != nil {
		return textFileFailure(err, id)
	}
	defer release()

	var resultState string
	var complete bool
	var end int64
	// A single statement gives the result state and the section cutoff from
	// the same snapshot without a connection held over the search.
	err = j.db.QueryRowContext(ctx, `SELECT state,capture_complete,
		COALESCE((SELECT byte_offset+length(data) FROM result_chunks
		WHERE result_id=? AND section=? ORDER BY byte_offset DESC LIMIT 1),0)
		FROM result_objects WHERE result_id=?`, id, section, id).Scan(&resultState, &complete, &end)
	if errors.Is(err, sql.ErrNoRows) {
		return map[string]any{"errorCode": "result_not_found", "resultId": id}, http.StatusNotFound
	}
	if err != nil {
		return resultSearchFailure(ctx)
	}
	if resultState == "expired" {
		return map[string]any{"errorCode": "result_expired", "resultId": id, "state": resultState}, http.StatusGone
	}
	complete = complete && resultState == "ready"
	reader := &resultSectionSearchReader{ctx: ctx, db: j.db, id: id, section: section, end: end}
	// A missing chunk may look like EOF to the scanner. Do not flush any
	// unfinished line in that case, even when the original capture was ready.
	encoding, err := state.scan(reader, "", maxGrepTotalScanBytes, func() bool {
		return complete && !reader.missing
	})
	switch {
	case errors.Is(err, errGrepBinary):
		return map[string]any{"errorCode": "binary_file", "error": "result section contains NUL bytes; use result pagination"}, http.StatusUnsupportedMediaType
	case errors.Is(err, errGrepDecode):
		return map[string]any{"errorCode": "text_decode_failed", "error": fmt.Sprintf("result section is not valid %s; use result pagination", encoding)}, http.StatusUnsupportedMediaType
	case err != nil || ctx.Err() != nil:
		return resultSearchFailure(ctx)
	}
	if reader.missing {
		state.markSoftTruncated("result_chunks_unavailable")
	}
	if !complete {
		state.markSoftTruncated("capture_" + resultState)
	}
	res := state.result()
	delete(res, "filesScanned")
	res["resultId"] = id
	res["section"] = section
	res["state"] = resultState
	res["captureComplete"] = complete
	res["totalBytes"] = end
	return res, http.StatusOK
}

func resultSearchFailure(ctx context.Context) (map[string]any, int) {
	if err := ctx.Err(); err != nil {
		return map[string]any{"error": "result grep canceled: " + err.Error()}, 499
	}
	return map[string]any{"errorCode": "result_store_unavailable"}, http.StatusServiceUnavailable
}
