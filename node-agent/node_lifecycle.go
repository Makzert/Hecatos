package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"crypto/subtle"
	"debug/buildinfo"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

const updateSignatureDomain = "hecatos-node-agent-update-v3\n"

type semverTriplet struct {
	major int
	minor int
	patch int
}

type updateWatermarkState struct {
	major    int
	minor    int
	patch    int
	buildSeq int64
}

type buildInfoOutput struct {
	Version    string `json:"version"`
	BuildSeq   string `json:"buildSeq"`
	OS         string `json:"os"`
	Arch       string `json:"arch"`
	BuildStamp string `json:"buildStamp,omitempty"`
}

type expectedUpdateBuildInfo struct {
	version  string
	buildSeq int64
}

var semverTripletRe = regexp.MustCompile(`\A(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-[A-Za-z0-9._-]+)?(?:\+[A-Za-z0-9._-]+)?\z`)

func validateBuildStamp(stamp, ver, seq string) error {
	if stamp == "" {
		return nil
	}
	parts := strings.Split(stamp, "|")
	if len(parts) != 4 || parts[0] != "hecatos-build-meta" || parts[1] != strings.TrimSpace(ver) || parts[2] != strings.TrimSpace(seq) || parts[3] != "end" {
		return fmt.Errorf("buildStamp %q does not match version=%q buildSeq=%q", stamp, ver, seq)
	}
	return nil
}

func parseSemverTriplet(raw string) (semverTriplet, error) {
	trimmed := strings.TrimSpace(raw)
	m := semverTripletRe.FindStringSubmatch(trimmed)
	if m == nil {
		return semverTriplet{}, fmt.Errorf("invalid semver %q", raw)
	}
	major, err := strconv.ParseInt(m[1], 10, 32)
	if err != nil || major < 0 {
		return semverTriplet{}, fmt.Errorf("invalid semver major %q: %w", raw, err)
	}
	minor, err := strconv.ParseInt(m[2], 10, 32)
	if err != nil || minor < 0 {
		return semverTriplet{}, fmt.Errorf("invalid semver minor %q: %w", raw, err)
	}
	patch, err := strconv.ParseInt(m[3], 10, 32)
	if err != nil || patch < 0 {
		return semverTriplet{}, fmt.Errorf("invalid semver patch %q: %w", raw, err)
	}
	return semverTriplet{major: int(major), minor: int(minor), patch: int(patch)}, nil
}

func parseBuildSeq(raw string) (int64, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return 0, errors.New("buildSeq cannot be empty")
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return 0, fmt.Errorf("invalid buildSeq %q", raw)
		}
	}
	v, err := strconv.ParseInt(s, 10, 64)
	if err != nil || v < 0 {
		return 0, fmt.Errorf("invalid buildSeq %q", raw)
	}
	return v, nil
}

func compareSemverTriplet(a, b semverTriplet) int {
	switch {
	case a.major != b.major:
		if a.major < b.major {
			return -1
		}
		return 1
	case a.minor != b.minor:
		if a.minor < b.minor {
			return -1
		}
		return 1
	case a.patch != b.patch:
		if a.patch < b.patch {
			return -1
		}
		return 1
	default:
		return 0
	}
}

func compareUpdateWatermark(a, b updateWatermarkState) int {
	if cmp := compareSemverTriplet(
		semverTriplet{major: a.major, minor: a.minor, patch: a.patch},
		semverTriplet{major: b.major, minor: b.minor, patch: b.patch},
	); cmp != 0 {
		return cmp
	}
	switch {
	case a.buildSeq < b.buildSeq:
		return -1
	case a.buildSeq > b.buildSeq:
		return 1
	default:
		return 0
	}
}

