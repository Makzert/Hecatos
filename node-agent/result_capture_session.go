package main

import "strings"

const (
	sessionMetaScanMaxBytes = 16 << 10
	sessionMetaScanMaxRows  = 64
)

// Session bookkeeping belongs to the runtime, not to the user's stdout detail.
// Scan backwards by byte budget (up to 16 KiB / 64 chunks) so split pipe reads
// never miss the meta marker while avoiding loading multi-megabyte output.
func (c *resultCapture) trimSessionMeta(token string) (string, int, bool) {
	if c == nil {
		return "", 0, false
	}
	rows, err := c.j.db.Query(`SELECT byte_offset,data FROM result_chunks WHERE result_id=? AND section='stdout' ORDER BY byte_offset DESC LIMIT ?`, c.id, sessionMetaScanMaxRows)
	if err != nil {
		return "", 0, false
	}
	type part struct {
		offset int64
		data   []byte
	}
	marker := "%__NODE_AGENT_META_" + token + "__%"
	var parts []part
	scannedBytes := 0
	for rows.Next() {
		var p part
		if err = rows.Scan(&p.offset, &p.data); err != nil {
			break
		}
		parts = append(parts, p)
		scannedBytes += len(p.data)
		// Only break early when marker appears strictly after index 0 (so any synthetic
		// leading '\n' emitted right before marker is guaranteed to be inside parts).
		if strings.Index(string(p.data), marker) > 0 || scannedBytes >= sessionMetaScanMaxBytes {
			break
		}
	}
	rows.Close()
	if err != nil || len(parts) == 0 {
		return "", 0, false
	}
	var tail []byte
	for i := len(parts) - 1; i >= 0; i-- {
		tail = append(tail, parts[i].data...)
	}
	clean, cwd, rc, ok := parseMeta(string(tail), token)
	if !ok {
		return "", 0, false
	}
	cut := parts[len(parts)-1].offset + int64(len(clean))
	tx, err := c.j.db.Begin()
	if err != nil {
		return "", 0, false
	}
	defer tx.Rollback()
	if _, err = tx.Exec(`DELETE FROM result_chunks WHERE result_id=? AND section='stdout' AND byte_offset>=?`, c.id, cut); err != nil {
		return "", 0, false
	}
	if _, err = tx.Exec(`UPDATE result_chunks SET data=substr(data,1,?-byte_offset) WHERE result_id=? AND section='stdout' AND byte_offset<? AND byte_offset+length(data)>?`, cut, c.id, cut, cut); err != nil {
		return "", 0, false
	}
	if tx.Commit() != nil {
		return "", 0, false
	}
	return cwd, rc, true
}
