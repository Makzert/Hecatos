// node-agent — static remote execution endpoint for pi (no runtime dependencies).
// Cross-compiles to a static binary so the target machine needs no Node.js
// runtime or other interpreter.
//
// Endpoints (all except ticket-signed GET/HEAD /media require `Authorization: Bearer <token>`):
//   GET|POST /health            -> { ok, version, buildSeq, instanceId, binarySha256, journalEpoch, capabilities, hostname, os, arch, exe, uptime, mode, allowlistCount, addresses, mutationLane, runningBgCount, runningBgJobs }
//   POST /exec                  -> foreground shell or strict argv execution (mutationLane?, queueWaitMs?)
//   POST /read, /write, /edit, /list -> file operations (atomic write, expectedSha256 CAS, encoding, ACL/xattr/ADS)
//   POST /fs/stat, /fs/rm, /fs/mv, /fs/cp -> filesystem operations (confined to --root via *os.Root when set)
//   POST /session/*, /bg/*, /job/* -> stateful shell sessions, background jobs (stdin/read/kill), unified job cancel/status
//   POST /transfer/*, /media/ticket, GET|HEAD /media -> resumable upload/download and ticket-signed media streaming
//   POST /command/{head,status,list,reconcile}, /result/{status,read} -> SQLite command journal & persistent results
//   POST /update, /uninstall    -> graceful drain + self-update or uninstall (see node-agent/README.md)
//
// Flags: --port (18789) --host (127.0.0.1) --token <secret> --token-file <path>
//        --allowlist a,b,c --allowlist-file <path> --allowlist-allow-shell --allow-unrooted-allowlist --allow-env K1,K2 --root <dir>
//        --state-dir <dir> --result-budget-bytes <n> --tls-cert <pem> --tls-key <pem> --update-pubkey <hex|b64> --require-fence --fence-cluster-id <id> --help

package main

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/tls"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/signal"
	unixpath "path"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

var (
	gracefulShutdownMu sync.Mutex
	gracefulShutdownCh chan struct{}

	restartEnvTokenMu sync.Mutex
	restartEnvToken   string
)

func setRestartEnvToken(token string) {
	restartEnvTokenMu.Lock()
	restartEnvToken = token
	restartEnvTokenMu.Unlock()
}

func getRestartEnvToken() string {
	restartEnvTokenMu.Lock()
	defer restartEnvTokenMu.Unlock()
	return restartEnvToken
}

// stripEnvKey returns a copy of environ with any entry whose key matches key
// case-insensitively removed.
func stripEnvKey(environ []string, key string) []string {
	out := make([]string, 0, len(environ))
	for _, entry := range environ {
		k, _, ok := strings.Cut(entry, "=")
		if ok && strings.EqualFold(k, key) {
			continue
		}
		out = append(out, entry)
	}
	return out
}

// restartEnv returns an environment slice for self-update restarts,
// re-injecting NODE_AGENT_TOKEN only when it was originally supplied via env.
func restartEnv(base []string) []string {
	env := stripEnvKey(base, "NODE_AGENT_TOKEN")
	if tok := getRestartEnvToken(); tok != "" {
		env = append(env, "NODE_AGENT_TOKEN="+tok)
	}
	return env
}

func loadTokenConfig(tokenFlag, tokenFileFlag string) (string, bool, error) {
	var tok string
	var envToken string
	switch {
	case tokenFileFlag != "":
		data, err := os.ReadFile(tokenFileFlag)
		if err != nil {
			setRestartEnvToken("")
			_ = os.Unsetenv("NODE_AGENT_TOKEN")
			return "", false, fmt.Errorf("cannot read --token-file: %w", err)
		}
		tok = strings.TrimSpace(string(data))
		if tok == "" {
			setRestartEnvToken("")
			_ = os.Unsetenv("NODE_AGENT_TOKEN")
			return "", false, fmt.Errorf("--token-file is empty")
		}
	case tokenFlag != "":
		tok = tokenFlag
	default:
		envToken = os.Getenv("NODE_AGENT_TOKEN")
		tok = envToken
	}
	setRestartEnvToken(envToken)
	_ = os.Unsetenv("NODE_AGENT_TOKEN")
	if tok == "" {
		return randHex(24), true, nil
	}
	return tok, false, nil
}

