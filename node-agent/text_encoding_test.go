package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestTextStreamDecoderSplitCharactersAndBOM(t *testing.T) {
	text := "A中文😀\r\nZ"
	for _, source := range []string{"utf8", "utf16le", "utf16be", "gbk", "gb18030"} {
		wanted := text
		if source == "gbk" {
			wanted = "A中文\r\nZ"
		}
		raw, err := encodeTextInput(wanted, source)
		if err != nil {
			t.Fatal(err)
		}
		requests := []string{source}
		if source == "utf8" {
			raw = append([]byte{0xef, 0xbb, 0xbf}, raw...)
			requests = append(requests, "auto")
		}
		if source == "utf16le" {
			raw = append([]byte{0xff, 0xfe}, raw...)
			requests = append(requests, "auto")
		}
		if source == "utf16be" {
			raw = append([]byte{0xfe, 0xff}, raw...)
			requests = append(requests, "auto")
		}
		for _, request := range requests {
			t.Run(source+"/"+request, func(t *testing.T) {
				for split := 1; split <= len(raw); split++ {
					d, err := newTextStreamDecoder(request)
					if err != nil {
						t.Fatal(err)
					}
					var out []byte
					for at := 0; at < len(raw); at += split {
						part := d.Write(raw[at:min(at+split, len(raw))])
						if !utf8.Valid(part) {
							t.Fatal("decoder emitted partial UTF-8")
						}
						out = append(out, part...)
					}
					out = append(out, d.Flush()...)
					if string(out) != wanted || d.Warning() || d.SourceEncoding() != source {
						t.Fatalf("split %d: %q warning=%t encoding=%s", split, out, d.Warning(), d.SourceEncoding())
					}
					if len(d.Flush()) != 0 {
						t.Fatal("duplicate EOF appended output")
					}
				}
			})
		}
	}
}

func TestTextStreamDecoderInvalidAndIncompleteRemainDisplayOnly(t *testing.T) {
	d, _ := newTextStreamDecoder("utf8")
	if got := d.Write([]byte{0xe4, 0xb8}); len(got) != 0 || d.Warning() {
		t.Fatal("incomplete prefix treated as invalid before EOF")
	}
	if got := d.Flush(); !utf8.Valid(got) || !bytes.Contains(got, []byte("\ufffd")) || !d.Warning() {
		t.Fatal("EOF fragment was not safely displayed")
	}
	valid, _ := newTextStreamDecoder("utf8")
	out := append(valid.Write([]byte("real \ufffd")), valid.Flush()...)
	if string(out) != "real \ufffd" || valid.Warning() {
		t.Fatal("literal replacement character was misclassified")
	}
	if _, err := encodeTextInput("😀", "gbk"); err == nil {
		t.Fatal("unrepresentable input was silently replaced")
	}
	for _, tc := range []struct {
		source string
		raw    []byte
	}{{"utf16le", []byte{0x00, 0xd8}}, {"utf16be", []byte{0xd8}}, {"gbk", []byte{0x81}}} {
		broken, _ := newTextStreamDecoder(tc.source)
		out := append(broken.Write(tc.raw), broken.Flush()...)
		if !utf8.Valid(out) || !broken.Warning() {
			t.Fatalf("%s incomplete input not safely sealed: %x warning=%t", tc.source, out, broken.Warning())
		}
	}
}

func TestTextFilesDecodeAndPreserveSourceEncoding(t *testing.T) {
	for _, source := range []string{"utf8", "utf16le", "utf16be", "gbk", "gb18030"} {
		t.Run(source, func(t *testing.T) {
			raw, err := encodeTextInput("你好\r\nsecond\r\n", source)
			if err != nil {
				t.Fatal(err)
			}
			requested := source
			switch source {
			case "utf8":
				raw = append([]byte{0xef, 0xbb, 0xbf}, raw...)
				requested = "auto"
			case "utf16le":
				raw = append([]byte{0xff, 0xfe}, raw...)
				requested = "auto"
			case "utf16be":
				raw = append([]byte{0xfe, 0xff}, raw...)
				requested = "auto"
			}
			file := filepath.Join(t.TempDir(), "source.txt")
			if err = os.WriteFile(file, raw, 0600); err != nil {
				t.Fatal(err)
			}
			flag := true
			res, status := handleRead(reqBody{Path: &file, Text: &flag, SourceEncoding: &requested})
			if status != 200 || res["content"] != "你好\r\nsecond\r\n" || res["sourceEncoding"] != source {
				t.Fatalf("read: %d %+v", status, res)
			}
			hash := sha256.Sum256(raw)
			wantHash := hex.EncodeToString(hash[:])
			if res["sha256"] != wantHash {
				t.Fatal("hash was computed after transcoding")
			}
			edits := []editReq{{OldText: "好", NewText: "界"}}
			result, status := handleEdit(reqBody{Path: &file, SourceEncoding: &requested, Edits: &edits, ExpectedSha256: &wantHash})
			if status != 200 {
				t.Fatalf("edit: %d %+v", status, result)
			}
			doc, err := decodeTextFile(raw, requested)
			if err != nil {
				t.Fatal(err)
			}
			want, err := doc.Encode("你界\r\nsecond\r\n")
			if err != nil {
				t.Fatal(err)
			}
			actual, err := os.ReadFile(file)
			if err != nil || !bytes.Equal(actual, want) {
				t.Fatal("edit changed BOM, encoding or unedited CRLF bytes", err)
			}
		})
	}
}