func seedConfigUpdateWatermark(cfg *config) error {
	if cfg == nil {
		return nil
	}
	runningSemver, verErr := parseSemverTriplet(version)
	runningBuildSeq, seqErr := parseBuildSeq(buildSeq)
	stampErr := validateBuildStamp(buildStamp, version, buildSeq)
	if verErr != nil || seqErr != nil || stampErr != nil {
		if len(cfg.updatePubKey) > 0 {
			if verErr != nil {
				return fmt.Errorf("invalid running version %q: %w", version, verErr)
			}
			if seqErr != nil {
				return fmt.Errorf("invalid running buildSeq %q: %w", buildSeq, seqErr)
			}
			return fmt.Errorf("invalid running buildStamp: %w", stampErr)
		}
		return nil
	}
	runningWM := updateWatermarkState{
		major:    runningSemver.major,
		minor:    runningSemver.minor,
		patch:    runningSemver.patch,
		buildSeq: runningBuildSeq,
	}
	cfg.updateWatermarkMu.Lock()
	defer cfg.updateWatermarkMu.Unlock()
	if cfg.journal != nil {
		if err := cfg.journal.advanceUpdateWatermark(runningWM.major, runningWM.minor, runningWM.patch, runningWM.buildSeq); err != nil {
			return err
		}
		persisted, err := cfg.journal.readUpdateWatermark()
		if err != nil {
			return err
		}
		if persisted != nil {
			cfg.updateWatermark = persisted
			return nil
		}
	}
	if cfg.updateWatermark == nil || compareUpdateWatermark(runningWM, *cfg.updateWatermark) > 0 {
		copyWM := runningWM
		cfg.updateWatermark = &copyWM
	}
	return nil
}

func updateSignaturePayloadV3(wantSha256, goos, goarch, targetVersion string, targetBuildSeq int64) []byte {
	return []byte(updateSignatureDomain +
		strings.ToLower(strings.TrimSpace(wantSha256)) + "\n" +
		goos + "/" + goarch + "\n" +
		strings.TrimSpace(targetVersion) + "\n" +
		strconv.FormatInt(targetBuildSeq, 10))
}

var (
	errUpdateSourceSymlink    = errors.New("update source must not be a symlink or junction")
	errUpdateSourceNotRegular = errors.New("update source is not a regular file")
	errUpdateSourceTooLarge   = errors.New("update source exceeds max size")

	currentExecutablePathFn    = currentExecutablePath
	installStagedUpdateFn      = installStagedUpdate
	verifyStagedUpdateBinaryFn = verifyStagedUpdateBinary
)

type cappedProbeBuffer struct {
	buf       bytes.Buffer
	limit     int
	truncated bool
}

func (c *cappedProbeBuffer) Write(p []byte) (int, error) {
	origLen := len(p)
	rem := c.limit - c.buf.Len()
	if rem <= 0 {
		c.truncated = true
		return origLen, nil
	}
	if len(p) > rem {
		p = p[:rem]
		c.truncated = true
	}
	_, _ = c.buf.Write(p)
	return origLen, nil
}

func minimalProbeEnv() []string {
	allowed := map[string]bool{
		"PATH":       true,
		"HOME":       true,
		"SYSTEMROOT": true,
		"WINDIR":     true,
		"TEMP":       true,
		"TMP":        true,
	}
	out := make([]string, 0, 6)
	for _, kv := range os.Environ() {
		eq := strings.IndexByte(kv, '=')
		if eq <= 0 {
			continue
		}
		if allowed[strings.ToUpper(kv[:eq])] {
			out = append(out, kv)
		}
	}
	return out
}