func setGracefulShutdownCh(ch chan struct{}) {
	gracefulShutdownMu.Lock()
	gracefulShutdownCh = ch
	gracefulShutdownMu.Unlock()
}

func requestGracefulShutdown() bool {
	gracefulShutdownMu.Lock()
	ch := gracefulShutdownCh
	gracefulShutdownMu.Unlock()
	if ch == nil {
		return false
	}
	select {
	case ch <- struct{}{}:
	default:
	}
	return true
}

//go:embed VERSION
var embeddedBaseVersion string

// version, buildSeq, and buildStamp are injected at build time via -ldflags (see build-all.sh).
var (
	version    = ""
	buildSeq   = "0"
	buildStamp = ""
)

func resolveBuildMetadata(embeddedBase, ldVersion, ldBuildSeq, ldBuildStamp string) (string, string) {
	resolvedVer := ldVersion
	resolvedSeq := ldBuildSeq
	// Fallback ONLY on exact empty string so whitespace "-X main.version=   "
	// or an accidentally emptied VERSION file still fails closed.
	if resolvedVer == "" {
		resolvedVer = strings.TrimSpace(embeddedBase)
	}
	if ldBuildStamp != "" {
		parts := strings.Split(ldBuildStamp, "|")
		if len(parts) == 4 && parts[0] == "hecatos-build-meta" && parts[3] == "end" {
			if _, verErr := parseSemverTriplet(parts[1]); verErr == nil {
				if seq, seqErr := parseBuildSeq(parts[2]); seqErr == nil && seq >= 1 {
					resolvedVer = parts[1]
					resolvedSeq = parts[2]
				}
			}
		}
	}
	return resolvedVer, resolvedSeq
}

func init() {
	version, buildSeq = resolveBuildMetadata(embeddedBaseVersion, version, buildSeq, buildStamp)
}

const (
	maxBody        = 1 << 20    // 1 MB request body cap
	maxOutput      = 100 * 1024 // 100 KB in-memory preview each; full streams are persisted
	maxRead        = 1 << 20    // 1 MB read cap
	defaultTimeout = 120 * time.Second
	maxTimeout     = 600 * time.Second
)

type config struct {
	port                   int
	host                   string
	token                  string
	tlsEnabled             bool
	allowlist              []string        // nil = open mode
	allowlistAllowShell    bool            // opt-in legacy shell command & Unix /session/* compat under --allowlist
	allowUnrootedAllowlist bool            // backwards-compatible flag suppressing unrooted --allowlist startup WARNING (file writes stay blocked)
	allowEnv               map[string]bool // explicit caller env override whitelist in --allowlist mode (default: none)
	roots                  []string        // normalized canonical root directories; empty = open mode
	rawRoots               []string        // cleaned absolute root directories as configured before symlink resolution
	sandboxRootsMu         sync.Mutex
	sandboxRoots           map[string]*os.Root
	sandboxRootsClosed     bool
	journal                *commandJournal
	stateDir               string
	mutationQueue          *mutationQueue
	runtime                *nodeRuntimeState
	requireFence           bool
	fenceClusterID         string
	fenceMu                sync.Mutex
	fenceWatermarks        map[string]fenceToken
	updatePubKey           ed25519.PublicKey
	updateWatermarkMu      sync.Mutex
	updateWatermark        *updateWatermarkState
}

const allowlistUnrootedWriteDeniedMsg = "file writes require --root when --allowlist is enabled"

func allowlistBlocksUnrootedWrite(cfg *config) bool {
	return cfg != nil && cfg.allowlist != nil && !hasSandboxRoots(cfg)
}

func parseAllowlistConfig(allowlistFlag, allowlistFileFlag string) ([]string, error) {
	if allowlistFlag == "" && allowlistFileFlag == "" {
		return nil, nil
	}
	allow := []string{}
	for _, e := range strings.Split(allowlistFlag, ",") {
		if e = strings.TrimSpace(e); e != "" {
			allow = append(allow, e)
		}
	}
	if allowlistFileFlag != "" {
		data, err := os.ReadFile(allowlistFileFlag)
		if err != nil {
			return nil, fmt.Errorf("cannot read --allowlist-file: %w", err)
		}
		for _, line := range strings.Split(string(data), "\n") {
			if l := strings.TrimSpace(strings.SplitN(line, "#", 2)[0]); l != "" {
				allow = append(allow, l)
			}
		}
	}
	return allow, nil
}

