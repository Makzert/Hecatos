package brainservice

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"math"
	"os/exec"
	"strings"
	"testing"
)

func TestCanonicalUTF8KeyOrder(t *testing.T) {
	// Standard UTF-8 byte order (matching Go encoding/json and TS serializeCanonicalJson):
	// "0" < "01" < "10" < "2" < "4294967294" < "4294967295" < "a" < "\uff00" (0xEF 0xBC 0x80) < "\ufffd" (from \ud800, 0xEF 0xBF 0xBD) < "😀" (0xF0 0x9F 0x98 0x80).
	input := `{"\uff00":1,"😀":2,"4294967295":3,"4294967294":4,"10":5,"2":6,"0":7,"01":8,"a":9,"\ud800":10}`
	got, err := canonicalJSON([]byte(input), false)
	if err != nil {
		t.Fatal(err)
	}
	want := "{\"0\":7,\"01\":8,\"10\":5,\"2\":6,\"4294967294\":4,\"4294967295\":3,\"a\":9,\"\uff00\":1,\"\ufffd\":10,\"😀\":2}"
	if string(got) != want {
		t.Fatalf("key order mismatch:\ngot:  %s\nwant: %s", got, want)
	}
}

func TestCanonicalStringsAndSurrogates(t *testing.T) {
	cases := []struct {
		name string
		in   string
		want string
	}{
		{"lone_high", `"\ud800"`, "\"\ufffd\""},
		{"lone_low", `"\udc00"`, "\"\ufffd\""},
		{"reversed_surrogates", `"\udc00\ud800"`, "\"\ufffd\ufffd\""},
		{"valid_surrogate_pair", `"\ud83d\ude00"`, `"😀"`},
		{"high_then_valid_pair", `"\ud800\ud83d\ude00"`, "\"\ufffd😀\""},
		{"valid_pair_then_low", `"\ud83d\ude00\udc00"`, "\"😀\ufffd\""},
		{"html_and_line_separators", `"<>& \u2028 \u2029"`, `"<>& \u2028 \u2029"`},
		{"control_chars", `"\u0000\u0007\b\t\n\u000b\f\r\u001f\u007f"`, "\"\\u0000\\u0007\\b\\t\\n\\u000b\\f\\r\\u001f\x7f\""},
		{"slash_unescaped", `"a\/b"`, `"a/b"`},
		{"uppercase_hex_normalized_lowercase", `"\uD800\u000A\u001F"`, "\"\ufffd\\n\\u001f\""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := canonicalJSON([]byte(tc.in), false)
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if string(got) != tc.want {
				t.Fatalf("got %q, want %q", string(got), tc.want)
			}
		})
	}
}

func TestCanonicalNumbers(t *testing.T) {
	valid := []struct {
		in   string
		want string
	}{
		{"0", "0"},
		{"0.0", "0"},
		{"0e0", "0"},
		{"1e-400", "0"},
		{"1e-325", "0"},
		{"5e-324", "5e-324"},
		{"-5e-324", "-5e-324"},
		{"1e-7", "1e-7"},
		{"-1e-7", "-1e-7"},
		{"1.23e-7", "1.23e-7"},
		{"1e-6", "0.000001"},
		{"-1e-6", "-0.000001"},
		{"0.5", "0.5"},
		{"1", "1"},
		{"100", "100"},
		{"1e20", "100000000000000000000"},
		{"1e21", "1e+21"},
		{"-1e21", "-1e+21"},
		{"1.23e21", "1.23e+21"},
		{"1.2345678901234567", "1.2345678901234567"},
		{"9007199254740991", "9007199254740991"},
		{"1.7976931348623157e+308", "1.7976931348623157e+308"},
	}
	for _, tc := range valid {
		got, err := canonicalJSON([]byte(tc.in), false)
		if err != nil {
			t.Fatalf("number %s failed: %v", tc.in, err)
		}
		if string(got) != tc.want {
			t.Fatalf("number %s: got %s, want %s", tc.in, got, tc.want)
		}
	}

	rejected := []string{
		"-0",
		"-0.0",
		"-0e0",
		"-1e-400",
		"-1e-325",
		"1e400",
		"-1e400",
		"1e309",
		"-1e309",
	}
	for _, bad := range rejected {
		if got, err := canonicalJSON([]byte(bad), false); err == nil {
			t.Fatalf("number %s should have been rejected, got %s", bad, got)
		}
	}
}

func TestCanonicalDuplicateKeysLastWins(t *testing.T) {
	// Duplicate ASCII and normalized lone-surrogate keys follow last-wins semantics.
	in := `{"b":1,"a":2,"b":3,"\ud800":4,"\ud801":5,"\ud800":6}`
	got, err := canonicalJSON([]byte(in), false)
	if err != nil {
		t.Fatal(err)
	}
	want := "{\"a\":2,\"b\":3,\"\ufffd\":6}"
	if string(got) != want {
		t.Fatalf("got %s, want %s", got, want)
	}
}