func verifyStagedUpdateBinary(stagePath string, expected expectedUpdateBuildInfo) error {
	info, err := buildinfo.ReadFile(stagePath)
	if err != nil {
		return fmt.Errorf("staged file is not a valid Go executable: %w", err)
	}
	if info.Path != "node-agent" {
		return fmt.Errorf("unexpected Go package path %q (want \"node-agent\")", info.Path)
	}
	var binOS, binArch string
	for _, s := range info.Settings {
		switch s.Key {
		case "GOOS":
			binOS = s.Value
		case "GOARCH":
			binArch = s.Value
		}
	}
	if binOS != runtime.GOOS || binArch != runtime.GOARCH {
		return fmt.Errorf("staged binary target %s/%s does not match running %s/%s", binOS, binArch, runtime.GOOS, runtime.GOARCH)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, stagePath, "--print-build-info")
	cmd.Env = minimalProbeEnv()
	setHiddenProbeAttrs(cmd)
	stdout := &cappedProbeBuffer{limit: 4096}
	stderr := &cappedProbeBuffer{limit: 4096}
	cmd.Stdout = stdout
	cmd.Stderr = stderr
	if err := cmd.Run(); err != nil {
		errText := strings.TrimSpace(stderr.buf.String())
		if errText != "" {
			return fmt.Errorf("staged binary --print-build-info failed (%v): %s", err, errText)
		}
		return fmt.Errorf("staged binary --print-build-info failed: %w", err)
	}
	if stdout.truncated {
		return errors.New("staged binary --print-build-info output exceeded 4096 bytes")
	}
	var got buildInfoOutput
	if err := json.Unmarshal(bytes.TrimSpace(stdout.buf.Bytes()), &got); err != nil {
		return fmt.Errorf("invalid --print-build-info JSON: %w", err)
	}
	if got.OS != runtime.GOOS || got.Arch != runtime.GOARCH {
		return fmt.Errorf("staged binary reported %s/%s, want %s/%s", got.OS, got.Arch, runtime.GOOS, runtime.GOARCH)
	}
	gotVer := strings.TrimSpace(got.Version)
	if _, err := parseSemverTriplet(gotVer); err != nil {
		return fmt.Errorf("staged binary embedded invalid semver %q: %w", got.Version, err)
	}
	if gotVer != expected.version {
		return fmt.Errorf("staged binary embedded version %q does not match signed targetVersion %q", gotVer, expected.version)
	}
	gotSeq, err := parseBuildSeq(got.BuildSeq)
	if err != nil || gotSeq < 1 {
		return fmt.Errorf("staged binary embedded invalid buildSeq %q (must be >= 1)", got.BuildSeq)
	}
	if gotSeq != expected.buildSeq {
		return fmt.Errorf("staged binary embedded buildSeq %d does not match signed targetBuildSeq %d", gotSeq, expected.buildSeq)
	}
	if err := validateBuildStamp(got.BuildStamp, gotVer, got.BuildSeq); err != nil {
		return fmt.Errorf("staged binary embedded buildStamp invalid: %w", err)
	}
	return nil
}

func decodeHexOrBase64Exact(raw string, wantBytes int, label string) ([]byte, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil, fmt.Errorf("%s cannot be empty", label)
	}
	var decoded []byte
	if len(raw) == hex.EncodedLen(wantBytes) {
		b, err := hex.DecodeString(raw)
		if err != nil {
			return nil, fmt.Errorf("invalid hex %s: %w", label, err)
		}
		decoded = b
	} else {
		var err error
		for _, enc := range []*base64.Encoding{
			base64.StdEncoding,
			base64.RawStdEncoding,
			base64.URLEncoding,
			base64.RawURLEncoding,
		} {
			if b, decErr := enc.DecodeString(raw); decErr == nil {
				decoded = b
				err = nil
				break
			} else {
				err = decErr
			}
		}
		if err != nil {
			return nil, fmt.Errorf("invalid base64 %s: %w", label, err)
		}
	}
	if len(decoded) != wantBytes {
		return nil, fmt.Errorf("invalid %s length %d, want %d bytes", label, len(decoded), wantBytes)
	}
	return decoded, nil
}

func parseEd25519PublicKey(raw string) (ed25519.PublicKey, error) {
	b, err := decodeHexOrBase64Exact(raw, ed25519.PublicKeySize, "Ed25519 public key")
	if err != nil {
		return nil, err
	}
	allZero := true
	for _, v := range b {
		if v != 0 {
			allZero = false
			break
		}
	}
	if allZero {
		return nil, errors.New("Ed25519 public key cannot be all zeros")
	}
	return ed25519.PublicKey(b), nil
}

func resolveUpdatePubKeyConfig(flagVal string, flagSet bool) (ed25519.PublicKey, error) {
	raw := strings.TrimSpace(flagVal)
	if flagSet {
		if raw == "" {
			return nil, errors.New("--update-pubkey cannot be empty")
		}
		return parseEd25519PublicKey(raw)
	}
	if raw == "" {
		raw = strings.TrimSpace(os.Getenv("HECATOS_UPDATE_PUBKEY"))
	}
	if raw == "" {
		return nil, nil
	}
	return parseEd25519PublicKey(raw)
}

func samePathOrFile(a, b string) bool {
	if a == "" || b == "" {
		return false
	}
	absA, errA := filepath.Abs(a)
	absB, errB := filepath.Abs(b)
	if errA == nil && errB == nil {
		cleanA := filepath.Clean(absA)
		cleanB := filepath.Clean(absB)
		if cleanA == cleanB || (runtime.GOOS == "windows" && strings.EqualFold(cleanA, cleanB)) {
			return true
		}
	}
	evalA, errEA := filepath.EvalSymlinks(a)
	evalB, errEB := filepath.EvalSymlinks(b)
	if errEA == nil && errEB == nil {
		if evalA == evalB || (runtime.GOOS == "windows" && strings.EqualFold(evalA, evalB)) {
			return true
		}
	}
	stA, errSA := os.Stat(a)
	stB, errSB := os.Stat(b)
	if errSA == nil && errSB == nil && os.SameFile(stA, stB) {
		return true
	}
	return false
}