func validateAllowlistStartupRoots(cfg *config) string {
	if allowlistBlocksUnrootedWrite(cfg) && !cfg.allowUnrootedAllowlist {
		return "WARNING: --allowlist configured without --root; all 8 file-write/upload endpoints (/write, /edit, /fs/rm, /fs/mv, /fs/cp, /transfer/upload/start, /transfer/upload/part, /transfer/upload/commit) will return HTTP 403 until --root <dir> is configured (pass --allow-unrooted-allowlist to suppress this warning)."
	}
	return ""
}

func buildDefaultUnixPath(current, home string, includeUserLocalBin bool) string {
	rawParts := strings.Split(current, ":")
	parts := make([]string, 0, len(rawParts)+5)
	seen := make(map[string]bool, len(rawParts)+5)
	add := func(dir string) {
		if dir == "" {
			return
		}
		key := unixpath.Clean(dir)
		if seen[key] {
			return
		}
		seen[key] = true
		parts = append(parts, dir)
	}
	for _, part := range rawParts {
		add(part)
	}
	for _, dir := range []string{"/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"} {
		add(dir)
	}
	if includeUserLocalBin && home != "" && unixpath.IsAbs(home) && !strings.ContainsAny(home, ":\x00") {
		add(unixpath.Join(home, ".local", "bin"))
	}
	return strings.Join(parts, ":")
}

func randHex(n int) string {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		panic(fmt.Errorf("crypto/rand failed: %w", err))
	}
	return hex.EncodeToString(b)
}

func main() {
	code := run()
	if code == 0 {
		if err := execPendingUpdate(); err != nil {
			fmt.Fprintf(os.Stderr, "[node-agent] update exec failed: %v\n", err)
			os.Exit(1)
		}
		execPendingUninstall()
	}
	os.Exit(code)
}

func run() int {
	return runWithArgs(os.Args[1:])
}

