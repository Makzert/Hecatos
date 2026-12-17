package main

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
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

func TestRootKernelSandboxEndToEndAllEndpoints(t *testing.T) {
	// Deliberately pass raw t.TempDir() (which is /var/... on macOS -> /private/var/...)
	// without calling normalizeRoots to prove openRootFor handles direct test configs.
	root1 := t.TempDir()
	root2 := t.TempDir()
	cfg := &config{token: "tok", roots: []string{root1, root2}}
	defer cfg.closeRoots()

	srv := httptest.NewServer(handler(cfg, time.Now()))
	defer srv.Close()

	// 1. /write (creates parent subdir inside root1 via *os.Root)
	fileA := filepath.Join(root1, "nested", "a.txt")
	code, res := postTestJSONURL(t, srv.URL, "tok", "/write", map[string]any{
		"path":    fileA,
		"content": "hello kernel root\n",
	})
	if code != http.StatusOK {
		t.Fatalf("/write under --root failed: %d %+v", code, res)
	}
	shaA, _ := res["sha256"].(string)

	// 2. /read (raw + hash, and text:true)
	code, res = postTestJSONURL(t, srv.URL, "tok", "/read", map[string]any{"path": fileA, "hash": true})
	if code != http.StatusOK || res["content"] != "hello kernel root\n" || res["sha256"] != shaA {
		t.Fatalf("/read raw under --root failed: %d %+v", code, res)
	}
	code, res = postTestJSONURL(t, srv.URL, "tok", "/read", map[string]any{"path": fileA, "text": true})
	if code != http.StatusOK || res["content"] != "hello kernel root\n" || res["sha256"] != shaA {
		t.Fatalf("/read text:true under --root failed: %d %+v", code, res)
	}

	// 3. /edit
	code, res = postTestJSONURL(t, srv.URL, "tok", "/edit", map[string]any{
		"path":           fileA,
		"expectedSha256": shaA,
		"edits":          []map[string]any{{"oldText": "kernel root", "newText": "os.Root"}},
	})
	if code != http.StatusOK || res["applied"] != float64(1) {
		t.Fatalf("/edit under --root failed: %d %+v", code, res)
	}
	editedSha, _ := res["sha256"].(string)

	// 4. /fs/stat (with hash)
	code, res = postTestJSONURL(t, srv.URL, "tok", "/fs/stat", map[string]any{"path": fileA, "hash": true})
	if code != http.StatusOK || res["exists"] != true || res["sha256"] != editedSha {
		t.Fatalf("/fs/stat under --root failed: %d %+v", code, res)
	}

	// 5. /list (on root itself and nested subdir)
	code, res = postTestJSONURL(t, srv.URL, "tok", "/list", map[string]any{"path": root1})
	if code != http.StatusOK {
		t.Fatalf("/list root1 failed: %d %+v", code, res)
	}
	code, res = postTestJSONURL(t, srv.URL, "tok", "/list", map[string]any{"path": filepath.Join(root1, "nested")})
	if code != http.StatusOK {
		t.Fatalf("/list nested failed: %d %+v", code, res)
	}

	// 6. /fs/cp (single file + recursive dir across roots)
	fileCopy := filepath.Join(root1, "nested", "a-copy.txt")
	code, res = postTestJSONURL(t, srv.URL, "tok", "/fs/cp", map[string]any{"src": fileA, "dst": fileCopy})
	if code != http.StatusOK {
		t.Fatalf("/fs/cp file failed: %d %+v", code, res)
	}
	dirCopy := filepath.Join(root2, "copied-dir")
	code, res = postTestJSONURL(t, srv.URL, "tok", "/fs/cp", map[string]any{"src": filepath.Join(root1, "nested"), "dst": dirCopy, "recursive": true})
	if code != http.StatusOK {
		t.Fatalf("/fs/cp recursive dir across roots failed: %d %+v", code, res)
	}

	// 7. /fs/mv (same-root rename + cross-root copy+delete)
	sameRootDst := filepath.Join(root1, "nested", "a-renamed.txt")
	code, res = postTestJSONURL(t, srv.URL, "tok", "/fs/mv", map[string]any{"src": fileCopy, "dst": sameRootDst})
	if code != http.StatusOK {
		t.Fatalf("/fs/mv same-root failed: %d %+v", code, res)
	}
	crossRootDst := filepath.Join(root2, "moved-from-root1.txt")
	code, res = postTestJSONURL(t, srv.URL, "tok", "/fs/mv", map[string]any{"src": sameRootDst, "dst": crossRootDst})
	if code != http.StatusOK {
		t.Fatalf("/fs/mv cross-root failed: %d %+v", code, res)
	}
	if _, err := os.Stat(sameRootDst); !os.IsNotExist(err) {
		t.Fatalf("cross-root /fs/mv left source behind")
	}

	// 8. /fs/mv MUST refuse to overwrite a configured --root directory itself (403)
	code, res = postTestJSONURL(t, srv.URL, "tok", "/fs/mv", map[string]any{"src": filepath.Join(root1, "nested"), "dst": root2})
	if code != http.StatusForbidden {
		t.Fatalf("/fs/mv overwriting configured --root got %d %+v, want 403", code, res)
	}

	// 9. /transfer/upload/* (start -> part -> commit) inside root2
	upPayload := []byte("uploaded-through-os-root")
	upSum := sha256.Sum256(upPayload)
	upTarget := filepath.Join(root2, "sub", "uploaded.bin")
	code, res = postTestJSONURL(t, srv.URL, "tok", "/transfer/upload/start", map[string]any{
		"path":       upTarget,
		"totalBytes": len(upPayload),
		"sha256":     hex.EncodeToString(upSum[:]),
	})
	if code != http.StatusOK {
		t.Fatalf("/transfer/upload/start under --root failed: %d %+v", code, res)
	}
	uploadID := res["uploadId"].(string)
	code, res = postTestJSONURL(t, srv.URL, "tok", "/transfer/upload/part", map[string]any{
		"uploadId": uploadID,
		"offset":   0,
		"data":     base64.StdEncoding.EncodeToString(upPayload),
	})
	if code != http.StatusOK {
		t.Fatalf("/transfer/upload/part failed: %d %+v", code, res)
	}
	code, res = postTestJSONURL(t, srv.URL, "tok", "/transfer/upload/commit", map[string]any{"uploadId": uploadID})
	if code != http.StatusOK {
		t.Fatalf("/transfer/upload/commit under --root failed: %d %+v", code, res)
	}

	// 10. /transfer/download/* (start -> chunk -> close) inside root2
	code, res = postTestJSONURL(t, srv.URL, "tok", "/transfer/download/start", map[string]any{"path": upTarget})
	if code != http.StatusOK || res["sha256"] != hex.EncodeToString(upSum[:]) {
		t.Fatalf("/transfer/download/start under --root failed: %d %+v", code, res)
	}
	downloadID := res["downloadId"].(string)
	code, res = postTestJSONURL(t, srv.URL, "tok", "/transfer/download/chunk", map[string]any{"downloadId": downloadID})
	if code != http.StatusOK {
		t.Fatalf("/transfer/download/chunk failed: %d %+v", code, res)
	}
	gotDown, err := base64.StdEncoding.DecodeString(res["data"].(string))
	if err != nil || string(gotDown) != string(upPayload) {
		t.Fatalf("downloaded payload = %q (%v), want %q", string(gotDown), err, string(upPayload))
	}
	code, _ = postTestJSONURL(t, srv.URL, "tok", "/transfer/download/close", map[string]any{"downloadId": downloadID})
	if code != http.StatusOK {
		t.Fatalf("/transfer/download/close failed: %d", code)
	}

	// 11. /media/ticket + /media streaming via *os.Root (and no ACAO: *)
	videoPath := filepath.Join(root1, "clip.mp4")
	if err := os.WriteFile(videoPath, []byte("fake-mp4-bytes"), 0o600); err != nil {
		t.Fatal(err)
	}
	code, res = postTestJSONURL(t, srv.URL, "tok", "/media/ticket", map[string]any{"path": videoPath})
	if code != http.StatusOK {
		t.Fatalf("/media/ticket under --root failed: %d %+v", code, res)
	}
	ticket := res["ticket"].(string)
	resp, err := http.Get(srv.URL + "/media?ticket=" + ticket)
	if err != nil {
		t.Fatal(err)
	}
	mediaBody, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || string(mediaBody) != "fake-mp4-bytes" {
		t.Fatalf("/media GET under --root got %d %q", resp.StatusCode, string(mediaBody))
	}
	if acao := resp.Header.Get("Access-Control-Allow-Origin"); acao != "" {
		t.Fatalf("/media must not emit Access-Control-Allow-Origin, got %q", acao)
	}

	// 12. /fs/rm (single file + recursive dir)
	code, res = postTestJSONURL(t, srv.URL, "tok", "/fs/rm", map[string]any{"path": crossRootDst})
	if code != http.StatusOK {
		t.Fatalf("/fs/rm file under --root failed: %d %+v", code, res)
	}
	code, res = postTestJSONURL(t, srv.URL, "tok", "/fs/rm", map[string]any{"path": dirCopy, "recursive": true})
	if code != http.StatusOK {
		t.Fatalf("/fs/rm recursive dir under --root failed: %d %+v", code, res)
	}

	// Confirm *os.Root handles were lazily cached for both roots and cleanly closed.
	cfg.sandboxRootsMu.Lock()
	cachedCount := len(cfg.sandboxRoots)
	cfg.sandboxRootsMu.Unlock()
	if cachedCount != 2 {
		t.Fatalf("expected 2 lazily cached *os.Root handles, got %d", cachedCount)
	}
	cfg.closeRoots()
	cfg.sandboxRootsMu.Lock()
	afterClose := len(cfg.sandboxRoots)
	cfg.sandboxRootsMu.Unlock()
	if afterClose != 0 {
		t.Fatalf("expected 0 cached *os.Root handles after closeRoots(), got %d", afterClose)
	}
}