// Capture the executable identity before serving requests. Hashing the path
// after /update could report a replacement binary that this process never ran.
var runningInstanceID = randHex(16)
var runningBinarySHA256 string
var runningBinaryIdentityOnce sync.Once

func initializeRunningBinaryIdentity() {
	runningBinaryIdentityOnce.Do(func() {
		path, err := os.Executable()
		if err != nil {
			return
		}
		hash, err := sha256File(path)
		if err != nil {
			return
		}
		runningBinarySHA256 = hash
	})
}

func handleHealth(cfg *config, started time.Time) map[string]any {
	initializeRunningBinaryIdentity()
	mode := "open"
	count := 0
	if cfg.allowlist != nil {
		mode = "allowlist"
		count = len(cfg.allowlist)
	}
	hostname, _ := os.Hostname()
	exe, _ := os.Executable()
	capabilities := []string{
		"atomic-write-v1", "write-conflict-v1", "read-hash-v1", "acl-preserve-v1",
		"fs-stat-hash-v1", "transfer-v2", "transfer-random-read-v1", "transfer-random-write-v1",
		"transfer-resume-v1", "transfer-expiry-v1", "media-ticket-v1", "media-stream-v1",
		"idempotency-class-v1",
		"exec-argv-v1", "job-cancel-v1", "update-observation-v1",
		"text-encoding-v1", "bg-io-v1", "exec-session-stdin-v1", "read-lines-grep-v1", "read-completeness-v1", "grep-pagination-v1", "mutation-queue-v1", "fencing-token-v1",
	}
	if detectPwshStandardSupport() {
		capabilities = append(capabilities, "pwsh-v1")
	}
	if cfg.journal != nil {
		capabilities = append(capabilities, "command-journal-v1", "persistent-results-v1", "result-grep-v1", "journal-epoch-v1")
	}
	if xattrsSupported() {
		capabilities = append(capabilities, xattrCapability())
	}
	if cfg != nil && len(cfg.updatePubKey) > 0 {
		capabilities = append(capabilities, "update-signature-v3")
	}
	var mq *mutationQueue
	if cfg != nil {
		mq = cfg.mutationQueue
	}
	runningBgCount, runningBgJobs := runningBgJobsSummary(mq)
	currentBuildSeq := int64(0)
	if seq, err := parseBuildSeq(buildSeq); err == nil {
		currentBuildSeq = seq
	}
	return map[string]any{
		"ok":             true,
		"version":        version,
		"buildSeq":       currentBuildSeq,
		"instanceId":     runningInstanceID,
		"binarySha256":   runningBinarySHA256,
		"journalEpoch":   journalEpoch(cfg),
		"capabilities":   capabilities,
		"hostname":       hostname,
		"os":             runtime.GOOS,
		"arch":           runtime.GOARCH,
		"exe":            exe,
		"uptime":         time.Since(started).Seconds(),
		"mode":           mode,
		"allowlistCount": count,
		"addresses":      mediaAdvertisedAddresses(cfg),
		"mutationLane":   mq.Snapshot(),
		"runningBgCount": runningBgCount,
		"runningBgJobs":  runningBgJobs,
	}
}

type updateResult struct {
	OK      bool   `json:"ok"`
	Version string `json:"version"`
	Error   string `json:"error,omitempty"`
}

func stageAndInstallUpdate(origPath, wantSha256 string) (int, error) {
	return stageAndInstallUpdateWithMeta(origPath, wantSha256, nil)
}