func TestCanonicalDepthLimitAndSyntaxErrors(t *testing.T) {
	// Depth 1024 allowed, 1025 rejected.
	okArr := strings.Repeat("[", maxCanonicalDepth) + strings.Repeat("]", maxCanonicalDepth)
	if _, err := canonicalJSON([]byte(okArr), false); err != nil {
		t.Fatalf("depth %d array unexpectedly rejected: %v", maxCanonicalDepth, err)
	}
	tooDeepArr := strings.Repeat("[", maxCanonicalDepth+1) + strings.Repeat("]", maxCanonicalDepth+1)
	if _, err := canonicalJSON([]byte(tooDeepArr), false); err == nil {
		t.Fatalf("depth %d array should be rejected", maxCanonicalDepth+1)
	}
	okObj := strings.Repeat(`{"a":`, maxCanonicalDepth) + "1" + strings.Repeat("}", maxCanonicalDepth)
	if _, err := canonicalJSON([]byte(okObj), false); err != nil {
		t.Fatalf("depth %d object unexpectedly rejected: %v", maxCanonicalDepth, err)
	}
	tooDeepObj := strings.Repeat(`{"a":`, maxCanonicalDepth+1) + "1" + strings.Repeat("}", maxCanonicalDepth+1)
	if _, err := canonicalJSON([]byte(tooDeepObj), false); err == nil {
		t.Fatalf("depth %d object should be rejected", maxCanonicalDepth+1)
	}
	// String-aware depth check: brackets/braces inside string literals (including \" and \\\" escapes) must NOT count as nesting.
	deepString := `{"text":"prefix \"` + strings.Repeat("[", maxCanonicalDepth+1) + `\\\"` + strings.Repeat("{", maxCanonicalDepth+1) + `\\"}`
	if _, err := canonicalJSON([]byte(deepString), false); err != nil {
		t.Fatalf("string with %d '[' chars was falsely rejected by checkJSONDepth: %v", maxCanonicalDepth+1, err)
	}

	malformed := []string{
		"",
		"   ",
		`{"a":1} trailing`,
		`[1,]`,
		`{"a":1,}`,
		`01`,
		`-`,
		`1.`,
		`1e`,
		`1e+`,
		`"\x20"`,
		`"\u123"`,
		`"\u123g"`,
		"\"raw\nnewline\"",
		`tru`,
		`fals`,
		`nul`,
		`NaN`,
		`Infinity`,
	}
	for _, bad := range malformed {
		if _, err := canonicalJSON([]byte(bad), false); err == nil {
			t.Fatalf("malformed JSON %q should be rejected", bad)
		}
	}
}

func TestQueueMessageTextLenient(t *testing.T) {
	// Unrelated fields with -0 and 1e400 must NOT cause queueMessageText to fail.
	rawContent := json.RawMessage(`[
		{"type":"image","x":-0,"y":1e400},
		{"type":"text","text":"first","meta":-1e-400},
		{"type":"text","text":123},
		{"type":"text","text":"\ud800-\ud83d\ude00"}
	]`)
	got := queueMessageText(rawContent)
	want := "\"first\\n\ufffd-😀\""
	if string(got) != want {
		t.Fatalf("queueMessageText got %s, want %s", got, want)
	}
	if got := queueMessageText(json.RawMessage(`"hello\ud800"`)); string(got) != "\"hello\ufffd\"" {
		t.Fatalf("string content got %s", got)
	}
	if got := queueMessageText(json.RawMessage(`{"not":"array-or-string"}`)); string(got) != `""` {
		t.Fatalf("object content got %s", got)
	}
	if got := queueMessageText(json.RawMessage(`not json`)); string(got) != `""` {
		t.Fatalf("invalid json got %s", got)
	}
	if got := queueMessageText(nil); string(got) != `""` {
		t.Fatalf("nil content got %s", got)
	}
}

func TestCanonicalOmitHash(t *testing.T) {
	// Root contentHash omitted even if it contains -0; nested contentHash preserved.
	in := `{"contentHash":-0,"payload":{"contentHash":"keep","b":1,"a":2}}`
	got, err := canonicalJSON([]byte(in), true)
	if err != nil {
		t.Fatal(err)
	}
	want := `{"payload":{"a":2,"b":1,"contentHash":"keep"}}`
	if string(got) != want {
		t.Fatalf("got %s, want %s", got, want)
	}
	if _, err := canonicalJSON([]byte("null"), true); err == nil {
		t.Fatal("expected omitHash=true on null to be rejected")
	}
}