func runWithArgs(args []string) int {
	fs := flag.NewFlagSet("node-agent", flag.ContinueOnError)
	fs.SetOutput(os.Stderr)
	port := fs.Int("port", 18789, "port to listen on")
	host := fs.String("host", "127.0.0.1", "bind address (use 0.0.0.0 for LAN)")
	token := fs.String("token", "", "bearer token (env: NODE_AGENT_TOKEN)")
	tokenFile := fs.String("token-file", "", "read token from file")
	allowlist := fs.String("allowlist", "", "comma-separated allowed commands (fail-closed, argv-only by default; empty = open mode)")
	allowlistFile := fs.String("allowlist-file", "", "read allowlist from file (# comments ignored)")
	allowlistAllowShell := fs.Bool("allowlist-allow-shell", false, "permit legacy shell command mode and Unix /session/* under --allowlist (default: argv-only)")
	allowUnrootedAllowlist := fs.Bool("allow-unrooted-allowlist", false, "suppress migration warning when starting with --allowlist without --root (file writes remain blocked)")
	allowEnvFlag := fs.String("allow-env", "", "comma-separated env variable names permitted as caller overrides in --allowlist mode (default: none)")
	var rootsFlag stringListFlag
	fs.Var(&rootsFlag, "root", "restrict file, media, transfer, update, and cwd access to directory (repeatable; forbids symlinks)")
	resultBudget := fs.Int64("result-budget-bytes", defaultResultBudget, "maximum retained result bytes (completed oldest results are reclaimed)")
	stateDir := fs.String("state-dir", "", "directory for the SQLite command journal (default: user config/node-agent)")
	tlsCert := fs.String("tls-cert", "", "TLS certificate PEM file to enable HTTPS (env: NODE_AGENT_TLS_CERT)")
	tlsKey := fs.String("tls-key", "", "TLS private key PEM file to enable HTTPS (env: NODE_AGENT_TLS_KEY)")
	updatePubKey := fs.String("update-pubkey", "", "Ed25519 public key (64-char hex or base64) required to verify /update signatures (env: HECATOS_UPDATE_PUBKEY)")
	requireFence := fs.Bool("require-fence", false, "require x-hecatos-fence header on all mutating and control endpoints")
	fenceClusterID := fs.String("fence-cluster-id", "", "pin x-hecatos-fence to a single authoritative clusterId (implies --require-fence)")
	printBuildInfo := fs.Bool("print-build-info", false, "print embedded build metadata JSON and exit")
	help := fs.Bool("help", false, "show help")
	fs.Usage = func() {
		fmt.Printf("Node Agent v%s (Go)\n\nUsage: node-agent [options]\n\n", version)
		fs.PrintDefaults()
	}
	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return 0
		}
		return 2
	}

	if *help {
		fs.Usage()
		return 0
	}
	if *printBuildInfo {
		if _, err := parseSemverTriplet(version); err != nil {
			fmt.Fprintf(os.Stderr, "invalid embedded version %q: %v\n", version, err)
			return 2
		}
		if _, err := parseBuildSeq(buildSeq); err != nil {
			fmt.Fprintf(os.Stderr, "invalid embedded buildSeq %q: %v\n", buildSeq, err)
			return 2
		}
		if err := validateBuildStamp(buildStamp, version, buildSeq); err != nil {
			fmt.Fprintf(os.Stderr, "invalid embedded build metadata: %v\n", err)
			return 2
		}
		out, err := json.Marshal(buildInfoOutput{
			Version:    version,
			BuildSeq:   buildSeq,
			OS:         runtime.GOOS,
			Arch:       runtime.GOARCH,
			BuildStamp: buildStamp,
		})
		if err != nil {
			fmt.Fprintf(os.Stderr, "marshal build metadata: %v\n", err)
			return 2
		}
		fmt.Println(string(out))
		return 0
	}

	fenceClusterIDSet := false
	updatePubKeySet := false
	fs.Visit(func(f *flag.Flag) {
		switch f.Name {
		case "fence-cluster-id":
			fenceClusterIDSet = true
		case "update-pubkey":
			updatePubKeySet = true
		}
	})

	normalizedRoots, err := normalizeRoots(rootsFlag)
	if err != nil {
		fmt.Fprintf(os.Stderr, "invalid --root: %v\n", err)
		return 2
	}
	parsedAllowEnv, err := parseAllowEnv(*allowEnvFlag)
	if err != nil {
		fmt.Fprintf(os.Stderr, "invalid --allow-env: %v\n", err)
		return 2
	}
	resolvedRequireFence, resolvedFenceClusterID, err := resolveFenceConfig(*requireFence, *fenceClusterID, fenceClusterIDSet)
	if err != nil {
		fmt.Fprintf(os.Stderr, "invalid --fence-cluster-id: %v\n", err)
		return 2
	}
	resolvedUpdatePubKey, err := resolveUpdatePubKeyConfig(*updatePubKey, updatePubKeySet)
	if err != nil {
		fmt.Fprintf(os.Stderr, "invalid --update-pubkey: %v\n", err)
		return 2
	}
	parsedAllowlist, err := parseAllowlistConfig(*allowlist, *allowlistFile)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 2
	}
	var rawRoots []string
	if len(rootsFlag) > 0 {
		rawRoots = make([]string, 0, len(rootsFlag))
		for _, r := range rootsFlag {
			rawAbs, _ := canonicalRootPair(r)
			rawRoots = append(rawRoots, rawAbs)
		}
	}
	cfg := &config{
		port:                   *port,
		host:                   *host,
		stateDir:               *stateDir,
		allowlist:              parsedAllowlist,
		allowlistAllowShell:    *allowlistAllowShell,
		allowUnrootedAllowlist: *allowUnrootedAllowlist,
		allowEnv:               parsedAllowEnv,
		roots:                  normalizedRoots,
		rawRoots:               rawRoots,
		requireFence:           resolvedRequireFence,
		fenceClusterID:         resolvedFenceClusterID,
		updatePubKey:           resolvedUpdatePubKey,
	}
	defer cfg.closeRoots()
	if runtime.GOOS != "windows" {
		// Services launched by launchd/systemd often start with a minimal PATH.
		// Append conventional package-manager locations (and ~/.local/bin in open mode)
		// after flag parsing so --allowlist isolation is preserved and Windows PATH is untouched.
		home, _ := os.UserHomeDir()
		_ = os.Setenv("PATH", buildDefaultUnixPath(os.Getenv("PATH"), home, cfg.allowlist == nil))
	}
	if warning := validateAllowlistStartupRoots(cfg); warning != "" {
		fmt.Fprintln(os.Stderr, warning)
	}
	resolvedStateDir := *stateDir
	if resolvedStateDir == "" {
		var err error
		resolvedStateDir, err = defaultStateDir()
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			return 1
		}
	}
	resolvedStateDir, err = filepath.Abs(resolvedStateDir)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	lock, err := acquireRuntimeLock(resolvedStateDir, "instance.lock")
	if err != nil {
		fmt.Fprintf(os.Stderr, "node-agent already running: %v\n", err)
		return 1
	}
	defer func() { _ = lock.Close() }()

	// Establish exclusive ownership before recovering the journal.
	listenAddr := net.JoinHostPort(cfg.host, strconv.Itoa(cfg.port))
	listener, err := net.Listen("tcp", listenAddr)
	if err != nil {
		fmt.Fprintf(os.Stderr, "listen: %v\n", err)
		return 1
	}
	defer listener.Close()
	if tcpAddr, ok := listener.Addr().(*net.TCPAddr); ok {
		cfg.port = tcpAddr.Port
	}

	initializeRunningBinaryIdentity()
	startPwshStandardProbe()
	journal, err := openCommandJournal(*stateDir)
	if err != nil {
		fmt.Fprintf(os.Stderr, "cannot open command journal: %v\n", err)
		return 2
	}
	defer journal.close()
	cfg.journal = journal
	if cfg.runtime == nil {
		cfg.runtime = newNodeRuntimeState()
	}
	if err := seedConfigUpdateWatermark(cfg); err != nil {
		fmt.Fprintf(os.Stderr, "cannot seed update watermark: %v\n", err)
		return 2
	}
	if *resultBudget <= 0 {
		fmt.Fprintln(os.Stderr, "result-budget-bytes must be positive")
		return 2
	}
	journal.resultBudget = *resultBudget
	if err := journal.gcResults(); err != nil {
		fmt.Fprintf(os.Stderr, "cannot collect result storage: %v\n", err)
		return 2
	}
	resultGCStop := make(chan struct{})
	resultGCDone := make(chan struct{})
	go func() {
		defer close(resultGCDone)
		ticker := time.NewTicker(time.Minute)
		defer ticker.Stop()
		for {
			select {
			case <-ticker.C:
				if err := journal.gcResults(); err != nil {
					fmt.Fprintf(os.Stderr, "result collection failed: %v\n", err)
				}
				cleanupExpiredTransfersWithConfig(cfg)
				cfg.runtimeState().sessions.CleanupIdle(sessionIdleTimeout)
			case <-resultGCStop:
				return
			}
		}
	}()
	defer func() { close(resultGCStop); <-resultGCDone }()

	loadedToken, generatedToken, err := loadTokenConfig(*token, *tokenFile)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 2
	}
	cfg.token = loadedToken
	if generatedToken {
		fmt.Fprintf(os.Stderr, "  Generated token (NOT persisted — pass --token on restart):\n    %s\n", cfg.token)
	}

	certPath := strings.TrimSpace(*tlsCert)
	if certPath == "" {
		certPath = strings.TrimSpace(os.Getenv("NODE_AGENT_TLS_CERT"))
	}
	keyPath := strings.TrimSpace(*tlsKey)
	if keyPath == "" {
		keyPath = strings.TrimSpace(os.Getenv("NODE_AGENT_TLS_KEY"))
	}
	if (certPath == "") != (keyPath == "") {
		fmt.Fprintf(os.Stderr, "both --tls-cert and --tls-key are required to enable HTTPS\n")
		return 2
	}
	var serveListener net.Listener = listener
	scheme := "http"
	if certPath != "" {
		cert, err := tls.LoadX509KeyPair(certPath, keyPath)
		if err != nil {
			fmt.Fprintf(os.Stderr, "cannot load TLS keypair: %v\n", err)
			return 2
		}
		serveListener = tls.NewListener(listener, &tls.Config{
			MinVersion:   tls.VersionTLS12,
			Certificates: []tls.Certificate{cert},
		})
		scheme = "https"
		cfg.tlsEnabled = true
	}

	mode := "open"
	if cfg.allowlist != nil {
		mode = "allowlist"
	}
	boundAddr := net.JoinHostPort(cfg.host, strconv.Itoa(cfg.port))
	fmt.Printf("Node Agent v%s (Go)\n", version)
	fmt.Printf("  listening on %s://%s\n", scheme, boundAddr)
	fmt.Printf("  auth: %s\n", map[bool]string{true: "token", false: "token (generated)"}[!generatedToken])
	if cfg.fenceClusterID != "" {
		fmt.Printf("  fence: required (cluster=%s)\n", cfg.fenceClusterID)
	} else {
		fmt.Printf("  fence: %s\n", map[bool]string{true: "required", false: "optional"}[cfg.requireFence])
	}
	if len(cfg.updatePubKey) > 0 {
		fmt.Printf("  update verify: ed25519\n")
	}
	fmt.Printf("  exec policy: %s", mode)
	if cfg.allowlist != nil {
		policyVariant := "argv-only"
		if cfg.allowlistAllowShell {
			policyVariant = "shell-compat"
		}
		fmt.Printf(" (%d entries, %s)", len(cfg.allowlist), policyVariant)
	}
	fmt.Println()
	if mode == "open" {
		fmt.Fprintf(os.Stderr, "  ⚠ OPEN MODE: all commands allowed (no allowlist).\n")
	}
	if cfg.allowlist == nil && !hasSandboxRoots(cfg) && len(cfg.updatePubKey) == 0 {
		fmt.Fprintf(os.Stderr, "  ⚠ Unsigned /update enabled (no --update-pubkey configured).\n")
	}
	if allowlistBlocksUnrootedWrite(cfg) && cfg.allowUnrootedAllowlist {
		fmt.Fprintf(os.Stderr, "  ⚠ --allowlist without --root (--allow-unrooted-allowlist): file write/upload endpoints are disabled.\n")
	}
	if cfg.host != "127.0.0.1" && cfg.host != "localhost" && cfg.host != "::1" {
		fmt.Fprintf(os.Stderr, "  ⚠ Bound to %s — anyone who can reach this port and knows the token can run commands.\n", cfg.host)
	}

	srv := &http.Server{
		Addr:              boundAddr,
		Handler:           handler(cfg, time.Now()),
		ReadHeaderTimeout: 5 * time.Second,
		IdleTimeout:       60 * time.Second,
		MaxHeaderBytes:    32 << 10,
	}

	serveErr := make(chan error, 1)
	go func() {
		if err := srv.Serve(serveListener); err != nil && err != http.ErrServerClosed {
			serveErr <- err
		}
	}()

	shutdownCh := make(chan struct{}, 1)
	setGracefulShutdownCh(shutdownCh)
	defer setGracefulShutdownCh(nil)

	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGINT, syscall.SIGTERM)
	defer signal.Stop(sig)
	gracefulStop := func() {
		if cfg.mutationQueue != nil {
			cfg.mutationQueue.Drain("node-agent shutting down")
		}
		killAllJobs()
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = srv.Shutdown(ctx)
		killAllJobs()
		waitBgDrain(3 * time.Second)
		stopBgJournalRetryLoop()
	}
	select {
	case err := <-serveErr:
		fmt.Fprintf(os.Stderr, "[node-agent] server error: %v\n", err)
		if cfg.mutationQueue != nil {
			cfg.mutationQueue.Drain("node-agent server error")
		}
		killAllJobs()
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		_ = srv.Shutdown(ctx)
		cancel()
		killAllJobs()
		waitBgDrain(3 * time.Second)
		stopBgJournalRetryLoop()
		return 1
	case <-shutdownCh:
		fmt.Printf("\n[node-agent] graceful handoff requested, shutting down\n")
		gracefulStop()
		return 0
	case s := <-sig:
		fmt.Printf("\n[node-agent] %s received, shutting down\n", s)
		gracefulStop()
		return 0
	}
}