func stageAndInstallUpdateWithMeta(origPath, wantSha256 string, expectedMeta *expectedUpdateBuildInfo) (int, error) {
	self, err := currentExecutablePathFn()
	if err != nil {
		return http.StatusInternalServerError, fmt.Errorf("resolve executable path: %w", err)
	}
	srcFile, _, err := openUpdateSourceNoFollow(origPath)
	if err != nil {
		switch {
		case errors.Is(err, errUpdateSourceSymlink):
			return http.StatusForbidden, err
		case errors.Is(err, errUpdateSourceNotRegular), errors.Is(err, errUpdateSourceTooLarge):
			return http.StatusBadRequest, err
		default:
			return http.StatusInternalServerError, fmt.Errorf("cannot read update file: %w", err)
		}
	}
	srcClosed := false
	defer func() {
		if !srcClosed {
			_ = srcFile.Close()
		}
	}()

	stagePattern := ".node-agent.stage-*"
	if runtime.GOOS == "windows" {
		stagePattern = ".node-agent.stage-*.exe"
	}
	stageFile, err := os.CreateTemp(filepath.Dir(self), stagePattern)
	if err != nil {
		return http.StatusInternalServerError, fmt.Errorf("create update staging file: %w", err)
	}
	stagePath := stageFile.Name()
	stageClosed := false
	cleanupStage := true
	defer func() {
		// Always close stageFile before removing stagePath so Windows does not
		// fail with a sharing violation.
		if !stageClosed {
			_ = stageFile.Close()
		}
		if cleanupStage {
			_ = os.Remove(stagePath)
		}
	}()

	h := sha256.New()
	n, copyErr := io.Copy(io.MultiWriter(h, stageFile), io.LimitReader(srcFile, maxTransferBytes+1))
	_ = srcFile.Close()
	srcClosed = true
	if copyErr != nil {
		return http.StatusInternalServerError, fmt.Errorf("stage update file: %w", copyErr)
	}
	if n == 0 {
		return http.StatusBadRequest, errors.New("update file is empty")
	}
	if n > maxTransferBytes {
		return http.StatusBadRequest, fmt.Errorf("%w (%d bytes)", errUpdateSourceTooLarge, maxTransferBytes)
	}
	if wantSha256 != "" {
		got := hex.EncodeToString(h.Sum(nil))
		if subtle.ConstantTimeCompare([]byte(got), []byte(wantSha256)) != 1 {
			return http.StatusUnprocessableEntity, errors.New("sha256 mismatch — update file is corrupt or not the expected build")
		}
	}
	if err := stageFile.Sync(); err != nil {
		return http.StatusInternalServerError, fmt.Errorf("sync staging file: %w", err)
	}
	if err := setStageFileMode(stageFile); err != nil {
		return http.StatusInternalServerError, fmt.Errorf("chmod staging file: %w", err)
	}
	if err := stageFile.Close(); err != nil {
		stageClosed = true
		return http.StatusInternalServerError, fmt.Errorf("close staging file: %w", err)
	}
	stageClosed = true

	if expectedMeta != nil {
		if err := verifyStagedUpdateBinaryFn(stagePath, *expectedMeta); err != nil {
			return http.StatusUnprocessableEntity, fmt.Errorf("staged binary build metadata mismatch: %w", err)
		}
	}

	if err := installStagedUpdateFn(self, stagePath, origPath); err != nil {
		return http.StatusInternalServerError, fmt.Errorf("install failed: %w", err)
	}
	cleanupStage = false
	return http.StatusOK, nil
}

func installUpdate(tmpPath string) error {
	_, err := stageAndInstallUpdate(tmpPath, "")
	return err
}