func TestCanonicalCrossLanguageMatchesNodeJS(t *testing.T) {
	nodeBin, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node binary not available on PATH")
	}

	// Representative corpus covering UTF-8 key order, lone surrogates, floats, and escapes.
	corpus := []string{
		`{"\uff00":1,"😀":2,"4294967295":3,"4294967294":4,"10":5,"2":6,"0":7,"01":8,"a":9,"\ud800":10}`,
		`{"dup":1,"dup":2,"\ud800":"a","\ud801":"b"}`,
		`[0,1e-400,5e-324,1e-308,1e-7,1e-6,0.1,0.2,0.3,1,1e20,1e21,1.2345678901234567,9007199254740991,9007199254740992,-1e-7,-1e-6,-1e20,-1e21,1.7976931348623157e+308,2.2250738585072014e-308,2.225073858507201e-308]`,
		`{"s":"\ud800","s2":"\udc00","rev":"\udc00\ud800","pair":"\ud83d\ude00","mixed":"\ud800\ud83d\ude00\udc00","ctrl":"\u0000\b\t\n\f\r\u001f\u007f","sep":"<>&\u2028\u2029"}`,
		`{"schemaVersion":1,"stageId":"x","sessionId":"s","branchId":"main","kind":"user_message","contentHash":"ignored","payload":{"z":[1e-7,1e20,1e21,1e-400],"2":"a","10":"b","01":"c"}}`,
	}

	// Add IEEE-754 tie-breaking & power-of-two boundary floats.
	specialFloats := []float64{
		math.SmallestNonzeroFloat64,
		math.SmallestNonzeroFloat64 * 2,
		math.SmallestNonzeroFloat64 * 3,
		math.MaxFloat64,
		-math.MaxFloat64,
		1.0 / 3.0,
		0.1 + 0.2,
		1e-7 * 9.999999999999999,
		1e-6 * 0.9999999999999999,
		1e20 * 9.999999999999998,
		1e21 * 0.9999999999999999,
		math.Pow(2, -1022),
		math.Pow(2, -1074),
		math.Pow(2, 53) - 1,
		math.Pow(2, 53) + 2,
		math.Pow(2, 64),
	}
	floatBytes, err := marshalJSON(specialFloats)
	if err != nil {
		t.Fatal(err)
	}
	corpus = append(corpus, string(floatBytes))

	// Execute UTF-8 serializeCanonicalJson in Node.js (exact logic from control-plane/brain/stage-store.ts).
	script := `
const fs = require('fs');
const crypto = require('crypto');
const items = JSON.parse(fs.readFileSync(0, 'utf8'));
function serializeCanonicalJson(v) {
  if (v === null) return 'null';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'string') {
    return JSON.stringify(v.toWellFormed())
      .replace(/\u2028/g, '\\u2028')
      .replace(/\u2029/g, '\\u2029');
  }
  if (typeof v === 'number') {
    if (!Number.isFinite(v) || Object.is(v, -0)) throw new Error('non-JSON number');
    return JSON.stringify(v);
  }
  if (Array.isArray(v)) return '[' + v.map(serializeCanonicalJson).join(',') + ']';
  const normalized = new Map();
  for (const k of Object.keys(v)) {
    normalized.set(k.toWellFormed(), v[k]);
  }
  const keys = [...normalized.keys()].sort((a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')));
  return '{' + keys.map((k) => serializeCanonicalJson(k) + ':' + serializeCanonicalJson(normalized.get(k))).join(',') + '}';
}
const out = items.map(({ raw, omitHash }) => {
  const parsed = JSON.parse(raw);
  if (omitHash && parsed && typeof parsed === 'object') delete parsed.contentHash;
  const s = serializeCanonicalJson(parsed);
  const hash = crypto.createHash('sha256').update(s).digest('hex');
  return { canonical: s, hash };
});
process.stdout.write(JSON.stringify(out));
`
	type itemReq struct {
		Raw      string `json:"raw"`
		OmitHash bool   `json:"omitHash"`
	}
	reqs := make([]itemReq, 0, len(corpus)*2)
	for _, rawStr := range corpus {
		reqs = append(reqs, itemReq{Raw: rawStr, OmitHash: false})
		if strings.HasPrefix(rawStr, "{") {
			reqs = append(reqs, itemReq{Raw: rawStr, OmitHash: true})
		}
	}
	stdinBytes, err := json.Marshal(reqs)
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(nodeBin, "-e", script)
	cmd.Stdin = bytes.NewReader(stdinBytes)
	outBytes, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("node execution failed: %v\noutput: %s", err, outBytes)
	}
	var nodeResults []struct {
		Canonical string `json:"canonical"`
		Hash      string `json:"hash"`
	}
	if err := json.Unmarshal(outBytes, &nodeResults); err != nil {
		t.Fatalf("decode node output: %v\nraw: %s", err, outBytes)
	}
	if len(nodeResults) != len(reqs) {
		t.Fatalf("result count mismatch: %d vs %d", len(nodeResults), len(reqs))
	}
	for i, req := range reqs {
		gotBytes, err := canonicalJSON([]byte(req.Raw), req.OmitHash)
		if err != nil {
			t.Fatalf("case %d (omitHash=%v) Go error: %v", i, req.OmitHash, err)
		}
		sum := sha256.Sum256(gotBytes)
		gotHash := hex.EncodeToString(sum[:])
		if string(gotBytes) != nodeResults[i].Canonical || gotHash != nodeResults[i].Hash {
			t.Fatalf("case %d (omitHash=%v) mismatch:\nGo:   %s (%s)\nNode: %s (%s)",
				i, req.OmitHash, gotBytes, gotHash, nodeResults[i].Canonical, nodeResults[i].Hash)
		}
	}
}
