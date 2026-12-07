package brainservice

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/hashicorp/raft"
)

const (
	raftTLSHandshakeTimeout     = 5 * time.Second
	maxConcurrentRaftHandshakes = 64
)

type RaftTLSConfig struct {
	CertFile          string `json:"certFile,omitempty"`
	KeyFile           string `json:"keyFile,omitempty"`
	CAFile            string `json:"caFile,omitempty"`
	ServerName        string `json:"serverName,omitempty"`
	AllowInsecureRaft bool   `json:"allowInsecureRaft,omitempty"`
}

type HTTPTLSConfig struct {
	CertFile           string `json:"certFile,omitempty"`
	KeyFile            string `json:"keyFile,omitempty"`
	ClientCAFile       string `json:"clientCaFile,omitempty"`
	PeerCAFile         string `json:"peerCaFile,omitempty"`
	PeerClientCertFile string `json:"peerClientCertFile,omitempty"`
	PeerClientKeyFile  string `json:"peerClientKeyFile,omitempty"`
	AllowInsecureHTTP  bool   `json:"allowInsecureHttp,omitempty"`
}

func (c *RaftTLSConfig) enabled() bool {
	return c != nil && (strings.TrimSpace(c.CertFile) != "" || strings.TrimSpace(c.KeyFile) != "" || strings.TrimSpace(c.CAFile) != "" || strings.TrimSpace(c.ServerName) != "")
}

func (c *HTTPTLSConfig) Enabled() bool {
	return c != nil && (strings.TrimSpace(c.CertFile) != "" ||
		strings.TrimSpace(c.KeyFile) != "" ||
		strings.TrimSpace(c.ClientCAFile) != "" ||
		strings.TrimSpace(c.PeerCAFile) != "" ||
		strings.TrimSpace(c.PeerClientCertFile) != "" ||
		strings.TrimSpace(c.PeerClientKeyFile) != "")
}

func isLoopbackHost(host string) bool {
	h := strings.Trim(strings.ToLower(strings.TrimSpace(host)), "[]")
	if h == "" {
		return false
	}
	if h == "localhost" {
		return true
	}
	ip := net.ParseIP(h)
	return ip != nil && ip.IsLoopback()
}

func isLoopbackAddress(addr string) bool {
	host, _, err := net.SplitHostPort(strings.TrimSpace(addr))
	if err != nil {
		return false
	}
	return isLoopbackHost(host)
}

// ValidateHTTPTransportSecurity enforces fail-closed TLS for non-loopback HTTP listeners and peer URLs.
func ValidateHTTPTransportSecurity(cfg *Config) error {
	if cfg == nil {
		return nil
	}
	allowInsecure := cfg.HTTPTLS != nil && cfg.HTTPTLS.AllowInsecureHTTP
	if !allowInsecure && strings.TrimSpace(cfg.HTTPAddress) != "" && !isLoopbackAddress(cfg.HTTPAddress) {
		if cfg.HTTPTLS == nil || strings.TrimSpace(cfg.HTTPTLS.CertFile) == "" || strings.TrimSpace(cfg.HTTPTLS.KeyFile) == "" {
			return fmt.Errorf("non-loopback httpAddress %q requires httpTls certFile and keyFile (or explicit httpTls.allowInsecureHttp=true)", cfg.HTTPAddress)
		}
	}
	for _, peer := range cfg.Peers {
		rawURL := strings.TrimSpace(peer.HTTPURL)
		if rawURL == "" {
			continue
		}
		u, err := url.Parse(rawURL)
		if err != nil {
			return fmt.Errorf("invalid peer %q httpUrl %q: %w", peer.ID, peer.HTTPURL, err)
		}
		scheme := strings.ToLower(strings.TrimSpace(u.Scheme))
		if scheme != "http" && scheme != "https" {
			return fmt.Errorf("peer %q httpUrl %q must use http:// or https://", peer.ID, peer.HTTPURL)
		}
		host := strings.TrimSpace(u.Hostname())
		if host == "" {
			return fmt.Errorf("peer %q httpUrl %q is missing a host", peer.ID, peer.HTTPURL)
		}
		if !allowInsecure && scheme == "http" && !isLoopbackHost(host) {
			return fmt.Errorf("non-loopback peer %q httpUrl %q requires https:// (or explicit httpTls.allowInsecureHttp=true)", peer.ID, peer.HTTPURL)
		}
	}
	return nil
}

func validateRaftTransportSecurity(cfg *Config) error {
	if cfg.streamLayer != nil {
		return nil
	}
	if cfg.RaftTLS.enabled() {
		if strings.TrimSpace(cfg.RaftTLS.CertFile) == "" || strings.TrimSpace(cfg.RaftTLS.KeyFile) == "" || strings.TrimSpace(cfg.RaftTLS.CAFile) == "" {
			return errors.New("raftTls requires certFile, keyFile, and caFile for mutual TLS")
		}
		return nil
	}
	if cfg.RaftTLS != nil && cfg.RaftTLS.AllowInsecureRaft {
		return nil
	}
	// Fail-closed: check local raftAddress AND every peer raftAddress.
	if !isLoopbackAddress(cfg.RaftAddress) {
		return fmt.Errorf("non-loopback raftAddress %q requires raftTls (or explicit raftTls.allowInsecureRaft=true)", cfg.RaftAddress)
	}
	for _, peer := range cfg.Peers {
		if strings.TrimSpace(peer.RaftAddress) != "" && !isLoopbackAddress(peer.RaftAddress) {
			return fmt.Errorf("non-loopback peer %q raftAddress %q requires raftTls (or explicit raftTls.allowInsecureRaft=true)", peer.ID, peer.RaftAddress)
		}
	}
	return nil
}

