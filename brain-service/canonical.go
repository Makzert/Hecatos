package brainservice

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"strconv"
	"strings"
)

// Pure stdlib Go implementation of the UTF-8 canonical JSON contract shared
// with TS serializeCanonicalJson() / stageHash(): object keys are sorted by
// UTF-8 bytes via encoding/json (SetEscapeHTML(false)), -0 and non-finite
// numbers are rejected, positive underflow normalizes to 0, and lone UTF-16
// surrogates normalize to literal UTF-8 U+FFFD.

const maxCanonicalDepth = 1024

func checkJSONDepth(raw []byte, maxDepth int) error {
	depth := 0
	inString := false
	escaped := false
	for _, c := range raw {
		if inString {
			if escaped {
				escaped = false
				continue
			}
			if c == '\\' {
				escaped = true
			} else if c == '"' {
				inString = false
			}
			continue
		}
		switch c {
		case '"':
			inString = true
		case '{', '[':
			depth++
			if depth > maxDepth {
				return errors.New("maximum JSON nesting depth exceeded")
			}
		case '}', ']':
			if depth > 0 {
				depth--
			}
		}
	}
	return nil
}

func normalizeCanonicalValue(v any) (any, error) {
	switch x := v.(type) {
	case nil, bool, string:
		return x, nil
	case json.Number:
		f, err := strconv.ParseFloat(string(x), 64)
		if err != nil {
			if errors.Is(err, strconv.ErrRange) && f == 0 && !math.Signbit(f) {
				// Positive underflow (e.g. 1e-400) normalizes to +0 to match JS JSON.parse.
				return float64(0), nil
			}
			return nil, errors.New("non-JSON number")
		}
		if math.IsNaN(f) || math.IsInf(f, 0) || (f == 0 && math.Signbit(f)) {
			return nil, errors.New("non-JSON number")
		}
		return f, nil
	case []any:
		for i, elem := range x {
			norm, err := normalizeCanonicalValue(elem)
			if err != nil {
				return nil, err
			}
			x[i] = norm
		}
		return x, nil
	case map[string]any:
		for k, val := range x {
			norm, err := normalizeCanonicalValue(val)
			if err != nil {
				return nil, err
			}
			x[k] = norm
		}
		return x, nil
	default:
		return nil, errors.New("non-JSON value")
	}
}

func canonicalJSON(raw []byte, omitHash bool) ([]byte, error) {
	if err := checkJSONDepth(raw, maxCanonicalDepth); err != nil {
		return nil, conflict("invalid JSON: %v", err)
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var v any
	if err := dec.Decode(&v); err != nil {
		return nil, conflict("invalid JSON: %v", err)
	}
	if _, err := dec.Token(); err != io.EOF {
		return nil, conflict("invalid JSON: trailing data after JSON value")
	}
	if omitHash {
		if v == nil {
			return nil, conflict("noncanonical stage: cannot omit contentHash on null")
		}
		if m, ok := v.(map[string]any); ok {
			delete(m, "contentHash")
		}
	}
	norm, err := normalizeCanonicalValue(v)
	if err != nil {
		return nil, conflict("noncanonical stage: %v", err)
	}
	out, err := marshalJSON(norm)
	if err != nil {
		return nil, conflict("noncanonical stage: %v", err)
	}
	return out, nil
}

// queueMessageText extracts the user message text from raw content JSON using
// lenient stdlib decoding (invalid numbers in unrelated fields are skipped) and
// normalizes lone UTF-16 surrogates to U+FFFD.
func queueMessageText(raw json.RawMessage) json.RawMessage {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return json.RawMessage(`""`)
	}
	switch trimmed[0] {
	case '"':
		var s string
		if err := json.Unmarshal(trimmed, &s); err != nil {
			return json.RawMessage(`""`)
		}
		b, err := marshalJSON(s)
		if err != nil {
			return json.RawMessage(`""`)
		}
		return b
	case '[':
		var elems []json.RawMessage
		if err := json.Unmarshal(trimmed, &elems); err != nil {
			return json.RawMessage(`""`)
		}
		var out strings.Builder
		first := true
		for _, elem := range elems {
			var part struct {
				Type string          `json:"type"`
				Text json.RawMessage `json:"text"`
			}
			if err := json.Unmarshal(elem, &part); err != nil || part.Type != "text" {
				continue
			}
			textRaw := bytes.TrimSpace(part.Text)
			if len(textRaw) == 0 || textRaw[0] != '"' {
				continue
			}
			var text string
			if err := json.Unmarshal(textRaw, &text); err != nil {
				continue
			}
			if !first {
				out.WriteByte('\n')
			}
			first = false
			out.WriteString(text)
		}
		b, err := marshalJSON(out.String())
		if err != nil {
			return json.RawMessage(`""`)
		}
		return b
	default:
		return json.RawMessage(`""`)
	}
}

func marshalJSON(v any) ([]byte, error) {
	var b bytes.Buffer
	e := json.NewEncoder(&b)
	e.SetEscapeHTML(false)
	if err := e.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(b.Bytes(), []byte{'\n'}), nil
}

func StageHash(s Stage) (string, error) {
	raw, err := marshalJSON(s)
	if err != nil {
		return "", err
	}
	b, err := canonicalJSON(raw, true)
	if err != nil {
		return "", err
	}
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:]), nil
}

func normalizeStage(s Stage) (Stage, error) {
	b, err := marshalJSON(s)
	if err != nil {
		return Stage{}, err
	}
	b, err = canonicalJSON(b, false)
	if err != nil {
		return Stage{}, err
	}
	var out Stage
	if err = json.Unmarshal(b, &out); err != nil {
		return Stage{}, err
	}
	return out, nil
}

func cloneJSON[T any](v T) T {
	b, err := marshalJSON(v)
	if err != nil {
		panic(fmt.Sprintf("invalid internal JSON: %v", err))
	}
	var out T
	if err = json.Unmarshal(b, &out); err != nil {
		panic(err)
	}
	return out
}
