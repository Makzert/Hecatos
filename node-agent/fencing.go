package main

import (
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	fenceHeaderName      = "x-hecatos-fence"
	maxFenceClusterIDLen = 128
	// Matches brain-service MaxSafeInteger (2^53 - 1) and stays well within
	// SQLite signed int64 so database/sql never rejects high-bit uint64 values.
	maxSafeFenceInt int64 = 9007199254740991
)

type fenceToken struct {
	ClusterID       string
	Term            int64
	ActivationIndex int64
}

func validateFenceClusterID(clusterID string) error {
	if len(clusterID) == 0 || len(clusterID) > maxFenceClusterIDLen {
		return fmt.Errorf("clusterId length must be 1..%d", maxFenceClusterIDLen)
	}
	if !utf8.ValidString(clusterID) {
		return errors.New("clusterId must be valid UTF-8")
	}
	for i := 0; i < len(clusterID); i++ {
		b := clusterID[i]
		if b <= 0x20 || b == 0x7f || b == ':' {
			return errors.New("clusterId contains disallowed characters")
		}
	}
	for _, r := range clusterID {
		if unicode.IsSpace(r) || unicode.IsControl(r) {
			return errors.New("clusterId contains whitespace or control characters")
		}
	}
	return nil
}

func resolveFenceConfig(requireFence bool, fenceClusterID string, fenceClusterIDSet bool) (bool, string, error) {
	if fenceClusterIDSet || fenceClusterID != "" {
		if err := validateFenceClusterID(fenceClusterID); err != nil {
			return false, "", err
		}
		return true, fenceClusterID, nil
	}
	return requireFence, "", nil
}

func parseFenceToken(raw string) (fenceToken, error) {
	parts := strings.Split(raw, ":")
	if len(parts) != 3 {
		return fenceToken{}, errors.New("invalid fencing token: expected <clusterId>:<term>:<activationIndex>")
	}
	clusterID := parts[0]
	if err := validateFenceClusterID(clusterID); err != nil {
		return fenceToken{}, fmt.Errorf("invalid fencing token: %w", err)
	}
	term, err := parseFencePositiveInt(parts[1], "term")
	if err != nil {
		return fenceToken{}, err
	}
	activationIndex, err := parseFencePositiveInt(parts[2], "activationIndex")
	if err != nil {
		return fenceToken{}, err
	}
	return fenceToken{
		ClusterID:       clusterID,
		Term:            term,
		ActivationIndex: activationIndex,
	}, nil
}

func parseFencePositiveInt(raw, field string) (int64, error) {
	if len(raw) == 0 {
		return 0, fmt.Errorf("invalid fencing token: %s is required", field)
	}
	for i := 0; i < len(raw); i++ {
		if raw[i] < '0' || raw[i] > '9' {
			return 0, fmt.Errorf("invalid fencing token: %s must contain unsigned decimal ASCII digits only", field)
		}
	}
	v, err := strconv.ParseUint(raw, 10, 64)
	if err != nil || v < 1 || v > uint64(maxSafeFenceInt) {
		return 0, fmt.Errorf("invalid fencing token: %s must be in range 1..%d", field, maxSafeFenceInt)
	}
	return int64(v), nil
}

func checkAndAdvanceConfigFence(cfg *config, tok fenceToken) (stale bool, seenTerm, seenActivationIndex int64, err error) {
	if cfg != nil && cfg.journal != nil {
		return cfg.journal.checkAndAdvanceFence(tok.ClusterID, tok.Term, tok.ActivationIndex)
	}
	if cfg == nil {
		return false, tok.Term, tok.ActivationIndex, nil
	}
	cfg.fenceMu.Lock()
	defer cfg.fenceMu.Unlock()
	if cfg.fenceWatermarks == nil {
		cfg.fenceWatermarks = make(map[string]fenceToken)
	}
	if cur, ok := cfg.fenceWatermarks[tok.ClusterID]; ok {
		if tok.Term < cur.Term || (tok.Term == cur.Term && tok.ActivationIndex < cur.ActivationIndex) {
			return true, cur.Term, cur.ActivationIndex, nil
		}
		if tok.Term == cur.Term && tok.ActivationIndex == cur.ActivationIndex {
			return false, cur.Term, cur.ActivationIndex, nil
		}
	}
	cfg.fenceWatermarks[tok.ClusterID] = tok
	return false, tok.Term, tok.ActivationIndex, nil
}

// checkRequestFence enforces the monotonic x-hecatos-fence token on mutating and
// control endpoints. Callers MUST verify authentication and HTTP method (POST)
// BEFORE calling checkRequestFence so unauthenticated or invalid-method
// requests can neither probe nor advance watermarks.
func checkRequestFence(cfg *config, w http.ResponseWriter, r *http.Request) bool {
	values := r.Header.Values(fenceHeaderName)
	if len(values) == 0 {
		if cfg != nil && (cfg.requireFence || cfg.fenceClusterID != "") {
			writeJSON(w, http.StatusForbidden, map[string]any{
				"error":     "fencing token is required",
				"errorCode": "fencing_token_required",
				"retryable": false,
			})
			return false
		}
		return true
	}
	if len(values) > 1 {
		writeJSON(w, http.StatusBadRequest, map[string]any{
			"error":     "invalid fencing token: multiple x-hecatos-fence headers",
			"errorCode": "invalid_fencing_token",
			"retryable": false,
		})
		return false
	}
	tok, err := parseFenceToken(values[0])
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{
			"error":     err.Error(),
			"errorCode": "invalid_fencing_token",
			"retryable": false,
		})
		return false
	}
	if cfg != nil && cfg.fenceClusterID != "" && tok.ClusterID != cfg.fenceClusterID {
		writeJSON(w, http.StatusForbidden, map[string]any{
			"error":     "fencing token cluster mismatch",
			"errorCode": "fencing_cluster_mismatch",
			"retryable": false,
		})
		return false
	}
	stale, seenTerm, seenAct, err := checkAndAdvanceConfigFence(cfg, tok)
	if err != nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{
			"error":     "fencing watermark persistence unavailable: " + err.Error(),
			"errorCode": "command_journal_unavailable",
			"retryable": true,
		})
		return false
	}
	if stale {
		writeJSON(w, http.StatusConflict, map[string]any{
			"error":               "stale fencing token",
			"errorCode":           "fencing_token_stale",
			"retryable":           false,
			"clusterId":           tok.ClusterID,
			"seenTerm":            seenTerm,
			"seenActivationIndex": seenAct,
		})
		return false
	}
	return true
}
