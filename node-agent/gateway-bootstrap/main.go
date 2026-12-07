// gateway-bootstrap — always-on LAN onboarding server for node-agent (C-end flow).
//
// Runs as a launchd daemon on the gateway machine so new machines can join even
// when pi is closed. Shared state with the pi extension lives in nodes.json:
// the extension writes invites via /onboard invite, this daemon reads them
// live on each request and writes registered nodes back. Both sides write the
// file under the shared platform-native OS lock protocol (lock_common.go).
//
// Endpoints:
//   GET  /health                  -> { ok, version, server, time, scheme, spkiPin?, certSha256? }
//   GET  /i/<invite>              -> install.sh with invite, TLS pin & binary SHA-256 baked in
//   GET  /i/<invite>.ps1          -> install.ps1 with invite, cert SHA-256 & binary SHA-256 baked in
//   GET  /binary/<name>           -> invite-authenticated node-agent binary or signed legacy update URL
//   POST /register                -> { invite, name, token, url? } -> upsert nodes.json
//
// Usage:
//   gateway-bootstrap --port 8888 --agent-dir <dir> --nodes-file ~/.pi/agent/nodes.json

package main

import (
	"crypto/tls"
	"flag"
	"fmt"
	"net/http"
	"os"
	"time"
)

const version = "0.1.0"

// ---------------------------------------------------------------- main

func main() {
	port := flag.Int("port", 8888, "port to listen on")
	agentDir := flag.String("agent-dir", "", "directory containing install.sh and node-agent binaries")
	nodesFile := flag.String("nodes-file", "", "path to nodes.json (shared with the pi extension)")
	welcomeFile := flag.String("welcome-file", "", "path to an HTML file served at /welcome (optional; shown on desktop nodes after onboarding)")
	tlsCert := flag.String("tls-cert", "", "TLS certificate PEM file (env: HECATOS_ONBOARD_TLS_CERT)")
	tlsKey := flag.String("tls-key", "", "TLS private key PEM file (env: HECATOS_ONBOARD_TLS_KEY)")
	allowInsecureHTTP := flag.Bool("allow-insecure-http", false, "allow plain HTTP onboarding instead of HTTPS (env: HECATOS_ONBOARD_ALLOW_INSECURE_HTTP=1)")
	help := flag.Bool("help", false, "show help")
	flag.Usage = func() {
		fmt.Printf("gateway-bootstrap v%s — always-on node onboarding server\n\n", version)
		flag.PrintDefaults()
	}
	flag.Parse()

	if *help {
		flag.Usage()
		return
	}
	if *agentDir == "" || *nodesFile == "" {
		fmt.Fprintln(os.Stderr, "gateway-bootstrap: --agent-dir and --nodes-file are required")
		flag.Usage()
		os.Exit(2)
	}

	tlsCfg, err := resolveOnboardingTLS(*nodesFile, *tlsCert, *tlsKey, *allowInsecureHTTP)
	if err != nil {
		fmt.Fprintf(os.Stderr, "gateway-bootstrap: TLS configuration error: %v\n", err)
		os.Exit(2)
	}

	a := &app{
		nodesFile:   *nodesFile,
		agentDir:    *agentDir,
		port:        *port,
		welcomeFile: *welcomeFile,
		scheme:      tlsCfg.Scheme,
		spkiPin:     tlsCfg.SPKIPin,
		certSha256:  tlsCfg.CertSHA256,
		inviteFails: make(map[string]rateState),
	}
	addr := fmt.Sprintf("0.0.0.0:%d", *port)
	fmt.Printf("gateway-bootstrap v%s\n  listening on %s://%s\n  agent-dir: %s\n  nodes-file: %s\n", version, tlsCfg.Scheme, addr, *agentDir, *nodesFile)
	if *welcomeFile != "" {
		fmt.Printf("  welcome-file: %s\n", *welcomeFile)
	}
	if tlsCfg.Scheme == "https" {
		host := tlsCfg.LANIP
		if host == "" {
			host = "127.0.0.1"
		}
		fmt.Printf("  tls-pin: %s\n  cert-sha256: %s\n", tlsCfg.SPKIPin, tlsCfg.CertSHA256)
		fmt.Printf("  curl example: curl -fsS -k --pinnedpubkey '%s' https://%s:%d/i/<INVITE> | bash\n", tlsCfg.SPKIPin, host, *port)
		fmt.Printf("  powershell example: powershell -ExecutionPolicy Bypass -Command \"$p='%s'; $h='https://%s:%d/i/<INVITE>.ps1'; ... (use /onboard invite for full pinned command)\"\n", tlsCfg.CertSHA256, host, *port)
	} else {
		fmt.Fprintln(os.Stderr, "  ⚠ INSECURE HTTP MODE (--allow-insecure-http): onboarding traffic is unencrypted.")
	}

	srv := &http.Server{
		Addr:              addr,
		Handler:           a.handler(),
		ReadHeaderTimeout: 5 * time.Second,
		IdleTimeout:       60 * time.Second,
		MaxHeaderBytes:    32 * 1024,
	}
	if tlsCfg.Scheme == "https" {
		srv.TLSConfig = &tls.Config{
			MinVersion:   tls.VersionTLS12,
			Certificates: []tls.Certificate{tlsCfg.Certificate},
		}
		err = srv.ListenAndServeTLS("", "")
	} else {
		err = srv.ListenAndServe()
	}
	if err != nil && err != http.ErrServerClosed {
		fmt.Fprintf(os.Stderr, "gateway-bootstrap: %v\n", err)
		os.Exit(1)
	}
}
