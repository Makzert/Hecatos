package main

import (
	"bytes"
	"fmt"
	"io"
	"strings"
	"unicode/utf8"

	"golang.org/x/text/encoding"
	"golang.org/x/text/encoding/simplifiedchinese"
	"golang.org/x/text/encoding/unicode"
	"golang.org/x/text/transform"
)

// sourceEncoding describes bytes emitted by a program or stored in a file. It
// is independent of the API's utf8/base64 wire representation.
func normalizeSourceEncoding(source string) (string, error) {
	switch strings.ToLower(strings.ReplaceAll(strings.ReplaceAll(strings.TrimSpace(source), "-", ""), "_", "")) {
	case "", "auto":
		return "auto", nil
	case "utf8":
		return "utf8", nil
	case "utf16le":
		return "utf16le", nil
	case "utf16be":
		return "utf16be", nil
	case "gbk", "cp936", "windows936":
		return "gbk", nil
	case "gb18030":
		return "gb18030", nil
	default:
		return "", fmt.Errorf("unsupported sourceEncoding %q; use auto, utf8, utf16le, utf16be, gbk or gb18030", source)
	}
}

func textCodec(source string) encoding.Encoding {
	switch source {
	case "utf16le":
		return unicode.UTF16(unicode.LittleEndian, unicode.IgnoreBOM)
	case "utf16be":
		return unicode.UTF16(unicode.BigEndian, unicode.IgnoreBOM)
	case "gbk":
		return simplifiedchinese.GBK
	case "gb18030":
		return simplifiedchinese.GB18030
	default:
		return unicode.UTF8
	}
}

func resolveTextBOM(raw []byte, source string) (string, int) {
	detected, size := "", 0
	switch {
	case bytes.HasPrefix(raw, []byte{0xef, 0xbb, 0xbf}):
		detected, size = "utf8", 3
	case bytes.HasPrefix(raw, []byte{0xff, 0xfe}):
		detected, size = "utf16le", 2
	case bytes.HasPrefix(raw, []byte{0xfe, 0xff}):
		detected, size = "utf16be", 2
	}
	if source == "auto" {
		if detected != "" {
			return detected, size
		}
		return "utf8", 0
	}
	if source == detected {
		return source, size
	}
	return source, 0
}

// One producer owns this decoder. Readers consume an already UTF-8 text ring;
// no decoder state or raw/text offset mapping is shared between readers.
type textStreamDecoder struct {
	requested, selected string
	decoder             *encoding.Decoder
	prefix, pending     []byte
	warned, closed      bool
}

func newTextStreamDecoder(source string) (*textStreamDecoder, error) {
	normalized, err := normalizeSourceEncoding(source)
	if err != nil {
		return nil, err
	}
	return &textStreamDecoder{requested: normalized}, nil
}

func (d *textStreamDecoder) Write(raw []byte) []byte {
	if d.closed {
		d.warned = true
		return nil
	}
	return d.feed(raw, false)
}
func (d *textStreamDecoder) Flush() []byte {
	if d.closed {
		return nil
	}
	d.closed = true
	return d.feed(nil, true)
}
func (d *textStreamDecoder) Warning() bool { return d.warned }
func (d *textStreamDecoder) SourceEncoding() string {
	if d.selected != "" {
		return d.selected
	}
	return d.requested
}

