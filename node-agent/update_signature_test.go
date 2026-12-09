package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"
)

func signUpdatePayloadV3(priv ed25519.PrivateKey, shaHex, goos, goarch, targetVersion string, targetBuildSeq int64) []byte {
	return ed25519.Sign(priv, updateSignaturePayloadV3(shaHex, goos, goarch, targetVersion, targetBuildSeq))
}

func stageDirCount(t *testing.T, dir string) int {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	count := 0
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), ".node-agent.stage-") {
			count++
		}
	}
	return count
}

func TestUpdatePubKeyParsingAndCLIFailFast(t *testing.T) {
	pub, _, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	validHex := hex.EncodeToString(pub)
	validUpperHex := strings.ToUpper(validHex)
	validStdB64 := base64.StdEncoding.EncodeToString(pub)
	validRawStdB64 := base64.RawStdEncoding.EncodeToString(pub)
	validURLB64 := base64.URLEncoding.EncodeToString(pub)
	validRawURLB64 := base64.RawURLEncoding.EncodeToString(pub)

	for _, raw := range []string{validHex, validUpperHex, validStdB64, validRawStdB64, validURLB64, validRawURLB64} {
		parsed, err := resolveUpdatePubKeyConfig(raw, true)
		if err != nil {
			t.Fatalf("resolveUpdatePubKeyConfig(%q) failed: %v", raw, err)
		}
		if !slices.Equal(parsed, pub) {
			t.Fatalf("parsed key mismatch for %q", raw)
		}
	}

	// Unconfigured flag and unset env returns nil (backwards compatibility).
	t.Setenv("HECATOS_UPDATE_PUBKEY", "")
	if parsed, err := resolveUpdatePubKeyConfig("", false); err != nil || parsed != nil {
		t.Fatalf("unconfigured resolveUpdatePubKeyConfig = (%v, %v), want (nil, nil)", parsed, err)
	}

	// Env fallback works when flag is not set.
	t.Setenv("HECATOS_UPDATE_PUBKEY", validStdB64)
	if parsed, err := resolveUpdatePubKeyConfig("", false); err != nil || !slices.Equal(parsed, pub) {
		t.Fatalf("env fallback resolveUpdatePubKeyConfig = (%v, %v), want pub", parsed, err)
	}

	// Explicit --update-pubkey "" fails fast even when env is valid!
	if _, err := resolveUpdatePubKeyConfig("", true); err == nil {
		t.Fatal("expected explicit empty --update-pubkey to fail")
	}

	// Invalid keys rejected.
	zeroHex := strings.Repeat("00", ed25519.PublicKeySize)
	zeroB64 := base64.StdEncoding.EncodeToString(make([]byte, ed25519.PublicKeySize))
	shortB64 := base64.StdEncoding.EncodeToString([]byte("too-short"))
	for _, bad := range []string{zeroHex, zeroB64, shortB64, "not-valid-key!", strings.Repeat("zz", 32)} {
		if _, err := resolveUpdatePubKeyConfig(bad, true); err == nil {
			t.Fatalf("expected invalid key %q to be rejected", bad)
		}
	}

	// Verify runWithArgs fails fast with exit 2 BEFORE acquireRuntimeLock.
	lockedDir := t.TempDir()
	lock, err := acquireRuntimeLock(lockedDir, "instance.lock")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = lock.Close() }()

	t.Setenv("HECATOS_UPDATE_PUBKEY", validHex)
	if code := runWithArgs([]string{"--state-dir", lockedDir, "--update-pubkey", ""}); code != 2 {
		t.Fatalf("runWithArgs(--update-pubkey '') = %d, want 2 (before runtime lock)", code)
	}
	if code := runWithArgs([]string{"--state-dir", lockedDir, "--update-pubkey", zeroHex}); code != 2 {
		t.Fatalf("runWithArgs(zero pubkey) = %d, want 2", code)
	}
	if code := runWithArgs([]string{"--state-dir", lockedDir, "--update-pubkey", "malformed"}); code != 2 {
		t.Fatalf("runWithArgs(malformed pubkey) = %d, want 2", code)
	}
	t.Setenv("HECATOS_UPDATE_PUBKEY", "malformed-env-key")
	if code := runWithArgs([]string{"--state-dir", lockedDir}); code != 2 {
		t.Fatalf("runWithArgs(malformed env pubkey) = %d, want 2", code)
	}
}

func TestHealthCapabilitiesConditionalUpdateSignature(t *testing.T) {
	noKeyHealth := handleHealth(&config{}, time.Now())
	noKeyCaps, ok := noKeyHealth["capabilities"].([]string)
	if !ok {
		t.Fatalf("capabilities = %#v", noKeyHealth["capabilities"])
	}
	if slices.Contains(noKeyCaps, "update-signature-v3") || slices.Contains(noKeyCaps, "update-signature-v2") || slices.Contains(noKeyCaps, "update-signature-v1") {
		t.Fatalf("unexpected update-signature capability without --update-pubkey: %v", noKeyCaps)
	}

	pub, _, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	withKeyHealth := handleHealth(&config{updatePubKey: pub}, time.Now())
	withKeyCaps, ok := withKeyHealth["capabilities"].([]string)
	if !ok {
		t.Fatalf("capabilities = %#v", withKeyHealth["capabilities"])
	}
	if !slices.Contains(withKeyCaps, "update-signature-v3") {
		t.Fatalf("missing update-signature-v3 when updatePubKey is set: %v", withKeyCaps)
	}
	if slices.Contains(withKeyCaps, "update-signature-v2") || slices.Contains(withKeyCaps, "update-signature-v1") {
		t.Fatalf("legacy update-signature capability must not be advertised: %v", withKeyCaps)
	}
}