func loadCertPool(caFile string) (*x509.CertPool, error) {
	pemBytes, err := os.ReadFile(caFile)
	if err != nil {
		return nil, fmt.Errorf("read CA file %s: %w", caFile, err)
	}
	pool := x509.NewCertPool()
	if !pool.AppendCertsFromPEM(pemBytes) {
		return nil, fmt.Errorf("no valid PEM certificates found in %s", caFile)
	}
	return pool, nil
}

// BuildHTTPServerTLSConfig builds a TLS/mTLS server config for brain-service HTTP.
func BuildHTTPServerTLSConfig(cfg *HTTPTLSConfig) (*tls.Config, error) {
	if !cfg.Enabled() {
		return nil, nil
	}
	if strings.TrimSpace(cfg.CertFile) == "" || strings.TrimSpace(cfg.KeyFile) == "" {
		return nil, errors.New("httpTls requires both certFile and keyFile")
	}
	cert, err := tls.LoadX509KeyPair(cfg.CertFile, cfg.KeyFile)
	if err != nil {
		return nil, fmt.Errorf("load httpTls keypair: %w", err)
	}
	tlsCfg := &tls.Config{
		MinVersion:   tls.VersionTLS12,
		Certificates: []tls.Certificate{cert},
	}
	if strings.TrimSpace(cfg.ClientCAFile) != "" {
		pool, err := loadCertPool(cfg.ClientCAFile)
		if err != nil {
			return nil, err
		}
		tlsCfg.ClientCAs = pool
		tlsCfg.ClientAuth = tls.RequireAndVerifyClientCert
	}
	return tlsCfg, nil
}

// BuildPeerHTTPClientTLSConfig builds a TLS/mTLS client config for peer-to-peer HTTP capability probes.
func BuildPeerHTTPClientTLSConfig(httpTLS *HTTPTLSConfig, raftTLS *RaftTLSConfig) (*tls.Config, error) {
	if !httpTLS.Enabled() {
		return nil, nil
	}
	peerCertFile := strings.TrimSpace(httpTLS.PeerClientCertFile)
	peerKeyFile := strings.TrimSpace(httpTLS.PeerClientKeyFile)
	if (peerCertFile == "") != (peerKeyFile == "") {
		return nil, errors.New("httpTls requires both peerClientCertFile and peerClientKeyFile when either is set")
	}
	tlsCfg := &tls.Config{MinVersion: tls.VersionTLS12}
	clientCAFile := strings.TrimSpace(httpTLS.ClientCAFile)
	certFile := strings.TrimSpace(httpTLS.CertFile)
	keyFile := strings.TrimSpace(httpTLS.KeyFile)
	if peerCertFile != "" {
		cert, err := tls.LoadX509KeyPair(peerCertFile, peerKeyFile)
		if err != nil {
			return nil, fmt.Errorf("load httpTls peer client keypair: %w", err)
		}
		tlsCfg.Certificates = []tls.Certificate{cert}
	} else if clientCAFile != "" && certFile != "" && keyFile != "" {
		cert, err := tls.LoadX509KeyPair(certFile, keyFile)
		if err != nil {
			return nil, fmt.Errorf("load httpTls keypair for peer client: %w", err)
		}
		tlsCfg.Certificates = []tls.Certificate{cert}
	}

	caFile := strings.TrimSpace(httpTLS.PeerCAFile)
	if caFile == "" {
		caFile = clientCAFile
	}
	if caFile == "" && raftTLS != nil {
		caFile = strings.TrimSpace(raftTLS.CAFile)
	}
	if caFile != "" {
		pool, err := loadCertPool(caFile)
		if err != nil {
			return nil, err
		}
		tlsCfg.RootCAs = pool
	}
	return tlsCfg, nil
}

type tlsRaftStreamLayer struct {
	listener     net.Listener
	advertise    net.Addr
	serverCfg    *tls.Config
	clientCfg    *tls.Config
	serverName   string
	ctx          context.Context
	cancel       context.CancelFunc
	handshakeSem chan struct{}
}

type lazyHandshakeTLSConn struct {
	*tls.Conn
	layerCtx    context.Context
	timeout     time.Duration
	hsOnce      sync.Once
	hsErr       error
	releaseOnce sync.Once
	release     func()
}

func (c *lazyHandshakeTLSConn) releaseSlot() {
	c.releaseOnce.Do(func() {
		if c.release != nil {
			c.release()
		}
	})
}