// handleUpdateWithConfig installs a new agent binary from a local path (uploaded
// by the control plane). When --update-pubkey / HECATOS_UPDATE_PUBKEY is configured,
// targetVersion and targetBuildSeq are validated, the Ed25519 signature over
// "hecatos-node-agent-update-v3\n<sha256>\n<os>/<arch>\n<targetVersion>\n<targetBuildSeq>"
// is verified before opening path or creating staging files, and the monotonic
// update watermark (running vs SQLite update_watermarks) rejects downgrades and
// replays before staging; path is then opened once without following symlinks,
// streamed to a private staging file while hashing, swapped, and the watermark
// is advanced only after install succeeds.
func handleUpdateWithConfig(cfg *config, b reqBody) (updateResult, int) {
	if cfg != nil && (cfg.allowlist != nil || hasSandboxRoots(cfg)) {
		return updateResult{Error: "update is not permitted when --allowlist or --root is configured"}, http.StatusForbidden
	}
	path := ""
	if b.Path != nil {
		path = strings.TrimSpace(*b.Path)
	}
	if path == "" {
		return updateResult{Error: "path is required"}, http.StatusBadRequest
	}
	want := ""
	if b.Sha256 != nil {
		want = strings.ToLower(strings.TrimSpace(*b.Sha256))
	}
	if !isHex64(want) {
		return updateResult{Error: "sha256 must be a 64-char hex string"}, http.StatusBadRequest
	}
	if cfg != nil && len(cfg.updatePubKey) > 0 {
		if len(cfg.updatePubKey) != ed25519.PublicKeySize {
			return updateResult{Error: "invalid configured update public key"}, http.StatusInternalServerError
		}
		targetVer := ""
		if b.TargetVersion != nil {
			targetVer = strings.TrimSpace(*b.TargetVersion)
		}
		if targetVer == "" {
			return updateResult{Error: "targetVersion is required when update signature verification is enabled"}, http.StatusBadRequest
		}
		targetSemver, err := parseSemverTriplet(targetVer)
		if err != nil {
			return updateResult{Error: "invalid targetVersion"}, http.StatusBadRequest
		}
		if b.TargetBuildSeq == nil || *b.TargetBuildSeq < 1 {
			return updateResult{Error: "targetBuildSeq must be a positive integer when update signature verification is enabled"}, http.StatusBadRequest
		}
		targetBuildSeq := *b.TargetBuildSeq
		currentSemver, err := parseSemverTriplet(version)
		if err != nil {
			return updateResult{Error: "invalid running agent version for anti-downgrade check"}, http.StatusInternalServerError
		}
		currentBuildSeq, err := parseBuildSeq(buildSeq)
		if err != nil {
			return updateResult{Error: "invalid running agent buildSeq for anti-downgrade check"}, http.StatusInternalServerError
		}
		sigStr := ""
		if b.Signature != nil {
			sigStr = strings.TrimSpace(*b.Signature)
		}
		if sigStr == "" {
			return updateResult{Error: "update signature is required"}, http.StatusForbidden
		}
		sigBytes, err := decodeHexOrBase64Exact(sigStr, ed25519.SignatureSize, "update signature")
		if err != nil {
			return updateResult{Error: "invalid update signature encoding"}, http.StatusBadRequest
		}
		payload := updateSignaturePayloadV3(want, runtime.GOOS, runtime.GOARCH, targetVer, targetBuildSeq)
		if !ed25519.Verify(cfg.updatePubKey, payload, sigBytes) {
			return updateResult{Error: "invalid update signature"}, http.StatusForbidden
		}

		targetWM := updateWatermarkState{
			major:    targetSemver.major,
			minor:    targetSemver.minor,
			patch:    targetSemver.patch,
			buildSeq: targetBuildSeq,
		}
		runningWM := updateWatermarkState{
			major:    currentSemver.major,
			minor:    currentSemver.minor,
			patch:    currentSemver.patch,
			buildSeq: currentBuildSeq,
		}

		cfg.updateWatermarkMu.Lock()
		defer cfg.updateWatermarkMu.Unlock()

		hwm := runningWM
		if cfg.journal != nil {
			persisted, err := cfg.journal.readUpdateWatermark()
			if err != nil {
				return updateResult{Error: "failed to read update watermark: " + err.Error()}, http.StatusInternalServerError
			}
			if persisted != nil && compareUpdateWatermark(*persisted, hwm) > 0 {
				hwm = *persisted
			}
		}
		if cfg.updateWatermark != nil && compareUpdateWatermark(*cfg.updateWatermark, hwm) > 0 {
			hwm = *cfg.updateWatermark
		}

		cmp := compareUpdateWatermark(targetWM, hwm)
		if cmp < 0 || (cmp == 0 && hwm.buildSeq > 0) {
			return updateResult{Error: "update downgrade or replay rejected"}, http.StatusForbidden
		}

		status, err := stageAndInstallUpdateWithMeta(path, want, &expectedUpdateBuildInfo{
			version:  targetVer,
			buildSeq: targetBuildSeq,
		})
		if err != nil {
			return updateResult{Error: err.Error()}, status
		}
		// Advance only in-memory watermark in the retiring process; SQLite persistence
		// happens in seedConfigUpdateWatermark once the replacement binary actually boots
		// (avoiding premature watermark burn if Windows async swap fails).
		copyWM := targetWM
		cfg.updateWatermark = &copyWM
		return updateResult{OK: true, Version: version}, http.StatusOK
	}
	status, err := stageAndInstallUpdate(path, want)
	if err != nil {
		return updateResult{Error: err.Error()}, status
	}
	return updateResult{OK: true, Version: version}, http.StatusOK
}