func TestParseSemverTripletAndComparison(t *testing.T) {
	for _, valid := range []string{"0.0.0", "0.4.0", " 1.23.45 ", "2.0.1-rc.1", "2.0.1+build_7", "0.4.0-rc.1+build.2"} {
		if _, err := parseSemverTriplet(valid); err != nil {
			t.Fatalf("parseSemverTriplet(%q) failed: %v", valid, err)
		}
	}
	for _, invalid := range []string{"", "   ", "v0.4.0", "01.0.0", "0.04.0", "0.4.00", "0.4", "0.4.0.1", "0.4.0 evil", "0.4.0\nevil", "999999999999999999999.0.0"} {
		if _, err := parseSemverTriplet(invalid); err == nil {
			t.Fatalf("parseSemverTriplet(%q) unexpectedly succeeded", invalid)
		}
	}
	v039, _ := parseSemverTriplet("0.3.9")
	v040, _ := parseSemverTriplet("0.4.0")
	v040rc, _ := parseSemverTriplet("0.4.0-rc1")
	v041, _ := parseSemverTriplet("0.4.1")
	if compareSemverTriplet(v039, v040) >= 0 {
		t.Fatal("expected 0.3.9 < 0.4.0")
	}
	if compareSemverTriplet(v040rc, v040) != 0 {
		t.Fatal("expected 0.4.0-rc1 triplet == 0.4.0 triplet")
	}
	if compareSemverTriplet(v041, v040) <= 0 {
		t.Fatal("expected 0.4.1 > 0.4.0")
	}

	for _, validSeq := range []string{"0", "1", " 42 ", "1733500000"} {
		if _, err := parseBuildSeq(validSeq); err != nil {
			t.Fatalf("parseBuildSeq(%q) failed: %v", validSeq, err)
		}
	}
	for _, invalidSeq := range []string{"", "  ", "-1", "+1", "1.5", "abc", "999999999999999999999999"} {
		if _, err := parseBuildSeq(invalidSeq); err == nil {
			t.Fatalf("parseBuildSeq(%q) unexpectedly succeeded", invalidSeq)
		}
	}
}