func (d *textStreamDecoder) feed(raw []byte, final bool) []byte {
	if d.decoder == nil {
		first := append(d.prefix, raw...)
		if !final && len(first) < 3 {
			possible := false
			for _, bom := range [][]byte{{0xef, 0xbb, 0xbf}, {0xff, 0xfe}, {0xfe, 0xff}} {
				if len(first) < len(bom) && bytes.HasPrefix(bom, first) {
					possible = true
					break
				}
			}
			if possible {
				d.prefix = append([]byte(nil), first...)
				return nil
			}
		}
		name, skip := resolveTextBOM(first, d.requested)
		d.selected, d.decoder = name, textCodec(name).NewDecoder()
		raw = first[skip:]
		d.prefix = nil
	}
	input := raw
	if len(d.pending) > 0 {
		input = append(d.pending, raw...)
		d.pending = nil
	}
	var out []byte
	var buffer [32 << 10]byte
	for {
		nOut, nIn, err := d.decoder.Transform(buffer[:], input, final)
		part := buffer[:nOut]
		// Decoders intentionally replace malformed input. Record that display
		// warning without changing business outcome or the raw capture's state.
		if bytes.Contains(part, []byte("\ufffd")) {
			encoded, e := textCodec(d.selected).NewEncoder().Bytes(part)
			if e != nil || !bytes.Equal(encoded, input[:nIn]) {
				d.warned = true
			}
		}
		out = append(out, part...)
		input = input[nIn:]
		switch err {
		case nil:
			return out
		case transform.ErrShortDst:
			continue
		case transform.ErrShortSrc:
			d.pending = append([]byte(nil), input...)
			return out
		default:
			d.warned = true
			out = append(out, []byte("\ufffd")...)
			if len(input) == 0 {
				return out
			}
			input = input[1:]
			d.decoder.Reset()
		}
	}
}

func encodeTextInput(text, source string) ([]byte, error) {
	if !utf8.ValidString(text) {
		return nil, fmt.Errorf("text contains invalid UTF-8")
	}
	name, err := normalizeSourceEncoding(source)
	if err != nil {
		return nil, err
	}
	if name == "auto" {
		name = "utf8"
	}
	data, err := textCodec(name).NewEncoder().Bytes([]byte(text))
	if err != nil {
		return nil, fmt.Errorf("text cannot be represented as %s: %w", name, err)
	}
	return data, nil
}

// Input is an already decoded UTF-8 display chunk. Once the preview cap is
// reached it stays sealed, so later ASCII cannot fill a trimmed half-rune gap.
func appendUTF8Preview(out *strings.Builder, p []byte, limit int, truncated *bool) {
	if *truncated {
		return
	}
	room := limit - out.Len()
	if len(p) <= room {
		_, _ = out.Write(p)
		return
	}
	if room > 0 {
		end := room
		for end > 0 && end < len(p) && p[end]&0xc0 == 0x80 {
			end--
		}
		_, _ = out.Write(p[:end])
	}
	*truncated = true
}

type decodedTextFile struct {
	Text, SourceEncoding string
	BOM                  []byte
}

func decodeTextFile(raw []byte, source string) (*decodedTextFile, error) {
	name, err := normalizeSourceEncoding(source)
	if err != nil {
		return nil, err
	}
	name, skip := resolveTextBOM(raw, name)
	decoded, err := io.ReadAll(io.LimitReader(textCodec(name).NewDecoder().Reader(bytes.NewReader(raw[skip:])), maxTextViewBytes+1))
	if err != nil {
		return nil, fmt.Errorf("decode %s: %w", name, err)
	}
	if len(decoded) > maxTextViewBytes {
		return nil, fmt.Errorf("decoded text exceeds %d bytes", maxTextViewBytes)
	}
	text := string(decoded)
	if strings.ContainsRune(text, '\x00') {
		return nil, fmt.Errorf("file contains binary NUL characters")
	}
	rebuilt, err := encodeTextInput(text, name)
	if err != nil || !bytes.Equal(rebuilt, raw[skip:]) {
		return nil, fmt.Errorf("file is not losslessly decodable as %s; specify sourceEncoding or read raw bytes", name)
	}
	return &decodedTextFile{Text: text, SourceEncoding: name, BOM: append([]byte(nil), raw[:skip]...)}, nil
}

func (d *decodedTextFile) Encode(text string) ([]byte, error) {
	if len(text) > maxTextViewBytes {
		return nil, fmt.Errorf("edited text exceeds %d bytes", maxTextViewBytes)
	}
	data, err := encodeTextInput(text, d.SourceEncoding)
	if err != nil {
		return nil, err
	}
	if len(data)+len(d.BOM) > maxTextFileBytes {
		return nil, fmt.Errorf("encoded file exceeds %d bytes", maxTextFileBytes)
	}
	return append(append([]byte(nil), d.BOM...), data...), nil
}