func (c *lazyHandshakeTLSConn) ensureHandshake() error {
	c.hsOnce.Do(func() {
		defer c.releaseSlot()
		ctx, cancel := context.WithTimeout(c.layerCtx, c.timeout)
		defer cancel()
		c.hsErr = c.Conn.HandshakeContext(ctx)
		if c.hsErr != nil {
			_ = c.Conn.Close()
		}
	})
	return c.hsErr
}

func (c *lazyHandshakeTLSConn) Read(p []byte) (int, error) {
	if err := c.ensureHandshake(); err != nil {
		return 0, err
	}
	return c.Conn.Read(p)
}

func (c *lazyHandshakeTLSConn) Write(p []byte) (int, error) {
	if err := c.ensureHandshake(); err != nil {
		return 0, err
	}
	return c.Conn.Write(p)
}

func (c *lazyHandshakeTLSConn) Close() error {
	c.releaseSlot()
	return c.Conn.Close()
}

func newTLSRaftStreamLayer(bindAddr string, advertise net.Addr, cfg *RaftTLSConfig) (*tlsRaftStreamLayer, error) {
	if strings.TrimSpace(cfg.CAFile) == "" {
		return nil, errors.New("raftTls requires certFile, keyFile, and caFile for mutual TLS")
	}
	cert, err := tls.LoadX509KeyPair(cfg.CertFile, cfg.KeyFile)
	if err != nil {
		return nil, fmt.Errorf("load raftTls keypair: %w", err)
	}
	pool, err := loadCertPool(cfg.CAFile)
	if err != nil {
		return nil, err
	}
	serverCfg := &tls.Config{
		MinVersion:   tls.VersionTLS12,
		Certificates: []tls.Certificate{cert},
		ClientCAs:    pool,
		ClientAuth:   tls.RequireAndVerifyClientCert,
	}
	clientCfg := &tls.Config{
		MinVersion:   tls.VersionTLS12,
		Certificates: []tls.Certificate{cert},
		RootCAs:      pool,
		ServerName:   strings.TrimSpace(cfg.ServerName),
	}
	ln, err := net.Listen("tcp", bindAddr)
	if err != nil {
		return nil, err
	}
	if advertise == nil {
		advertise = ln.Addr()
	}
	if tcpAddr, ok := advertise.(*net.TCPAddr); ok && (tcpAddr.IP == nil || tcpAddr.IP.IsUnspecified()) {
		_ = ln.Close()
		return nil, fmt.Errorf("raftTls advertise address %q cannot be unspecified", advertise.String())
	}
	ctx, cancel := context.WithCancel(context.Background())
	return &tlsRaftStreamLayer{
		listener:     ln,
		advertise:    advertise,
		serverCfg:    serverCfg,
		clientCfg:    clientCfg,
		serverName:   strings.TrimSpace(cfg.ServerName),
		ctx:          ctx,
		cancel:       cancel,
		handshakeSem: make(chan struct{}, maxConcurrentRaftHandshakes),
	}, nil
}

func (l *tlsRaftStreamLayer) Accept() (net.Conn, error) {
	for {
		raw, err := l.listener.Accept()
		if err != nil {
			return nil, err
		}
		select {
		case l.handshakeSem <- struct{}{}:
		default:
			_ = raw.Close()
			continue
		}
		return &lazyHandshakeTLSConn{
			Conn:     tls.Server(raw, l.serverCfg),
			layerCtx: l.ctx,
			timeout:  raftTLSHandshakeTimeout,
			release:  func() { <-l.handshakeSem },
		}, nil
	}
}

func (l *tlsRaftStreamLayer) Close() error {
	if l.cancel != nil {
		l.cancel()
	}
	return l.listener.Close()
}

func (l *tlsRaftStreamLayer) Addr() net.Addr {
	return l.advertise
}

func (l *tlsRaftStreamLayer) Dial(address raft.ServerAddress, timeout time.Duration) (net.Conn, error) {
	dialTimeout := timeout
	if dialTimeout <= 0 || dialTimeout > raftTLSHandshakeTimeout {
		dialTimeout = raftTLSHandshakeTimeout
	}
	raw, err := net.DialTimeout("tcp", string(address), dialTimeout)
	if err != nil {
		return nil, err
	}
	clientCfg := l.clientCfg.Clone()
	if clientCfg.ServerName == "" {
		if host, _, splitErr := net.SplitHostPort(string(address)); splitErr == nil {
			clientCfg.ServerName = strings.Trim(host, "[]")
		}
	}
	tlsConn := tls.Client(raw, clientCfg)
	hsTimeout := timeout
	if hsTimeout <= 0 || hsTimeout > raftTLSHandshakeTimeout {
		hsTimeout = raftTLSHandshakeTimeout
	}
	baseCtx := l.ctx
	if baseCtx == nil {
		baseCtx = context.Background()
	}
	ctx, cancel := context.WithTimeout(baseCtx, hsTimeout)
	err = tlsConn.HandshakeContext(ctx)
	cancel()
	if err != nil {
		_ = tlsConn.Close()
		return nil, err
	}
	return tlsConn, nil
}