func TestUpdateSignatureVerificationAndSingleFDStaging(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	_, otherPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}

	workDir := t.TempDir()
	exeDir := filepath.Join(workDir, "bin")
	if err := os.MkdirAll(exeDir, 0o755); err != nil {
		t.Fatal(err)
	}
	fakeExe := filepath.Join(exeDir, "node-agent")
	if err := os.WriteFile(fakeExe, []byte("original-agent-binary"), 0o755); err != nil {
		t.Fatal(err)
	}

	prevCurrentExec := currentExecutablePathFn
	prevInstallStaged := installStagedUpdateFn
	prevVerifyStaged := verifyStagedUpdateBinaryFn
	var installedPayloads [][]byte
	currentExecutablePathFn = func() (string, error) {
		return fakeExe, nil
	}
	verifyStagedUpdateBinaryFn = func(string, expectedUpdateBuildInfo) error {
		return nil
	}
	installStagedUpdateFn = func(self, stagePath, origPath string) error {
		if self != fakeExe {
			t.Fatalf("self = %q, want %q", self, fakeExe)
		}
		if filepath.Dir(stagePath) != exeDir {
			t.Fatalf("stagePath %q is not inside %q", stagePath, exeDir)
		}
		data, readErr := os.ReadFile(stagePath)
		if readErr != nil {
			return readErr
		}
		installedPayloads = append(installedPayloads, data)
		if err := os.WriteFile(self+".bak", []byte("original-agent-binary"), 0o755); err != nil {
			return err
		}
		if err := os.Rename(stagePath, self); err != nil {
			return err
		}
		if origPath != "" && !samePathOrFile(origPath, self) {
			_ = os.Remove(origPath)
		}
		return nil
	}
	t.Cleanup(func() {
		currentExecutablePathFn = prevCurrentExec
		installStagedUpdateFn = prevInstallStaged
		verifyStagedUpdateBinaryFn = prevVerifyStaged
	})

	payloadBytes := []byte("signed-new-node-agent-binary")
	sum := sha256.Sum256(payloadBytes)
	payloadSha := hex.EncodeToString(sum[:])

	cfg := &config{token: "tok", updatePubKey: pub}
	targetNext := "0.4.1"
	targetSameBuild := "0.4.0-rebuild.1"
	targetDowngrade := "0.3.9"
	const seqOne int64 = 1
	const seqTwo int64 = 2

	// 0a. Missing / blank / invalid targetVersion or targetBuildSeq -> 400 before opening path or creating stage file.
	missingPath := filepath.Join(workDir, "does-not-exist.bin")
	validSigNext := base64.StdEncoding.EncodeToString(signUpdatePayloadV3(priv, payloadSha, runtime.GOOS, runtime.GOARCH, targetNext, seqTwo))
	for _, tv := range []*string{nil, stringPtr(""), stringPtr("   ")} {
		res, status := handleUpdateWithConfig(cfg, reqBody{
			Path:           stringPtr(missingPath),
			Sha256:         stringPtr(payloadSha),
			TargetVersion:  tv,
			TargetBuildSeq: int64Ptr(seqTwo),
			Signature:      stringPtr(validSigNext),
		})
		if status != http.StatusBadRequest || !strings.Contains(res.Error, "targetVersion") {
			t.Fatalf("missing targetVersion = %d %+v, want 400", status, res)
		}
	}
	for _, badTV := range []string{"v0.4.1", "01.0.0", "0.4", "0.4.1\nevil", "0.4.1 extra"} {
		res, status := handleUpdateWithConfig(cfg, reqBody{
			Path:           stringPtr(missingPath),
			Sha256:         stringPtr(payloadSha),
			TargetVersion:  stringPtr(badTV),
			TargetBuildSeq: int64Ptr(seqTwo),
			Signature:      stringPtr(validSigNext),
		})
		if status != http.StatusBadRequest || !strings.Contains(res.Error, "invalid targetVersion") {
			t.Fatalf("invalid targetVersion %q = %d %+v, want 400", badTV, status, res)
		}
	}
	for _, badSeq := range []*int64{nil, int64Ptr(0), int64Ptr(-1)} {
		res, status := handleUpdateWithConfig(cfg, reqBody{
			Path:           stringPtr(missingPath),
			Sha256:         stringPtr(payloadSha),
			TargetVersion:  stringPtr(targetNext),
			TargetBuildSeq: badSeq,
			Signature:      stringPtr(validSigNext),
		})
		if status != http.StatusBadRequest || !strings.Contains(res.Error, "targetBuildSeq") {
			t.Fatalf("invalid targetBuildSeq %v = %d %+v, want 400", badSeq, status, res)
		}
	}

	// 0b. Non-semver running version or invalid running buildSeq fails closed with HTTP 500.
	origVersion := version
	version = "dev"
	res, status := handleUpdateWithConfig(cfg, reqBody{
		Path:           stringPtr(missingPath),
		Sha256:         stringPtr(payloadSha),
		TargetVersion:  stringPtr(targetNext),
		TargetBuildSeq: int64Ptr(seqTwo),
		Signature:      stringPtr(validSigNext),
	})
	version = origVersion
	if status != http.StatusInternalServerError || !strings.Contains(res.Error, "anti-downgrade") {
		t.Fatalf("non-semver running version = %d %+v, want 500", status, res)
	}

	origBuildSeq := buildSeq
	buildSeq = "-5"
	res, status = handleUpdateWithConfig(cfg, reqBody{
		Path:           stringPtr(missingPath),
		Sha256:         stringPtr(payloadSha),
		TargetVersion:  stringPtr(targetNext),
		TargetBuildSeq: int64Ptr(seqTwo),
		Signature:      stringPtr(validSigNext),
	})
	buildSeq = origBuildSeq
	if status != http.StatusInternalServerError || !strings.Contains(res.Error, "anti-downgrade") {
		t.Fatalf("invalid running buildSeq = %d %+v, want 500", status, res)
	}

	// 0c. Signed downgrade (0.3.9 < running version) rejected with 403 before opening path.
	downgradeSig := base64.StdEncoding.EncodeToString(signUpdatePayloadV3(priv, payloadSha, runtime.GOOS, runtime.GOARCH, targetDowngrade, seqOne))
	res, status = handleUpdateWithConfig(cfg, reqBody{
		Path:           stringPtr(missingPath),
		Sha256:         stringPtr(payloadSha),
		TargetVersion:  stringPtr(targetDowngrade),
		TargetBuildSeq: int64Ptr(seqOne),
		Signature:      stringPtr(downgradeSig),
	})
	if status != http.StatusForbidden || !strings.Contains(res.Error, "downgrade") {
		t.Fatalf("downgrade update = %d %+v, want 403", status, res)
	}

	// 1. Missing signature -> 403 before opening path or creating stage file.
	res, status = handleUpdateWithConfig(cfg, reqBody{
		Path:           stringPtr(missingPath),
		Sha256:         stringPtr(payloadSha),
		TargetVersion:  stringPtr(targetNext),
		TargetBuildSeq: int64Ptr(seqTwo),
	})
	if status != http.StatusForbidden || !strings.Contains(res.Error, "required") {
		t.Fatalf("missing signature = %d %+v, want 403", status, res)
	}
	if got := stageDirCount(t, exeDir); got != 0 {
		t.Fatalf("leaked %d stage files after missing signature", got)
	}

	// 2. Malformed signature encoding -> 400 before opening path.
	for _, badSig := range []string{"not-base64!", base64.StdEncoding.EncodeToString([]byte("short")), strings.Repeat("aa", 32)} {
		res, status = handleUpdateWithConfig(cfg, reqBody{
			Path:           stringPtr(missingPath),
			Sha256:         stringPtr(payloadSha),
			TargetVersion:  stringPtr(targetNext),
			TargetBuildSeq: int64Ptr(seqTwo),
			Signature:      stringPtr(badSig),
		})
		if status != http.StatusBadRequest || !strings.Contains(res.Error, "encoding") {
			t.Fatalf("malformed signature %q = %d %+v, want 400", badSig, status, res)
		}
	}

	// 3. Wrong signing key, legacy v1/v2 signature, wrong OS/arch, tampered targetVersion/targetBuildSeq/hash -> 403.
	wrongSig := base64.StdEncoding.EncodeToString(signUpdatePayloadV3(otherPriv, payloadSha, runtime.GOOS, runtime.GOARCH, targetNext, seqTwo))
	res, status = handleUpdateWithConfig(cfg, reqBody{
		Path:           stringPtr(missingPath),
		Sha256:         stringPtr(payloadSha),
		TargetVersion:  stringPtr(targetNext),
		TargetBuildSeq: int64Ptr(seqTwo),
		Signature:      stringPtr(wrongSig),
	})
	if status != http.StatusForbidden || !strings.Contains(res.Error, "invalid update signature") {
		t.Fatalf("wrong key signature = %d %+v, want 403", status, res)
	}

	wrongDomainSig := base64.StdEncoding.EncodeToString(ed25519.Sign(priv, []byte("wrong-domain\n"+strings.ToLower(payloadSha))))
	res, status = handleUpdateWithConfig(cfg, reqBody{
		Path:           stringPtr(missingPath),
		Sha256:         stringPtr(payloadSha),
		TargetVersion:  stringPtr(targetNext),
		TargetBuildSeq: int64Ptr(seqTwo),
		Signature:      stringPtr(wrongDomainSig),
	})
	if status != http.StatusForbidden || !strings.Contains(res.Error, "invalid update signature") {
		t.Fatalf("wrong domain signature = %d %+v, want 403", status, res)
	}

	wrongOSSig := base64.StdEncoding.EncodeToString(signUpdatePayloadV3(priv, payloadSha, "freebsd", "amd64", targetNext, seqTwo))
	res, status = handleUpdateWithConfig(cfg, reqBody{
		Path:           stringPtr(missingPath),
		Sha256:         stringPtr(payloadSha),
		TargetVersion:  stringPtr(targetNext),
		TargetBuildSeq: int64Ptr(seqTwo),
		Signature:      stringPtr(wrongOSSig),
	})
	if status != http.StatusForbidden || !strings.Contains(res.Error, "invalid update signature") {
		t.Fatalf("wrong OS/arch signature = %d %+v, want 403", status, res)
	}

	res, status = handleUpdateWithConfig(cfg, reqBody{
		Path:           stringPtr(missingPath),
		Sha256:         stringPtr(payloadSha),
		TargetVersion:  stringPtr("0.4.2"),
		TargetBuildSeq: int64Ptr(seqTwo),
		Signature:      stringPtr(validSigNext),
	})
	if status != http.StatusForbidden || !strings.Contains(res.Error, "invalid update signature") {
		t.Fatalf("tampered targetVersion signature = %d %+v, want 403", status, res)
	}

	res, status = handleUpdateWithConfig(cfg, reqBody{
		Path:           stringPtr(missingPath),
		Sha256:         stringPtr(payloadSha),
		TargetVersion:  stringPtr(targetNext),
		TargetBuildSeq: int64Ptr(999),
		Signature:      stringPtr(validSigNext),
	})
	if status != http.StatusForbidden || !strings.Contains(res.Error, "invalid update signature") {
		t.Fatalf("tampered targetBuildSeq signature = %d %+v, want 403", status, res)
	}

	tamperedSha := strings.Repeat("b", 64)
	res, status = handleUpdateWithConfig(cfg, reqBody{
		Path:           stringPtr(missingPath),
		Sha256:         stringPtr(tamperedSha),
		TargetVersion:  stringPtr(targetNext),
		TargetBuildSeq: int64Ptr(seqTwo),
		Signature:      stringPtr(validSigNext),
	})
	if status != http.StatusForbidden || !strings.Contains(res.Error, "invalid update signature") {
		t.Fatalf("tampered sha256 signature = %d %+v, want 403", status, res)
	}

	// 4. Valid signature + mismatched file content -> 422 and zero leaked stage files, self & .bak untouched.
	badContentFile := filepath.Join(workDir, "corrupt.bin")
	if err := os.WriteFile(badContentFile, []byte("corrupt-bytes"), 0o600); err != nil {
		t.Fatal(err)
	}
	res, status = handleUpdateWithConfig(cfg, reqBody{
		Path:           stringPtr(badContentFile),
		Sha256:         stringPtr(payloadSha),
		TargetVersion:  stringPtr(targetNext),
		TargetBuildSeq: int64Ptr(seqTwo),
		Signature:      stringPtr(validSigNext),
	})
	if status != http.StatusUnprocessableEntity {
		t.Fatalf("sha256 mismatch = %d %+v, want 422", status, res)
	}
	if got := stageDirCount(t, exeDir); got != 0 {
		t.Fatalf("leaked %d stage files after 422 mismatch", got)
	}
	if exeData, err := os.ReadFile(fakeExe); err != nil || string(exeData) != "original-agent-binary" {
		t.Fatalf("fakeExe modified on 422: %q (%v)", string(exeData), err)
	}
	if _, err := os.Stat(fakeExe + ".bak"); !os.IsNotExist(err) {
		t.Fatalf("fakeExe.bak unexpectedly created on 422")
	}

	// 5. Symlink source rejected (403) even with valid signature.
	realSrc := filepath.Join(workDir, "real-src.bin")
	if err := os.WriteFile(realSrc, payloadBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	symSrc := filepath.Join(workDir, "symlink-src.bin")
	if err := os.Symlink(realSrc, symSrc); err != nil {
		if runtime.GOOS != "windows" {
			t.Fatal(err)
		}
	} else {
		res, status = handleUpdateWithConfig(cfg, reqBody{
			Path:           stringPtr(symSrc),
			Sha256:         stringPtr(payloadSha),
			TargetVersion:  stringPtr(targetNext),
			TargetBuildSeq: int64Ptr(seqTwo),
			Signature:      stringPtr(validSigNext),
		})
		if status != http.StatusForbidden {
			t.Fatalf("symlink source = %d %+v, want 403", status, res)
		}
		if got := stageDirCount(t, exeDir); got != 0 {
			t.Fatalf("leaked %d stage files after symlink reject", got)
		}
	}

	// 6. Valid base64 signature (with uppercase SHA256 normalized to lowercase and same-triplet rebuild) -> 200.
	uploadB64 := filepath.Join(workDir, "upload-b64.bin")
	if err := os.WriteFile(uploadB64, payloadBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	sameBuildSig := base64.StdEncoding.EncodeToString(signUpdatePayloadV3(priv, payloadSha, runtime.GOOS, runtime.GOARCH, targetSameBuild, seqOne))
	res, status = handleUpdateWithConfig(cfg, reqBody{
		Path:           stringPtr(uploadB64),
		Sha256:         stringPtr(strings.ToUpper(payloadSha)),
		TargetVersion:  stringPtr(" " + targetSameBuild + " "),
		TargetBuildSeq: int64Ptr(seqOne),
		Signature:      stringPtr(sameBuildSig),
	})
	if status != http.StatusOK || !res.OK {
		t.Fatalf("valid base64 update = %d %+v, want 200", status, res)
	}
	if _, err := os.Stat(uploadB64); !os.IsNotExist(err) {
		t.Fatalf("expected uploadB64 to be removed after update")
	}

	// 7. Valid hex signature via HTTP /update roundtrip -> 200, zero stage files remain.
	uploadHex := filepath.Join(workDir, "upload-hex.bin")
	if err := os.WriteFile(uploadHex, payloadBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	sigHex := hex.EncodeToString(signUpdatePayloadV3(priv, payloadSha, runtime.GOOS, runtime.GOARCH, targetNext, seqTwo))

	shutdownCh := make(chan struct{}, 1)
	setGracefulShutdownCh(shutdownCh)
	t.Cleanup(func() {
		setGracefulShutdownCh(nil)
		resetPendingUpdateForTest()
	})

	srv := httptest.NewServer(handler(cfg, time.Now()))
	defer srv.Close()

	httpCode, httpRes := postTestJSONURL(t, srv.URL, "tok", "/update", map[string]any{
		"path":           uploadHex,
		"sha256":         payloadSha,
		"targetVersion":  targetNext,
		"targetBuildSeq": seqTwo,
		"signature":      sigHex,
	})
	if httpCode != http.StatusOK || httpRes["ok"] != true {
		t.Fatalf("HTTP /update with hex sig = %d %+v, want 200", httpCode, httpRes)
	}
	select {
	case <-shutdownCh:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for restartAfterUpdate graceful shutdown signal")
	}
	if got := stageDirCount(t, exeDir); got != 0 {
		t.Fatalf("leaked %d stage files after 200 update", got)
	}
	if len(installedPayloads) != 2 || string(installedPayloads[0]) != string(payloadBytes) || string(installedPayloads[1]) != string(payloadBytes) {
		t.Fatalf("installed payloads mismatch: %v", installedPayloads)
	}

	// 8. Unconfigured pubkey preserves backwards compatibility without signature.
	uploadUnconfigured := filepath.Join(workDir, "upload-open.bin")
	if err := os.WriteFile(uploadUnconfigured, payloadBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	openCfg := &config{token: "tok"}
	res, status = handleUpdateWithConfig(openCfg, reqBody{
		Path:   stringPtr(uploadUnconfigured),
		Sha256: stringPtr(payloadSha),
	})
	if status != http.StatusOK || !res.OK {
		t.Fatalf("unconfigured pubkey update = %d %+v, want 200", status, res)
	}
}

func TestUpdateWatermarkSQLitePersistenceAndReplayRejection(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	workDir := t.TempDir()
	journalDir := filepath.Join(workDir, "journal")
	exeDir := filepath.Join(workDir, "bin")
	if err := os.MkdirAll(exeDir, 0o755); err != nil {
		t.Fatal(err)
	}
	fakeExe := filepath.Join(exeDir, "node-agent")
	if err := os.WriteFile(fakeExe, []byte("original-binary"), 0o755); err != nil {
		t.Fatal(err)
	}

	prevCurrentExec := currentExecutablePathFn
	prevInstallStaged := installStagedUpdateFn
	prevVerifyStaged := verifyStagedUpdateBinaryFn
	currentExecutablePathFn = func() (string, error) { return fakeExe, nil }
	verifyStagedUpdateBinaryFn = func(string, expectedUpdateBuildInfo) error { return nil }
	installStagedUpdateFn = func(self, stagePath, origPath string) error {
		if err := os.Rename(stagePath, self); err != nil {
			return err
		}
		if origPath != "" && !samePathOrFile(origPath, self) {
			_ = os.Remove(origPath)
		}
		return nil
	}
	t.Cleanup(func() {
		currentExecutablePathFn = prevCurrentExec
		installStagedUpdateFn = prevInstallStaged
		verifyStagedUpdateBinaryFn = prevVerifyStaged
	})

	payloadBytes := []byte("signed-payload-v3")
	sum := sha256.Sum256(payloadBytes)
	payloadSha := hex.EncodeToString(sum[:])

	writePayload := func(name string) string {
		p := filepath.Join(workDir, name)
		if err := os.WriteFile(p, payloadBytes, 0o600); err != nil {
			t.Fatal(err)
		}
		return p
	}
	sign := func(ver string, seq int64) string {
		return base64.StdEncoding.EncodeToString(signUpdatePayloadV3(priv, payloadSha, runtime.GOOS, runtime.GOARCH, ver, seq))
	}

	// 1. Open journal, seed initial (0.4.0, 0), apply (0.4.0, 1) -> 200.
	j1, err := openCommandJournal(journalDir)
	if err != nil {
		t.Fatal(err)
	}
	cfg1 := &config{token: "tok", updatePubKey: pub, journal: j1}
	if err := seedConfigUpdateWatermark(cfg1); err != nil {
		t.Fatal(err)
	}
	wm, err := j1.readUpdateWatermark()
	if err != nil || wm == nil || *wm != (updateWatermarkState{0, 4, 0, 0}) {
		t.Fatalf("seeded watermark = (%+v, %v), want (0.4.0, 0)", wm, err)
	}

	res, status := handleUpdateWithConfig(cfg1, reqBody{
		Path:           stringPtr(writePayload("u1.bin")),
		Sha256:         stringPtr(payloadSha),
		TargetVersion:  stringPtr("0.4.0"),
		TargetBuildSeq: int64Ptr(1),
		Signature:      stringPtr(sign("0.4.0", 1)),
	})
	if status != http.StatusOK || !res.OK {
		t.Fatalf("initial (0.4.0, 1) update = %d %+v, want 200", status, res)
	}

	// 2. Failed update (sha256 mismatch 422) for (0.4.0, 5) MUST NOT advance watermark.
	badFile := filepath.Join(workDir, "bad.bin")
	if err := os.WriteFile(badFile, []byte("corrupt"), 0o600); err != nil {
		t.Fatal(err)
	}
	res, status = handleUpdateWithConfig(cfg1, reqBody{
		Path:           stringPtr(badFile),
		Sha256:         stringPtr(payloadSha),
		TargetVersion:  stringPtr("0.4.0"),
		TargetBuildSeq: int64Ptr(5),
		Signature:      stringPtr(sign("0.4.0", 5)),
	})
	if status != http.StatusUnprocessableEntity {
		t.Fatalf("bad content update = %d %+v, want 422", status, res)
	}
	wm, err = j1.readUpdateWatermark()
	if err != nil || wm == nil || *wm != (updateWatermarkState{0, 4, 0, 0}) {
		t.Fatalf("retiring process must not prematurely burn SQLite watermark before new binary boots; got (%+v, %v), want (0.4.0, 0)", wm, err)
	}
	if cfg1.updateWatermark == nil || *cfg1.updateWatermark != (updateWatermarkState{0, 4, 0, 1}) {
		t.Fatalf("in-memory watermark after (0.4.0, 1) = %+v, want (0.4.0, 1)", cfg1.updateWatermark)
	}

	// 3. Replaying (0.4.0, 1) in the same retiring process immediately fails with 403 via in-memory watermark.
	res, status = handleUpdateWithConfig(cfg1, reqBody{
		Path:           stringPtr(writePayload("u1-replay.bin")),
		Sha256:         stringPtr(payloadSha),
		TargetVersion:  stringPtr("0.4.0"),
		TargetBuildSeq: int64Ptr(1),
		Signature:      stringPtr(sign("0.4.0", 1)),
	})
	if status != http.StatusForbidden || !strings.Contains(res.Error, "replay") {
		t.Fatalf("same-process replay (0.4.0, 1) = %d %+v, want 403", status, res)
	}
	if err := j1.close(); err != nil {
		t.Fatal(err)
	}

	// 4. Closed journal fails closed with 500 before opening update file.
	res, status = handleUpdateWithConfig(cfg1, reqBody{
		Path:           stringPtr(filepath.Join(workDir, "missing.bin")),
		Sha256:         stringPtr(payloadSha),
		TargetVersion:  stringPtr("0.4.0"),
		TargetBuildSeq: int64Ptr(2),
		Signature:      stringPtr(sign("0.4.0", 2)),
	})
	if status != http.StatusInternalServerError {
		t.Fatalf("closed journal update = %d %+v, want 500", status, res)
	}

	// 5a. Simulated failed Windows async swap: old binary (0.4.0, 0) restarts -> SQLite watermark is still (0.4.0, 0),
	//     so retrying the exact same (0.4.0, 1) update succeeds instead of locking out!
	jSwapFail, err := openCommandJournal(journalDir)
	if err != nil {
		t.Fatal(err)
	}
	cfgSwapFail := &config{token: "tok", updatePubKey: pub, journal: jSwapFail}
	if err := seedConfigUpdateWatermark(cfgSwapFail); err != nil {
		t.Fatal(err)
	}
	res, status = handleUpdateWithConfig(cfgSwapFail, reqBody{
		Path:           stringPtr(writePayload("u1-retry-after-swap-fail.bin")),
		Sha256:         stringPtr(payloadSha),
		TargetVersion:  stringPtr("0.4.0"),
		TargetBuildSeq: int64Ptr(1),
		Signature:      stringPtr(sign("0.4.0", 1)),
	})
	if status != http.StatusOK || !res.OK {
		t.Fatalf("retry (0.4.0, 1) after failed async swap = %d %+v, want 200", status, res)
	}
	if err := jSwapFail.close(); err != nil {
		t.Fatal(err)
	}

	// 5b. Once replacement binary (0.4.0, 1) actually boots, seedConfigUpdateWatermark persists (0.4.0, 1) to SQLite,
	//     and subsequent restarts (even if binary reports buildSeq=0) retain (0.4.0, 1).
	jBooted, err := openCommandJournal(journalDir)
	if err != nil {
		t.Fatal(err)
	}
	origBuildSeq := buildSeq
	buildSeq = "1"
	t.Cleanup(func() { buildSeq = origBuildSeq })
	if err := seedConfigUpdateWatermark(&config{token: "tok", updatePubKey: pub, journal: jBooted}); err != nil {
		t.Fatal(err)
	}
	buildSeq = origBuildSeq
	if err := jBooted.close(); err != nil {
		t.Fatal(err)
	}

	j2, err := openCommandJournal(journalDir)
	if err != nil {
		t.Fatal(err)
	}
	defer j2.close()
	cfg2 := &config{token: "tok", updatePubKey: pub, journal: j2}
	if err := seedConfigUpdateWatermark(cfg2); err != nil {
		t.Fatal(err)
	}
	wm, err = j2.readUpdateWatermark()
	if err != nil || wm == nil || *wm != (updateWatermarkState{0, 4, 0, 1}) {
		t.Fatalf("reopened watermark = (%+v, %v), want (0.4.0, 1)", wm, err)
	}

	// Replaying (0.4.0, 1) across restart fails with 403!
	res, status = handleUpdateWithConfig(cfg2, reqBody{
		Path:           stringPtr(writePayload("u1-reopen-replay.bin")),
		Sha256:         stringPtr(payloadSha),
		TargetVersion:  stringPtr("0.4.0"),
		TargetBuildSeq: int64Ptr(1),
		Signature:      stringPtr(sign("0.4.0", 1)),
	})
	if status != http.StatusForbidden {
		t.Fatalf("post-reopen replay (0.4.0, 1) = %d %+v, want 403", status, res)
	}

	// Advancing to (0.4.0, 2) succeeds, and subsequent (0.4.0, 1) or (0.4.0, 2) fails.
	res, status = handleUpdateWithConfig(cfg2, reqBody{
		Path:           stringPtr(writePayload("u2.bin")),
		Sha256:         stringPtr(payloadSha),
		TargetVersion:  stringPtr("0.4.0"),
		TargetBuildSeq: int64Ptr(2),
		Signature:      stringPtr(sign("0.4.0", 2)),
	})
	if status != http.StatusOK || !res.OK {
		t.Fatalf("(0.4.0, 2) update = %d %+v, want 200", status, res)
	}
	for _, seq := range []int64{1, 2} {
		res, status = handleUpdateWithConfig(cfg2, reqBody{
			Path:           stringPtr(writePayload("replay2.bin")),
			Sha256:         stringPtr(payloadSha),
			TargetVersion:  stringPtr("0.4.0"),
			TargetBuildSeq: int64Ptr(seq),
			Signature:      stringPtr(sign("0.4.0", seq)),
		})
		if status != http.StatusForbidden {
			t.Fatalf("(0.4.0, %d) after (0.4.0, 2) = %d %+v, want 403", seq, status, res)
		}
	}

	// Higher semver (0.4.1, 1) succeeds even with buildSeq=1, and blocks (0.4.0, 999).
	res, status = handleUpdateWithConfig(cfg2, reqBody{
		Path:           stringPtr(writePayload("u041.bin")),
		Sha256:         stringPtr(payloadSha),
		TargetVersion:  stringPtr("0.4.1"),
		TargetBuildSeq: int64Ptr(1),
		Signature:      stringPtr(sign("0.4.1", 1)),
	})
	if status != http.StatusOK || !res.OK {
		t.Fatalf("(0.4.1, 1) update = %d %+v, want 200", status, res)
	}
	res, status = handleUpdateWithConfig(cfg2, reqBody{
		Path:           stringPtr(writePayload("downgrade-seq.bin")),
		Sha256:         stringPtr(payloadSha),
		TargetVersion:  stringPtr("0.4.0"),
		TargetBuildSeq: int64Ptr(999),
		Signature:      stringPtr(sign("0.4.0", 999)),
	})
	if status != http.StatusForbidden {
		t.Fatalf("(0.4.0, 999) after (0.4.1, 1) = %d %+v, want 403", status, res)
	}
}

func TestUpdateWatermarkRAMFallbackWithoutJournal(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	workDir := t.TempDir()
	exeDir := filepath.Join(workDir, "bin")
	if err := os.MkdirAll(exeDir, 0o755); err != nil {
		t.Fatal(err)
	}
	fakeExe := filepath.Join(exeDir, "node-agent")
	if err := os.WriteFile(fakeExe, []byte("original-binary"), 0o755); err != nil {
		t.Fatal(err)
	}

	prevCurrentExec := currentExecutablePathFn
	prevInstallStaged := installStagedUpdateFn
	prevVerifyStaged := verifyStagedUpdateBinaryFn
	currentExecutablePathFn = func() (string, error) { return fakeExe, nil }
	verifyStagedUpdateBinaryFn = func(string, expectedUpdateBuildInfo) error { return nil }
	installStagedUpdateFn = func(self, stagePath, origPath string) error {
		if err := os.Rename(stagePath, self); err != nil {
			return err
		}
		if origPath != "" && !samePathOrFile(origPath, self) {
			_ = os.Remove(origPath)
		}
		return nil
	}
	t.Cleanup(func() {
		currentExecutablePathFn = prevCurrentExec
		installStagedUpdateFn = prevInstallStaged
		verifyStagedUpdateBinaryFn = prevVerifyStaged
	})

	payloadBytes := []byte("ram-watermark-payload")
	sum := sha256.Sum256(payloadBytes)
	payloadSha := hex.EncodeToString(sum[:])

	origSeq := buildSeq
	buildSeq = "10"
	t.Cleanup(func() { buildSeq = origSeq })

	cfg := &config{token: "tok", updatePubKey: pub}
	sign := func(ver string, seq int64) string {
		return base64.StdEncoding.EncodeToString(signUpdatePayloadV3(priv, payloadSha, runtime.GOOS, runtime.GOARCH, ver, seq))
	}
	writePayload := func(name string) string {
		p := filepath.Join(workDir, name)
		if err := os.WriteFile(p, payloadBytes, 0o600); err != nil {
			t.Fatal(err)
		}
		return p
	}

	// Running buildSeq=10 rejects replay of (0.4.0, 10) and lower (0.4.0, 9).
	for _, seq := range []int64{9, 10} {
		res, status := handleUpdateWithConfig(cfg, reqBody{
			Path:           stringPtr(filepath.Join(workDir, "missing.bin")),
			Sha256:         stringPtr(payloadSha),
			TargetVersion:  stringPtr("0.4.0"),
			TargetBuildSeq: int64Ptr(seq),
			Signature:      stringPtr(sign("0.4.0", seq)),
		})
		if status != http.StatusForbidden {
			t.Fatalf("RAM fallback (0.4.0, %d) vs running 10 = %d %+v, want 403", seq, status, res)
		}
	}

	// Advance RAM watermark to (0.4.0, 11).
	res, status := handleUpdateWithConfig(cfg, reqBody{
		Path:           stringPtr(writePayload("ram-11.bin")),
		Sha256:         stringPtr(payloadSha),
		TargetVersion:  stringPtr("0.4.0"),
		TargetBuildSeq: int64Ptr(11),
		Signature:      stringPtr(sign("0.4.0", 11)),
	})
	if status != http.StatusOK || !res.OK {
		t.Fatalf("RAM fallback (0.4.0, 11) = %d %+v, want 200", status, res)
	}

	// Failed attempt at (0.4.0, 20) does not advance RAM watermark.
	badFile := filepath.Join(workDir, "ram-bad.bin")
	if err := os.WriteFile(badFile, []byte("wrong"), 0o600); err != nil {
		t.Fatal(err)
	}
	_, status = handleUpdateWithConfig(cfg, reqBody{
		Path:           stringPtr(badFile),
		Sha256:         stringPtr(payloadSha),
		TargetVersion:  stringPtr("0.4.0"),
		TargetBuildSeq: int64Ptr(20),
		Signature:      stringPtr(sign("0.4.0", 20)),
	})
	if status != http.StatusUnprocessableEntity {
		t.Fatalf("RAM fallback bad content = %d, want 422", status)
	}

	// Replaying (0.4.0, 11) fails 403, while (0.4.0, 12) succeeds 200.
	_, status = handleUpdateWithConfig(cfg, reqBody{
		Path:           stringPtr(writePayload("ram-11-replay.bin")),
		Sha256:         stringPtr(payloadSha),
		TargetVersion:  stringPtr("0.4.0"),
		TargetBuildSeq: int64Ptr(11),
		Signature:      stringPtr(sign("0.4.0", 11)),
	})
	if status != http.StatusForbidden {
		t.Fatalf("RAM replay (0.4.0, 11) = %d, want 403", status)
	}
	res, status = handleUpdateWithConfig(cfg, reqBody{
		Path:           stringPtr(writePayload("ram-12.bin")),
		Sha256:         stringPtr(payloadSha),
		TargetVersion:  stringPtr("0.4.0"),
		TargetBuildSeq: int64Ptr(12),
		Signature:      stringPtr(sign("0.4.0", 12)),
	})
	if status != http.StatusOK || !res.OK {
		t.Fatalf("RAM fallback (0.4.0, 12) = %d %+v, want 200", status, res)
	}
}

func TestOfflineSignScriptParityWithGoV3Verification(t *testing.T) {
	nodeBin, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node binary not installed in PATH")
	}
	scriptPath := filepath.Join("scripts", "sign-update.mjs")
	if _, err := os.Stat(scriptPath); err != nil {
		t.Fatalf("missing sign-update.mjs: %v", err)
	}

	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	seedHex := hex.EncodeToString(priv.Seed())
	workDir := t.TempDir()
	keyFile := filepath.Join(workDir, "signing.key")
	if err := os.WriteFile(keyFile, []byte(seedHex+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	binFile := filepath.Join(workDir, "node-agent-test-bin")
	if runtime.GOOS == "windows" {
		binFile += ".exe"
	}
	ver := "0.4.1-rc.1+build.2"
	seqStr := "1733500123"
	stamp := "hecatos-build-meta|" + ver + "|" + seqStr + "|end"
	buildCmd := exec.Command(
		"go", "build", "-trimpath",
		"-ldflags", "-s -w -X main.version="+ver+" -X main.buildSeq="+seqStr+" -X main.buildStamp="+stamp,
		"-o", binFile, ".",
	)
	buildCmd.Env = append(os.Environ(), "CGO_ENABLED=0")
	if out, err := buildCmd.CombinedOutput(); err != nil {
		t.Fatalf("go build real test node-agent failed: %v\n%s", err, out)
	}
	payloadBytes, err := os.ReadFile(binFile)
	if err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(payloadBytes)
	wantSha := hex.EncodeToString(sum[:])

	// Negative check 1: sign-update.mjs rejects wrong --build-seq against real binary metadata.
	badSignCmd := exec.Command(
		nodeBin, scriptPath,
		"--binary", binFile,
		"--key-file", keyFile,
		"--os", runtime.GOOS,
		"--arch", runtime.GOARCH,
		"--version", ver,
		"--build-seq", "999999",
	)
	if out, err := badSignCmd.CombinedOutput(); err == nil {
		t.Fatalf("sign-update.mjs unexpectedly signed binary with mismatched --build-seq:\n%s", out)
	}

	// Negative check 2: sign-update.mjs rejects cross-compiled binary built without -ldflags (buildSeq=0).
	noLdBin := filepath.Join(workDir, "node-agent-noldflags.exe")
	noLdBuild := exec.Command("go", "build", "-o", noLdBin, ".")
	noLdBuild.Env = append(os.Environ(), "CGO_ENABLED=0", "GOOS=windows", "GOARCH=amd64")
	if out, err := noLdBuild.CombinedOutput(); err != nil {
		t.Fatalf("go build windows binary failed: %v\n%s", err, out)
	}
	noLdSign := exec.Command(
		nodeBin, scriptPath,
		"--binary", noLdBin,
		"--key-file", keyFile,
		"--os", "windows",
		"--arch", "amd64",
		"--version", "0.4.0",
		"--build-seq", "1",
	)
	if out, err := noLdSign.CombinedOutput(); err == nil {
		t.Fatalf("sign-update.mjs unexpectedly signed buildSeq=0 binary without -ldflags:\n%s", out)
	}

	// Positive check 1: cross-compiled -trimpath Windows binary WITH buildStamp signs cleanly.
	winStamped := filepath.Join(workDir, "node-agent-win-stamped.exe")
	winBuild := exec.Command(
		"go", "build", "-trimpath",
		"-ldflags", "-s -w -X main.version="+ver+" -X main.buildSeq="+seqStr+" -X main.buildStamp="+stamp,
		"-o", winStamped, ".",
	)
	winBuild.Env = append(os.Environ(), "CGO_ENABLED=0", "GOOS=windows", "GOARCH=amd64")
	if out, err := winBuild.CombinedOutput(); err != nil {
		t.Fatalf("go build windows stamped binary failed: %v\n%s", err, out)
	}
	winSign := exec.Command(
		nodeBin, scriptPath,
		"--binary", winStamped,
		"--key-file", keyFile,
		"--os", "windows",
		"--arch", "amd64",
		"--version", ver,
		"--build-seq", seqStr,
	)
	if out, err := winSign.CombinedOutput(); err != nil {
		t.Fatalf("sign-update.mjs rejected cross-compiled stamped windows binary: %v\n%s", err, out)
	}

	// Positive check 2: host binary signs and passes UNSTUBBED Go verifyStagedUpdateBinary + SQLite watermark persistence.
	cmd := exec.Command(
		nodeBin, scriptPath,
		"--binary", binFile,
		"--key-file", keyFile,
		"--os", runtime.GOOS,
		"--arch", runtime.GOARCH,
		"--version", ver,
		"--build-seq", seqStr,
	)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("sign-update.mjs failed: %v\n%s", err, out)
	}

	sigBytes, err := os.ReadFile(binFile + ".sig")
	if err != nil {
		t.Fatal(err)
	}
	var sidecar struct {
		Version   string `json:"version"`
		BuildSeq  int64  `json:"buildSeq"`
		OS        string `json:"os"`
		Arch      string `json:"arch"`
		Sha256    string `json:"sha256"`
		Signature string `json:"signature"`
	}
	if err := json.Unmarshal(sigBytes, &sidecar); err != nil {
		t.Fatalf("invalid sidecar JSON: %v\n%s", err, sigBytes)
	}
	if sidecar.Version != ver || sidecar.BuildSeq != 1733500123 || sidecar.OS != runtime.GOOS || sidecar.Arch != runtime.GOARCH || sidecar.Sha256 != wantSha {
		t.Fatalf("unexpected sidecar metadata: %+v", sidecar)
	}
	if strings.Contains(string(sigBytes), "signatureV1") || strings.Contains(string(sigBytes), "signatureV2") {
		t.Fatalf("sidecar unexpectedly emitted phantom v1/v2 signature fields:\n%s", sigBytes)
	}

	exeDir := filepath.Join(workDir, "exe")
	if err := os.MkdirAll(exeDir, 0o755); err != nil {
		t.Fatal(err)
	}
	fakeExe := filepath.Join(exeDir, "node-agent")
	if runtime.GOOS == "windows" {
		fakeExe += ".exe"
	}
	if err := os.WriteFile(fakeExe, []byte("old-bin"), 0o755); err != nil {
		t.Fatal(err)
	}
	prevCurrentExec := currentExecutablePathFn
	prevInstallStaged := installStagedUpdateFn
	currentExecutablePathFn = func() (string, error) { return fakeExe, nil }
	installStagedUpdateFn = func(self, stagePath, origPath string) error {
		return os.Rename(stagePath, self)
	}
	t.Cleanup(func() {
		currentExecutablePathFn = prevCurrentExec
		installStagedUpdateFn = prevInstallStaged
	})

	cfg := &config{token: "tok", updatePubKey: pub}

	// Negative check 3: unstubbed verifyStagedUpdateBinary rejects signed binary whose embedded buildSeq != signed targetBuildSeq -> 422, old exe untouched!
	forgedSig := base64.StdEncoding.EncodeToString(signUpdatePayloadV3(priv, sidecar.Sha256, runtime.GOOS, runtime.GOARCH, ver, 1733500999))
	badRes, badStatus := handleUpdateWithConfig(cfg, reqBody{
		Path:           stringPtr(binFile),
		Sha256:         stringPtr(sidecar.Sha256),
		TargetVersion:  stringPtr(ver),
		TargetBuildSeq: int64Ptr(1733500999),
		Signature:      stringPtr(forgedSig),
	})
	if badStatus != http.StatusUnprocessableEntity || !strings.Contains(badRes.Error, "metadata") {
		t.Fatalf("expected 422 metadata mismatch when embedded buildSeq != signed targetBuildSeq, got %d %+v", badStatus, badRes)
	}
	if got := stageDirCount(t, exeDir); got != 0 {
		t.Fatalf("leaked %d stage files after 422 metadata mismatch", got)
	}
	if cfg.updateWatermark != nil {
		t.Fatalf("failed metadata check must not advance RAM watermark: %+v", cfg.updateWatermark)
	}

	// Positive check 3: matching real binary passes unstubbed verifyStagedUpdateBinary -> 200 OK, and newly installed binary reports matching --print-build-info!
	jReal, err := openCommandJournal(filepath.Join(workDir, "real-journal"))
	if err != nil {
		t.Fatal(err)
	}
	defer jReal.close()
	cfg.journal = jReal
	res, status := handleUpdateWithConfig(cfg, reqBody{
		Path:           stringPtr(binFile),
		Sha256:         stringPtr(sidecar.Sha256),
		TargetVersion:  stringPtr(sidecar.Version),
		TargetBuildSeq: int64Ptr(sidecar.BuildSeq),
		Signature:      stringPtr(sidecar.Signature),
	})
	if status != http.StatusOK || !res.OK {
		t.Fatalf("Go v3 verification rejected sign-update.mjs sidecar: %d %+v", status, res)
	}
	probeOut, err := exec.Command(fakeExe, "--print-build-info").CombinedOutput()
	if err != nil {
		t.Fatalf("installed replacement binary failed --print-build-info: %v\n%s", err, probeOut)
	}
	var bootedMeta buildInfoOutput
	if err := json.Unmarshal(probeOut, &bootedMeta); err != nil || bootedMeta.Version != ver || bootedMeta.BuildSeq != seqStr {
		t.Fatalf("installed replacement binary reported unexpected build info: %s (err=%v)", probeOut, err)
	}
}

func TestJournalRequestHashUnchangedWithOmittedSignature(t *testing.T) {
	path := "/tmp/example.txt"
	content := "hello"
	base := reqBody{Path: &path, Content: &content}
	h1, _ := journalRequest(base, "write")
	raw, err := json.Marshal(base)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), "signature") || strings.Contains(string(raw), "targetVersion") || strings.Contains(string(raw), "targetBuildSeq") {
		t.Fatalf("reqBody with nil Signature/TargetVersion/TargetBuildSeq unexpectedly serialized fields: %s", string(raw))
	}
	h2, _ := journalRequest(reqBody{Path: &path, Content: &content, Signature: nil, TargetVersion: nil, TargetBuildSeq: nil}, "write")
	if h1 != h2 {
		t.Fatalf("journalRequest hash drifted: %s vs %s", h1, h2)
	}
}