func TestTextFileUnrepresentableEditLeavesOriginalUntouched(t *testing.T) {
	file := filepath.Join(t.TempDir(), "legacy.txt")
	source := "gbk"
	raw, _ := encodeTextInput("你好\r\n", source)
	if err := os.WriteFile(file, raw, 0600); err != nil {
		t.Fatal(err)
	}
	edits := []editReq{{OldText: "好", NewText: "😀"}}
	res, status := handleEdit(reqBody{Path: &file, SourceEncoding: &source, Edits: &edits})
	if status != 400 || res["errorCode"] != "text_encode_failed" {
		t.Fatalf("%d %+v", status, res)
	}
	actual, _ := os.ReadFile(file)
	if !bytes.Equal(actual, raw) {
		t.Fatal("failed encoding changed original file")
	}
}

func TestRawReadPreservesSplitUTF8Bytes(t *testing.T) {
	file := filepath.Join(t.TempDir(), "raw.txt")
	raw := []byte("中")
	if err := os.WriteFile(file, raw, 0600); err != nil {
		t.Fatal(err)
	}
	offset, limit := int64(1), int64(1)
	result, status := handleRead(reqBody{Path: &file, Offset: &offset, Limit: &limit})
	if status != 200 || result["encoding"] != "base64" {
		t.Fatalf("%d %+v", status, result)
	}
	got, err := base64.StdEncoding.DecodeString(result["content"].(string))
	if err != nil || !bytes.Equal(got, raw[1:2]) {
		t.Fatal("raw page lost bytes", err)
	}
}

func TestTextFileLimitsAndCredit(t *testing.T) {
	first, err := reserveTextFileBytes(maxTextFileBytes)
	if err != nil {
		t.Fatal(err)
	}
	if second, err := reserveTextFileBytes(maxTextFileBytes); err == nil {
		second()
		first()
		t.Fatal("parallel large file exceeded credit")
	}
	first()
	first()
	if defaultRuntimeState.textCredits.Load() != 0 {
		t.Fatal("credit was not returned exactly once")
	}
	file := filepath.Join(t.TempDir(), "large.txt")
	f, err := os.Create(file)
	if err != nil {
		t.Fatal(err)
	}
	err = f.Truncate(maxTextFileBytes + 1)
	f.Close()
	if err != nil {
		t.Fatal(err)
	}
	flag := true
	res, status := handleRead(reqBody{Path: &file, Text: &flag})
	if status != 413 || res["errorCode"] != "text_file_too_large" {
		t.Fatalf("%d %+v", status, res)
	}
	if _, err := decodeTextFile([]byte{0xff}, "auto"); err == nil {
		t.Fatal("invalid UTF-8 accepted for lossless editing")
	}
}

func TestTextWriteEncodingAndShellEnvironment(t *testing.T) {
	file := filepath.Join(t.TempDir(), "utf16.txt")
	source, content := "utf16le", "中文\r\n"
	res, status := handleWrite(reqBody{Path: &file, SourceEncoding: &source, Content: &content})
	if status != 200 {
		t.Fatalf("%d %+v", status, res)
	}
	want, _ := encodeTextInput(content, source)
	actual, _ := os.ReadFile(file)
	if !bytes.Equal(actual, want) {
		t.Fatal("write ignored target source encoding")
	}
	command := "echo test"
	env := map[string]string{"HECATOS_TEXT_TEST": "中文"}
	spec, msg, status := resolveCommand(reqBody{Command: &command, Env: &env, SourceEncoding: &source})
	if status != 0 {
		t.Fatal(status, msg)
	}
	cmd := buildCmd(spec)
	defer abandonManagedCommandPreparation(cmd)
	if spec.sourceEncoding != source || !strings.Contains(strings.Join(cmd.Env, "\n"), "HECATOS_TEXT_TEST=中文") {
		t.Fatal("shell discarded explicit env or encoding")
	}
	env = map[string]string{"BAD=KEY": "x"}
	if _, _, code := resolveCommand(reqBody{Command: &command, Env: &env}); code != 400 {
		t.Fatal("invalid environment reached process creation")
	}
}
