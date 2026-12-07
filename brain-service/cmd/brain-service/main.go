package main

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	brain "hecatos/brain-service"
)

func run() error {
	configPath := flag.String("config", "", "replica JSON configuration path")
	exitOnStdinEOF := flag.Bool("exit-on-stdin-eof", false, "shut down gracefully when stdin reaches EOF")
	flag.Parse()
	if *configPath == "" {
		return fmt.Errorf("-config is required")
	}
	b, err := os.ReadFile(*configPath)
	if err != nil {
		return err
	}
	var cfg brain.Config
	if err = json.Unmarshal(b, &cfg); err != nil {
		return err
	}
	cfg.BearerToken = os.Getenv("HECATOS_BRAIN_TOKEN")
	cfg.LogOutput = os.Stderr
	if cfg.HTTPAddress == "" {
		cfg.HTTPAddress = "127.0.0.1:18890"
	}
	if err := brain.ValidateHTTPTransportSecurity(&cfg); err != nil {
		return err
	}
	_, rawPort, _ := net.SplitHostPort(cfg.HTTPAddress)
	ln, err := net.Listen("tcp", cfg.HTTPAddress)
	if err != nil {
		return err
	}
	cleanupListener := true
	defer func() {
		if cleanupListener {
			_ = ln.Close()
		}
	}()
	actualHTTPAddr := ln.Addr().String()
	httpScheme := "http"
	var serveLn net.Listener = ln
	if cfg.HTTPTLS.Enabled() {
		tlsCfg, tlsErr := brain.BuildHTTPServerTLSConfig(cfg.HTTPTLS)
		if tlsErr != nil {
			return tlsErr
		}
		serveLn = tls.NewListener(ln, tlsCfg)
		httpScheme = "https"
	}
	if rawPort == "0" && len(cfg.Peers) == 1 && cfg.AllowSingleNode {
		cfg.HTTPAddress = actualHTTPAddr
		cfg.Peers[0].HTTPURL = httpScheme + "://" + actualHTTPAddr
	}
	service, err := brain.Open(cfg)
	if err != nil {
		return err
	}
	defer service.Close()
	server := &http.Server{Addr: actualHTTPAddr, Handler: service.Handler(), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 30 * time.Second, IdleTimeout: 60 * time.Second, MaxHeaderBytes: 32 << 10}
	sigCtx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	ctx, cancel := context.WithCancel(sigCtx)
	defer cancel()
	if *exitOnStdinEOF {
		go func() {
			_, _ = io.Copy(io.Discard, os.Stdin)
			cancel()
		}()
	}
	fail := make(chan error, 1)
	cleanupListener = false
	go func() { fail <- server.Serve(serveLn) }()
	readyLine, err := json.Marshal(struct {
		HTTPURL     string `json:"httpUrl"`
		RaftAddress string `json:"raftAddress"`
	}{
		HTTPURL:     httpScheme + "://" + actualHTTPAddr,
		RaftAddress: service.RaftAddress(),
	})
	if err != nil {
		_ = server.Close()
		return err
	}
	if _, err := fmt.Fprintln(os.Stdout, string(readyLine)); err != nil {
		_ = server.Close()
		return err
	}
	select {
	case err = <-fail:
		if err != http.ErrServerClosed {
			return err
		}
	case <-ctx.Done():
	}
	// Stop Raft and close the applied stream wakeup before draining HTTP.
	// Otherwise long-lived feeds keep Shutdown waiting until its deadline.
	if closeErr := service.Close(); closeErr != nil {
		return closeErr
	}
	shutdown, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err = server.Shutdown(shutdown); err != nil {
		_ = server.Close()
	}
	return err
}
func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