func TestKernelOsRootRejectsEscapingSymlinkDirectly(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX symlink test")
	}
	base := t.TempDir()
	rootDir := filepath.Join(base, "root")
	outsideDir := filepath.Join(base, "outside")
	if err := os.MkdirAll(rootDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(outsideDir, 0o755); err != nil {
		t.Fatal(err)
	}
	secretFile := filepath.Join(outsideDir, "secret.txt")
	if err := os.WriteFile(secretFile, []byte("top-secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	// Place an escaping symlink inside rootDir and simulate a TOCTOU swap AFTER resolveSafePath
	// by calling our *os.Root helpers directly on the root handle.
	escapeLink := filepath.Join(rootDir, "escape.txt")
	if err := os.Symlink(secretFile, escapeLink); err != nil {
		t.Fatal(err)
	}
	escapeDirLink := filepath.Join(rootDir, "escape-dir")
	if err := os.Symlink(outsideDir, escapeDirLink); err != nil {
		t.Fatal(err)
	}

	cfg := &config{roots: []string{rootDir}}
	defer cfg.closeRoots()
	root, rel, err := cfg.openRootFor(escapeLink)
	if err != nil {
		t.Fatalf("openRootFor: %v", err)
	}
	// 1. Kernel os.Root.Open directly refuses symlink escaping the root!
	if f, oerr := root.Open(rel); oerr == nil {
		_ = f.Close()
		t.Fatal("kernel os.Root.Open unexpectedly followed escaping symlink")
	}
	// 2. readBoundedTextFileInRoot rejects escaping symlink with errPathForbidden!
	if _, release, rerr := readBoundedTextFileInRoot(root, rel, escapeLink); rerr == nil {
		release()
		t.Fatal("readBoundedTextFileInRoot unexpectedly followed escaping symlink")
	} else if !errors.Is(rerr, errPathForbidden) {
		t.Fatalf("readBoundedTextFileInRoot err = %v, want errPathForbidden", rerr)
	}
	// 3. atomicWriteFileInRoot rejects writing through escaping symlink or escaping parent dir symlink!
	if werr := atomicWriteFileInRoot(root, rel, escapeLink, []byte("pwn"), 0o600, ""); !errors.Is(werr, errPathForbidden) {
		t.Fatalf("atomicWriteFileInRoot on symlink err = %v, want errPathForbidden", werr)
	}
	viaEscapeDir := filepath.Join(escapeDirLink, "pwned.txt")
	_, viaRel, err := cfg.openRootFor(viaEscapeDir)
	if err != nil {
		t.Fatalf("openRootFor(viaEscapeDir): %v", err)
	}
	if werr := atomicWriteFileInRoot(root, viaRel, viaEscapeDir, []byte("pwn"), 0o600, ""); werr == nil {
		t.Fatal("atomicWriteFileInRoot unexpectedly wrote through escaping directory symlink")
	}
	if _, statErr := os.Stat(filepath.Join(outsideDir, "pwned.txt")); !os.IsNotExist(statErr) {
		t.Fatal("escaping directory symlink created file outside root")
	}
}

func TestMediaTicketDomainSeparatedKeyRejectsRawTokenSignature(t *testing.T) {
	dir := t.TempDir()
	videoPath := filepath.Join(dir, "sample.mp4")
	if err := os.WriteFile(videoPath, []byte("video-data"), 0o600); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(videoPath)
	if err != nil {
		t.Fatal(err)
	}
	claims := mediaTicketClaims{
		Path:             videoPath,
		Size:             info.Size(),
		ModifiedUnixNano: info.ModTime().UnixNano(),
		ExpiresAt:        time.Now().Add(time.Minute).Unix(),
	}
	secret := "super-secret-node-token"

	// Forge a ticket signed with raw secret (old scheme) -> MUST be rejected.
	payload, err := json.Marshal(claims)
	if err != nil {
		t.Fatal(err)
	}
	encoded := base64.RawURLEncoding.EncodeToString(payload)
	rawMac := hmac.New(sha256.New, []byte(secret))
	_, _ = rawMac.Write([]byte(encoded))
	rawSignedTicket := encoded + "." + base64.RawURLEncoding.EncodeToString(rawMac.Sum(nil))
	if _, err := decodeMediaTicket(secret, rawSignedTicket); err == nil {
		t.Fatal("decodeMediaTicket accepted ticket signed with raw bearer token instead of domain-separated key")
	}

	// Ticket signed via encodeMediaTicket -> MUST succeed and stream without ACAO: *.
	validTicket, err := encodeMediaTicket(secret, claims)
	if err != nil {
		t.Fatalf("encodeMediaTicket: %v", err)
	}
	if _, err := decodeMediaTicket(secret, validTicket); err != nil {
		t.Fatalf("decodeMediaTicket rejected valid ticket: %v", err)
	}
	req := httptest.NewRequest(http.MethodGet, "/media?ticket="+validTicket, nil)
	rec := httptest.NewRecorder()
	handleMediaWithConfig(rec, req, &config{token: secret})
	if rec.Code != http.StatusOK || rec.Body.String() != "video-data" {
		t.Fatalf("handleMediaWithConfig valid ticket got %d %q", rec.Code, rec.Body.String())
	}
	if got := rec.Header().Get("Access-Control-Allow-Origin"); got != "" {
		t.Fatalf("Access-Control-Allow-Origin must not be set on /media, got %q", got)
	}
}

func TestCleanupIdleSessionsSkipsActiveAndEvictsExpired(t *testing.T) {
	now := time.Now()
	expiredIdle := &session{id: "sess-expired-idle-" + randHex(4), cwd: t.TempDir(), createdAt: now.Add(-3 * time.Hour), lastUsed: now.Add(-3 * time.Hour)}
	expiredBusy := &session{id: "sess-expired-busy-" + randHex(4), cwd: t.TempDir(), createdAt: now.Add(-3 * time.Hour), lastUsed: now.Add(-3 * time.Hour)}
	freshIdle := &session{id: "sess-fresh-idle-" + randHex(4), cwd: t.TempDir(), createdAt: now, lastUsed: now}

	defaultRuntimeState.sessions.PutForTest(expiredIdle)
	defaultRuntimeState.sessions.PutForTest(expiredBusy)
	defaultRuntimeState.sessions.PutForTest(freshIdle)
	t.Cleanup(func() {
		defaultRuntimeState.sessions.Delete(expiredIdle.id)
		defaultRuntimeState.sessions.Delete(expiredBusy.id)
		defaultRuntimeState.sessions.Delete(freshIdle.id)
	})

	// Simulate an active command holding the session lease on expiredBusy.
	tok := <-expiredBusy.leaseChan()
	removed := cleanupIdleSessions(2 * time.Hour)
	expiredBusy.leaseChan() <- tok

	if removed < 1 {
		t.Fatalf("expected at least 1 expired idle session removed, got %d", removed)
	}
	if getSession(expiredIdle.id) != nil {
		t.Fatalf("expired idle session %s was not evicted", expiredIdle.id)
	}
	if getSession(expiredBusy.id) == nil {
		t.Fatalf("active session %s holding execMu was wrongly evicted", expiredBusy.id)
	}
	if getSession(freshIdle.id) == nil {
		t.Fatalf("fresh session %s was wrongly evicted", freshIdle.id)
	}
}

func TestUninstallGracefulShutdownAndNoPkill(t *testing.T) {
	// 1. Verify buildUninstallPlan never emits `pkill -f node-agent`.
	realPlan := buildUninstallPlan()
	for _, cmd := range realPlan.stop {
		joined := strings.Join(cmd, " ")
		if strings.Contains(joined, "pkill") {
			t.Fatalf("buildUninstallPlan must never include pkill: %v", cmd)
		}
	}

	// 2. Verify POST /uninstall enters drain, sets pendingUninstallPlan, signals graceful shutdown,
	//    and execPendingUninstall removes only the stubbed file after shutdown.
	tmpDir := t.TempDir()
	dummyFile := filepath.Join(tmpDir, "dummy-agent")
	if err := os.WriteFile(dummyFile, []byte("bin"), 0o600); err != nil {
		t.Fatal(err)
	}
	origBuilder := buildUninstallPlanFn
	buildUninstallPlanFn = func() *uninstallPlan {
		return &uninstallPlan{files: []string{dummyFile}}
	}
	t.Cleanup(func() {
		buildUninstallPlanFn = origBuilder
		takePendingUninstall()
		setGracefulShutdownCh(nil)
	})

	shutdownCh := make(chan struct{}, 1)
	setGracefulShutdownCh(shutdownCh)

	cfg := &config{token: "tok"}
	srv := httptest.NewServer(handler(cfg, time.Now()))
	defer srv.Close()

	code, res := postTestJSONURL(t, srv.URL, "tok", "/uninstall", map[string]any{})
	if code != http.StatusOK || res["ok"] != true {
		t.Fatalf("POST /uninstall got %d %+v, want 200 ok", code, res)
	}
	// Node must immediately be draining after /uninstall returns 200.
	if busy := cfg.mutationQueue.IsDraining(); busy == nil || busy.Status != http.StatusConflict || busy.ErrorCode != "node_draining" {
		t.Fatalf("expected node to be draining after /uninstall, got %+v", busy)
	}
	// Graceful shutdown signal must arrive promptly (instead of os.Exit(0) killing the test process!).
	select {
	case <-shutdownCh:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for POST /uninstall to request graceful shutdown")
	}
	// File must still exist until main() runs execPendingUninstall() post-shutdown.
	if _, err := os.Stat(dummyFile); err != nil {
		t.Fatalf("uninstall executed prematurely before graceful shutdown completed: %v", err)
	}
	execPendingUninstall()
	if _, err := os.Stat(dummyFile); !os.IsNotExist(err) {
		t.Fatalf("execPendingUninstall did not remove target file %s", dummyFile)
	}
}

func TestRootFDMetadataPreservationAndUploadTmpSymlinkSwap(t *testing.T) {
	base := t.TempDir()
	rootDir := filepath.Join(base, "root")
	outsideDir := filepath.Join(base, "outside")
	if err := os.MkdirAll(rootDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(outsideDir, 0o755); err != nil {
		t.Fatal(err)
	}

	target := filepath.Join(rootDir, "meta.txt")
	if err := os.WriteFile(target, []byte("v1"), 0o600); err != nil {
		t.Fatal(err)
	}
	if !setTestExtendedMetadata(t, target, "keep-me-fd") {
		t.Skip("filesystem does not support extended attributes / ADS")
	}

	cfg := &config{token: "tok", roots: []string{rootDir}}
	defer cfg.closeRoots()
	srv := httptest.NewServer(handler(cfg, time.Now()))
	defer srv.Close()

	// 1. /write under --root preserves extended metadata via FD/handle APIs.
	code, res := postTestJSONURL(t, srv.URL, "tok", "/write", map[string]any{
		"path":    target,
		"content": "v2",
	})
	if code != http.StatusOK {
		t.Fatalf("/write under --root failed: %d %+v", code, res)
	}
	if got, ok := readTestExtendedMetadata(target); !ok || got != "keep-me-fd" {
		t.Fatalf("extended metadata after /write under --root = (%q, %v), want (keep-me-fd, true)", got, ok)
	}

	// 2. /fs/cp under --root preserves extended metadata via FD/handle APIs.
	copied := filepath.Join(rootDir, "meta-copy.txt")
	code, res = postTestJSONURL(t, srv.URL, "tok", "/fs/cp", map[string]any{
		"src": target,
		"dst": copied,
	})
	if code != http.StatusOK {
		t.Fatalf("/fs/cp under --root failed: %d %+v", code, res)
	}
	if got, ok := readTestExtendedMetadata(copied); !ok || got != "keep-me-fd" {
		t.Fatalf("extended metadata after /fs/cp under --root = (%q, %v), want (keep-me-fd, true)", got, ok)
	}

	// 3. Replacing u.tmp with a symlink pointing outside --root before /transfer/upload/commit
	//    MUST NOT pollute the external file with xattrs/ACL or overwrite it.
	if runtime.GOOS != "windows" {
		outsideFile := filepath.Join(outsideDir, "victim.txt")
		if err := os.WriteFile(outsideFile, []byte("untouched"), 0o600); err != nil {
			t.Fatal(err)
		}
		payload := []byte("upload-v3")
		code, upStart := postTestJSONURL(t, srv.URL, "tok", "/transfer/upload/start", map[string]any{
			"path":       target,
			"totalBytes": len(payload),
		})
		if code != http.StatusOK {
			t.Fatalf("/transfer/upload/start failed: %d %+v", code, upStart)
		}
		uploadID := upStart["uploadId"].(string)
		code, res = postTestJSONURL(t, srv.URL, "tok", "/transfer/upload/part", map[string]any{
			"uploadId": uploadID,
			"offset":   0,
			"data":     base64.StdEncoding.EncodeToString(payload),
		})
		if code != http.StatusOK {
			t.Fatalf("/transfer/upload/part failed: %d %+v", code, res)
		}
		u := getTransferUpload(uploadID)
		if u == nil || u.tmp == "" {
			t.Fatalf("expected live transfer upload with tmp path")
		}
		// Swap u.tmp with a symlink pointing to outsideFile.
		if err := os.Remove(u.tmp); err != nil {
			t.Fatalf("remove u.tmp: %v", err)
		}
		if err := os.Symlink(outsideFile, u.tmp); err != nil {
			t.Fatalf("symlink u.tmp -> outsideFile: %v", err)
		}

		code, res = postTestJSONURL(t, srv.URL, "tok", "/transfer/upload/commit", map[string]any{
			"uploadId": uploadID,
		})
		if code != http.StatusForbidden {
			t.Fatalf("/transfer/upload/commit after u.tmp symlink swap got %d %+v, want 403", code, res)
		}
		if got, ok := readTestExtendedMetadata(outsideFile); ok {
			t.Fatalf("external file was polluted with extended metadata %q via u.tmp symlink!", got)
		}
		rawOutside, err := os.ReadFile(outsideFile)
		if err != nil || string(rawOutside) != "untouched" {
			t.Fatalf("external file modified: %q (%v)", string(rawOutside), err)
		}
	}
}

func TestCloseRootsReturnsErrClosedAndCleanupTransferIsolation(t *testing.T) {
	rootDir := t.TempDir()
	outsideFile := filepath.Join(t.TempDir(), "host-file.txt")
	if err := os.WriteFile(outsideFile, []byte("keep-host-file"), 0o600); err != nil {
		t.Fatal(err)
	}

	cfg := &config{roots: []string{rootDir}}
	root, _, err := cfg.openRootFor(filepath.Join(rootDir, "a.txt"))
	if err != nil {
		t.Fatalf("openRootFor before closeRoots: %v", err)
	}

	// cleanupTransferUpload MUST NOT remove host path u.tmp when u.root != nil (even if u.tmpRel == "").
	u := &transferUpload{
		root:   root,
		tmpRel: "",
		tmp:    outsideFile,
	}
	cleanupTransferUpload(u, true)
	if _, statErr := os.Stat(outsideFile); statErr != nil {
		t.Fatalf("cleanupTransferUpload removed host path %s despite u.root != nil: %v", outsideFile, statErr)
	}
	if u.tmp != "" {
		t.Fatalf("cleanupTransferUpload did not clear u.tmp: %q", u.tmp)
	}

	// After closeRoots(), openRootFor MUST fail with os.ErrClosed.
	cfg.closeRoots()
	if _, _, err := cfg.openRootFor(filepath.Join(rootDir, "a.txt")); !errors.Is(err, os.ErrClosed) {
		t.Fatalf("openRootFor after closeRoots() err = %v, want os.ErrClosed", err)
	}
}

func TestAllowlistArgvBatchBlockingCrossPlatform(t *testing.T) {
	blockedDirect := []string{
		"foo.bat",
		"foo.cmd",
		"foo.BAT",
		"foo.CMD",
		"foo.bat.",
		"foo.cmd ",
		"foo.bat. . ",
		"foo.BAT::$DATA",
		`C:\Tools\run.bat`,
		`C:\Tools\run.CMD::$DATA`,
		"C:run.bat",
		"C:run.cmd.",
		"/opt/scripts/deploy.bat",
	}
	for _, prog := range blockedDirect {
		if !isWindowsBatchProgram(prog) {
			t.Fatalf("isWindowsBatchProgram(%q) = false, want true", prog)
		}
		if err := checkAllowlistArgvBatchForOS(prog, "", "linux", nil); err == nil {
			t.Fatalf("checkAllowlistArgvBatchForOS(%q, linux) = nil, want error", prog)
		}
		if err := checkAllowlistArgvBatchForOS(prog, "", "windows", nil); err == nil {
			t.Fatalf("checkAllowlistArgvBatchForOS(%q, windows) = nil, want error", prog)
		}
	}

	allowedDirect := []string{
		"/bin/echo",
		`C:\Tools\app.exe`,
		"git",
		"foo.bat.exe",
		"batch_runner",
	}
	for _, prog := range allowedDirect {
		if isWindowsBatchProgram(prog) {
			t.Fatalf("isWindowsBatchProgram(%q) = true, want false", prog)
		}
		if err := checkAllowlistArgvBatchForOS(prog, "", "linux", nil); err != nil {
			t.Fatalf("checkAllowlistArgvBatchForOS(%q, linux) unexpectedly failed: %v", prog, err)
		}
	}

	// Windows LookPath resolving extensionless allowlisted program to .cmd/.bat MUST fail closed.
	fakeLookPath := func(name string) (string, error) {
		if name == "npm" {
			return `C:\Program Files\nodejs\npm.cmd`, nil
		}
		return `C:\Tools\` + name + `.exe`, nil
	}
	if err := checkAllowlistArgvBatchForOS("npm", "", "windows", fakeLookPath); err == nil {
		t.Fatal("checkAllowlistArgvBatchForOS(npm -> npm.cmd, windows) = nil, want error")
	}
	if err := checkAllowlistArgvBatchForOS("git", "", "windows", fakeLookPath); err != nil {
		t.Fatalf("checkAllowlistArgvBatchForOS(git -> git.exe, windows) unexpectedly failed: %v", err)
	}
	// On non-windows, LookPath is not consulted for .cmd resolution.
	if err := checkAllowlistArgvBatchForOS("npm", "", "linux", fakeLookPath); err != nil {
		t.Fatalf("checkAllowlistArgvBatchForOS(npm, linux) unexpectedly failed: %v", err)
	}

	// End-to-end HTTP 403 via /exec and /bg/start even when the .bat/.cmd path is in --allowlist.
	cfg := &config{
		token:     "tok",
		allowlist: []string{"foo.bat", "foo.cmd ", "foo.BAT::$DATA"},
	}
	srv := httptest.NewServer(handler(cfg, time.Now()))
	defer srv.Close()
	for _, prog := range cfg.allowlist {
		for _, ep := range []string{"/exec", "/bg/start"} {
			code, res := postTestJSONURL(t, srv.URL, "tok", ep, map[string]any{
				"program": prog,
				"args":    []string{"arg1"},
			})
			if code != http.StatusForbidden {
				t.Fatalf("%s argv %q got %d %+v, want 403", ep, prog, code, res)
			}
		}
	}
}

func TestDarwinUninstallBootoutUsesServiceTarget(t *testing.T) {
	// 1. Default label when plist does not exist.
	emptyHome := t.TempDir()
	planDefault := buildUninstallPlanFor("darwin", emptyHome, 501)
	wantDefault := []string{"launchctl", "bootout", "gui/501/com.node-agent"}
	if len(planDefault.stop) != 1 || !slices.Equal(planDefault.stop[0], wantDefault) {
		t.Fatalf("default darwin stop = %v, want [%v]", planDefault.stop, wantDefault)
	}

	// 2. Custom <key>Label</key> extracted from plist XML.
	customHome := t.TempDir()
	launchDir := filepath.Join(customHome, "Library", "LaunchAgents")
	if err := os.MkdirAll(launchDir, 0o755); err != nil {
		t.Fatal(err)
	}
	plistPath := filepath.Join(launchDir, "com.node-agent.plist")
	plistXML := `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.hecatos.custom-agent</string>
  <key>ProgramArguments</key>
  <array>
    <string>/opt/hecatos/node-agent</string>
    <string>--token-file</string>
    <string>/opt/hecatos/agent.token</string>
  </array>
</dict>
</plist>`
	if err := os.WriteFile(plistPath, []byte(plistXML), 0o600); err != nil {
		t.Fatal(err)
	}
	planCustom := buildUninstallPlanFor("darwin", customHome, 502)
	wantCustom := []string{"launchctl", "bootout", "gui/502/com.hecatos.custom-agent"}
	if len(planCustom.stop) != 1 || !slices.Equal(planCustom.stop[0], wantCustom) {
		t.Fatalf("custom darwin stop = %v, want [%v]", planCustom.stop, wantCustom)
	}
	if !slices.Contains(planCustom.files, "/opt/hecatos/node-agent") || !slices.Contains(planCustom.files, "/opt/hecatos/agent.token") {
		t.Fatalf("custom darwin files missing parsed bin/token: %v", planCustom.files)
	}

	// 3. Nested EnvironmentVariables dict (with nested Label & node-agent path), unrelated arrays,
	// and trailing --state-dir .../node-agent MUST NOT hijack Label or clobber bin.
	envPlist := filepath.Join(t.TempDir(), "env.plist")
	envXML := `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>EnvironmentVariables</key>
  <dict>
    <key>Label</key><string>hijack.label</string>
    <key>PATH</key><string>/Users/node-agent/.local/bin:/usr/bin</string>
    <key>FAKE</key><string>/tmp/fake/node-agent</string>
  </dict>
  <key>WatchPaths</key>
  <array>
    <string>/tmp/watch/node-agent</string>
  </array>
  <key>Label</key><string>com.node-agent</string>
  <key>ProgramArguments</key>
  <array>
    <string>/Users/alice/.local/bin/node-agent</string>
    <string>--token-file</string><string>/Users/alice/.config/node-agent.token</string>
    <string>--state-dir</string><string>/Users/alice/.config/node-agent</string>
  </array>
  <key>RunAtLoad</key><true/>
</dict>
</plist>`
	if err := os.WriteFile(envPlist, []byte(envXML), 0o600); err != nil {
		t.Fatal(err)
	}
	gotLabel, gotBin, gotToken := parseLaunchdPlist(envPlist)
	if gotLabel != "com.node-agent" || gotBin != "/Users/alice/.local/bin/node-agent" || gotToken != "/Users/alice/.config/node-agent.token" {
		t.Fatalf("parseLaunchdPlist = (%q, %q, %q)", gotLabel, gotBin, gotToken)
	}

	// 4. Custom binary name + --state-dir .../node-agent MUST NOT treat a flag value as bin.
	customBinPlist := filepath.Join(t.TempDir(), "custom-bin.plist")
	customBinXML := `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>Label</key><string>com.hecatos.wrapper</string>
  <key>ProgramArguments</key>
  <array>
    <string>/opt/hecatos/agent</string>
    <string>--state-dir</string><string>/Users/alice/.config/node-agent</string>
    <string>--token-file</string><string>/Users/alice/.config/node-agent</string>
  </array>
</dict>
</plist>`
	if err := os.WriteFile(customBinPlist, []byte(customBinXML), 0o600); err != nil {
		t.Fatal(err)
	}
	gotLabel, gotBin, gotToken = parseLaunchdPlist(customBinPlist)
	if gotLabel != "com.hecatos.wrapper" || gotBin != "" || gotToken != "/Users/alice/.config/node-agent" {
		t.Fatalf("custom-bin parseLaunchdPlist = (%q, %q, %q)", gotLabel, gotBin, gotToken)
	}
}

func TestAllowlistArgvBatchCwdRelativeCrossPlatform(t *testing.T) {
	// 1. CWD-relative program with separator (`.\build`, `./sub/build`) MUST be joined with cwd.
	var gotTarget string
	lookBat := func(target string) (string, error) {
		gotTarget = target
		return target + ".bat", nil
	}
	if err := checkAllowlistArgvBatchForOS(`.\build`, `C:\work\proj`, "windows", lookBat); err == nil {
		t.Fatal("expected .\build resolving to build.bat under cwd to be blocked")
	}
	if gotTarget != `C:\work\proj\build` {
		t.Fatalf("lookPath target = %q, want %q", gotTarget, `C:\work\proj\build`)
	}

	// Forward slash and nested subdir also join cleanly using Windows rules.
	if err := checkAllowlistArgvBatchForOS(`./sub/build`, `C:\work\proj\`, "windows", func(target string) (string, error) {
		gotTarget = target
		return target + ".cmd", nil
	}); err == nil {
		t.Fatal("expected ./sub/build resolving to build.cmd under cwd to be blocked")
	}
	if gotTarget != `C:\work\proj\sub\build` {
		t.Fatalf("lookPath target = %q, want %q", gotTarget, `C:\work\proj\sub\build`)
	}

	// 2. exec.ErrDot with non-empty resolved .bat MUST still be blocked.
	if err := checkAllowlistArgvBatchForOS(`.\build`, "", "windows", func(target string) (string, error) {
		gotTarget = target
		return `.\build.bat`, exec.ErrDot
	}); err == nil {
		t.Fatal("expected exec.ErrDot resolving to .\\build.bat to be blocked")
	}
	if gotTarget != `.\build` {
		t.Fatalf("empty-cwd lookPath target = %q, want %q", gotTarget, `.\build`)
	}

	// 3. build.exe ahead of build.bat in PATHEXT -> allowed (no false positive).
	if err := checkAllowlistArgvBatchForOS(`.\build`, `C:\work\proj`, "windows", func(target string) (string, error) {
		gotTarget = target
		return target + ".exe", nil
	}); err != nil {
		t.Fatalf("expected build.exe resolution to be allowed, got: %v", err)
	}
	if gotTarget != `C:\work\proj\build` {
		t.Fatalf("exe lookPath target = %q, want %q", gotTarget, `C:\work\proj\build`)
	}

	// 4. Drive-prefixed, root-relative, UNC, and bare names MUST NOT be joined with cwd.
	unjoinedCases := []string{
		`C:build`,
		`C:\dir\build`,
		`\build`,
		`/build`,
		`\\server\share\build`,
		`build`,
	}
	for _, prog := range unjoinedCases {
		gotTarget = ""
		err := checkAllowlistArgvBatchForOS(prog, `C:\work\proj`, "windows", func(target string) (string, error) {
			gotTarget = target
			return `C:\Tools\safe.exe`, nil
		})
		if err != nil {
			t.Fatalf("checkAllowlistArgvBatchForOS(%q) unexpected error: %v", prog, err)
		}
		if gotTarget != prog {
			t.Fatalf("program %q was wrongly joined with cwd: lookPath saw %q, want %q", prog, gotTarget, prog)
		}
	}

	// 5. PATHEXT fallback probe: respects PATHEXT order (.exe before .bat -> allow; .bat before .exe -> block).
	tmp := t.TempDir()
	base := filepath.Join(tmp, "build")
	if err := os.WriteFile(base+".exe", []byte("exe"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(base+".bat", []byte("@echo hi"), 0o600); err != nil {
		t.Fatal(err)
	}
	if probeWindowsPathExtBatch(base, ".COM;.EXE;.BAT;.CMD", os.Stat) {
		t.Fatal("probeWindowsPathExtBatch returned true when build.exe precedes build.bat in PATHEXT")
	}
	if !probeWindowsPathExtBatch(base, ".BAT;.EXE", os.Stat) {
		t.Fatal("probeWindowsPathExtBatch returned false when build.bat precedes build.exe in PATHEXT")
	}
	if err := os.Remove(base + ".exe"); err != nil {
		t.Fatal(err)
	}
	if !probeWindowsPathExtBatch(base, "", os.Stat) {
		t.Fatal("probeWindowsPathExtBatch returned false when only build.bat exists under default PATHEXT")
	}
}

func TestLinuxSystemdUninstallRunsDaemonReloadBeforeStop(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Linux systemd uninstall plan test")
	}
	// 1. System-level unit: daemon-reload MUST precede stop (without --user).
	sysDir := t.TempDir()
	sysUnit := filepath.Join(sysDir, "node-agent.service")
	if err := os.WriteFile(sysUnit, []byte("[Service]\nExecStart=/usr/local/bin/node-agent --token-file /etc/node-agent.token\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	planSys := buildUninstallPlanForWithSysUnit("linux", t.TempDir(), 0, sysUnit)
	if !slices.Contains(planSys.files, sysUnit) {
		t.Fatalf("system plan missing unit file %s: %v", sysUnit, planSys.files)
	}
	wantSysDisable := [][]string{{"systemctl", "disable", "node-agent"}}
	wantSysStop := [][]string{
		{"systemctl", "daemon-reload"},
		{"systemctl", "stop", "node-agent"},
	}
	if len(planSys.disable) != len(wantSysDisable) || !slices.Equal(planSys.disable[0], wantSysDisable[0]) {
		t.Fatalf("system disable = %v, want %v", planSys.disable, wantSysDisable)
	}
	if len(planSys.stop) != len(wantSysStop) || !slices.Equal(planSys.stop[0], wantSysStop[0]) || !slices.Equal(planSys.stop[1], wantSysStop[1]) {
		t.Fatalf("system stop = %v, want %v", planSys.stop, wantSysStop)
	}

	// 2. User-level unit: --user daemon-reload MUST precede --user stop.
	userHome := t.TempDir()
	userUnit := filepath.Join(userHome, ".config", "systemd", "user", "node-agent.service")
	if err := os.MkdirAll(filepath.Dir(userUnit), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(userUnit, []byte("[Service]\nExecStart=/home/u/.local/bin/node-agent\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	missingSys := filepath.Join(t.TempDir(), "nonexistent.service")
	planUser := buildUninstallPlanForWithSysUnit("linux", userHome, 1000, missingSys)
	if !slices.Contains(planUser.files, userUnit) {
		t.Fatalf("user plan missing unit file %s: %v", userUnit, planUser.files)
	}
	wantUserDisable := [][]string{{"systemctl", "--user", "disable", "node-agent"}}
	wantUserStop := [][]string{
		{"systemctl", "--user", "daemon-reload"},
		{"systemctl", "--user", "stop", "node-agent"},
	}
	if len(planUser.disable) != len(wantUserDisable) || !slices.Equal(planUser.disable[0], wantUserDisable[0]) {
		t.Fatalf("user disable = %v, want %v", planUser.disable, wantUserDisable)
	}
	if len(planUser.stop) != len(wantUserStop) || !slices.Equal(planUser.stop[0], wantUserStop[0]) || !slices.Equal(planUser.stop[1], wantUserStop[1]) {
		t.Fatalf("user stop = %v, want %v", planUser.stop, wantUserStop)
	}

	// 3. Nohup fallback: no systemd commands emitted.
	planNohup := buildUninstallPlanForWithSysUnit("linux", t.TempDir(), 1000, missingSys)
	if len(planNohup.disable) != 0 || len(planNohup.stop) != 0 {
		t.Fatalf("nohup plan unexpectedly emitted systemd commands: disable=%v stop=%v", planNohup.disable, planNohup.stop)
	}
}

func TestWindowsUninstallPlanCleansWatchdogBeforeMainTask(t *testing.T) {
	home := filepath.Join(t.TempDir(), "winhome")
	plan := buildUninstallPlanFor("windows", home, 0)

	wantWatchdogFile := filepath.Join(home, ".local", "bin", "node-agent-watchdog.vbs")
	if !slices.Contains(plan.files, wantWatchdogFile) {
		t.Fatalf("windows uninstall plan missing watchdog file %q: %v", wantWatchdogFile, plan.files)
	}
	wantExe := filepath.Join(home, ".local", "bin", "node-agent.exe")
	if !slices.Contains(plan.files, wantExe) {
		t.Fatalf("windows uninstall plan missing binary %q: %v", wantExe, plan.files)
	}

	wantDisable := []string{"schtasks", "/Delete", "/TN", "node-agent-watchdog", "/F"}
	if len(plan.disable) != 1 || !slices.Equal(plan.disable[0], wantDisable) {
		t.Fatalf("windows uninstall disable = %v, want [%v]", plan.disable, wantDisable)
	}
	wantStop := []string{"schtasks", "/Delete", "/TN", "node-agent", "/F"}
	if len(plan.stop) != 1 || !slices.Equal(plan.stop[0], wantStop) {
		t.Fatalf("windows uninstall stop = %v, want [%v]", plan.stop, wantStop)
	}
}
