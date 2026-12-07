package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

type nodeConfig struct {
	raw               map[string]json.RawMessage
	Name              string `json:"name"`
	URL               string `json:"url"`
	Token             string `json:"token"`
	Approval          bool   `json:"approval"`
	Transport         string `json:"transport,omitempty"`
	AllowInsecureHTTP bool   `json:"allowInsecureHttp,omitempty"`
}

// Preserve extension-specific fields on nodes untouched by registration.
func (n *nodeConfig) UnmarshalJSON(data []byte) error {
	type plain nodeConfig
	if err := json.Unmarshal(data, (*plain)(n)); err != nil {
		return err
	}
	return json.Unmarshal(data, &n.raw)
}
func (n nodeConfig) MarshalJSON() ([]byte, error) {
	type plain nodeConfig
	data, err := json.Marshal(plain(n))
	if err != nil {
		return nil, err
	}
	if n.raw == nil {
		return data, nil
	}
	raw := make(map[string]json.RawMessage, len(n.raw))
	for k, v := range n.raw {
		raw[k] = v
	}
	var known map[string]json.RawMessage
	if err := json.Unmarshal(data, &known); err != nil {
		return nil, err
	}
	for k, v := range known {
		raw[k] = v
	}
	return json.Marshal(raw)
}

type bootstrapConfig struct {
	Port           int              `json:"port"`
	AgentDir       string           `json:"agentDir"`
	Invites        []string         `json:"invites"`
	InviteExpiries map[string]int64 `json:"inviteExpiries,omitempty"`
	AutoStart      bool             `json:"autoStart"`
}

type nodesFile struct {
	raw       map[string]json.RawMessage
	Nodes     []nodeConfig    `json:"nodes"`
	Bootstrap bootstrapConfig `json:"bootstrap"`
}

type cachedBinarySHA struct {
	size    int64
	modTime time.Time
	sha256  string
}

type app struct {
	nodesFile   string
	agentDir    string
	port        int
	welcomeFile string
	scheme      string
	spkiPin     string
	certSha256  string
	shaCacheMu  sync.Mutex
	shaCache    map[string]cachedBinarySHA
	inviteMu    sync.Mutex
	inviteFails map[string]rateState
}

type rateState struct {
	windowStart time.Time
	failures    int
}

const (
	inviteFailureWindow = time.Minute
	inviteFailureLimit  = 20
	nodeAssetURLTTL     = 5 * time.Minute
)

// ---------------------------------------------------------------- config io

func (a *app) load() (*nodesFile, error) {
	data, err := os.ReadFile(a.nodesFile)
	if err != nil {
		if os.IsNotExist(err) {
			return &nodesFile{}, nil
		}
		return nil, err
	}
	var nf nodesFile
	if err := json.Unmarshal(data, &nf); err != nil {
		return nil, err
	}
	if err := json.Unmarshal(data, &nf.raw); err != nil {
		return nil, err
	}
	if nf.raw == nil {
		return nil, errors.New("invalid nodes config")
	}
	if nf.Nodes == nil {
		nf.Nodes = []nodeConfig{}
	}
	return &nf, nil
}

func (a *app) save(nf *nodesFile) error {
	target := a.nodesFile
	if canonical, err := filepath.EvalSymlinks(target); err == nil {
		target = canonical
	}
	dir := filepath.Dir(target)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	var data []byte
	var err error
	if nf.raw != nil {
		raw := make(map[string]json.RawMessage, len(nf.raw))
		for k, v := range nf.raw {
			raw[k] = v
		}
		raw["nodes"], err = json.Marshal(nf.Nodes)
		if err != nil {
			return err
		}
		var bootstrapRaw map[string]json.RawMessage
		if rawBoot, ok := raw["bootstrap"]; ok && len(bytes.TrimSpace(rawBoot)) > 0 && string(bytes.TrimSpace(rawBoot)) != "null" {
			if err := json.Unmarshal(rawBoot, &bootstrapRaw); err != nil {
				return err
			}
		}
		if bootstrapRaw != nil || nf.Bootstrap.Invites != nil || len(nf.Bootstrap.InviteExpiries) > 0 {
			if bootstrapRaw == nil {
				bootstrapRaw = make(map[string]json.RawMessage)
			}
			invites := nf.Bootstrap.Invites
			if invites == nil {
				invites = []string{}
			}
			bootstrapRaw["invites"], err = json.Marshal(invites)
			if err != nil {
				return err
			}
			if len(nf.Bootstrap.InviteExpiries) > 0 {
				bootstrapRaw["inviteExpiries"], err = json.Marshal(nf.Bootstrap.InviteExpiries)
				if err != nil {
					return err
				}
			} else {
				delete(bootstrapRaw, "inviteExpiries")
			}
			raw["bootstrap"], err = json.Marshal(bootstrapRaw)
			if err != nil {
				return err
			}
		}
		data, err = json.MarshalIndent(raw, "", "  ")
	} else {
		data, err = json.MarshalIndent(nf, "", "  ")
	}
	if err != nil {
		return err
	}
	f, err := os.CreateTemp(dir, ".nodes-tmp-*")
	if err != nil {
		return err
	}
	tmp := f.Name()
	defer os.Remove(tmp)
	if _, err := f.Write(append(data, '\n')); err != nil {
		f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	if err := replaceFile(tmp, target); err != nil {
		return err
	}
	return syncParentDir(target)
}

// Shared with the Pi extension: uses platform-native zero-TCP-port OS locks
// (Linux abstract Unix socket, Windows first-instance named pipe, macOS atomic
// link(2) + Unix socket liveness probe). Never removes a pre-existing legacy
// <file>.lock directory marker.
func (a *app) lockConfig() (func(), error) {
	file, err := filepath.Abs(a.nodesFile)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(filepath.Dir(file), 0o755); err != nil {
		return nil, err
	}
	if canonical, err := filepath.EvalSymlinks(file); err == nil {
		file = canonical
	} else if os.IsNotExist(err) {
		dir, err := filepath.EvalSymlinks(filepath.Dir(file))
		if err != nil {
			return nil, err
		}
		file = filepath.Join(dir, filepath.Base(file))
	} else {
		return nil, err
	}
	legacyLock := file + ".lock"
	descriptor := nodesConfigLockDescriptor(file)
	probeState := newOSLockProbeState()
	deadline := time.Now().Add(5 * time.Second)
	for {
		_, legacyErr := os.Lstat(legacyLock)
		if legacyErr != nil && !os.IsNotExist(legacyErr) {
			return nil, legacyErr
		}
		if os.IsNotExist(legacyErr) {
			unlock, busy, lockErr := tryAcquireOSLock(nodesConfigLockScope, file, file, probeState)
			if lockErr != nil {
				return nil, fmt.Errorf("nodes config lock %s: %w", descriptor, lockErr)
			}
			if !busy {
				// Migration requires all old directory-lock writers to be stopped.
				// A pre-existing legacy marker is never taken over by its age.
				_, legacyErr = os.Lstat(legacyLock)
				if os.IsNotExist(legacyErr) {
					return unlock, nil
				}
				unlock()
				if legacyErr != nil {
					return nil, legacyErr
				}
			}
		}
		if time.Now().After(deadline) {
			return nil, fmt.Errorf("nodes config locked: os lock %s (legacy marker %s); stop legacy writers before migrating", descriptor, legacyLock)
		}
		time.Sleep(25 * time.Millisecond)
	}
}

var (
	prefixTailscaleV4   = netip.MustParsePrefix("100.64.0.0/10")
	prefixAlibabaIMDSV4 = netip.MustParsePrefix("100.100.100.0/24")
	prefixTailscaleV6   = netip.MustParsePrefix("fd7a:115c:a1e0::/48")
	prefixLinkLocalV4   = netip.MustParsePrefix("169.254.0.0/16")
	prefixLinkLocalV6   = netip.MustParsePrefix("fe80::/10")
	prefixV4CompatV6    = netip.MustParsePrefix("::/96")
	awsIMDSv6Addr       = netip.MustParseAddr("fd00:ec2::254")
	tailscaleQuad100V6  = netip.MustParseAddr("fd7a:115c:a1e0::53")
)

func unbracketIPv6Host(raw string) (string, bool) {
	trimmed := strings.TrimSpace(raw)
	hasOpen := strings.HasPrefix(trimmed, "[")
	hasClose := strings.HasSuffix(trimmed, "]")
	if hasOpen != hasClose {
		return "", false
	}
	if !hasOpen {
		if strings.ContainsAny(trimmed, "[]") {
			return "", false
		}
		return trimmed, true
	}
	inner := trimmed[1 : len(trimmed)-1]
	if strings.ContainsAny(inner, "[]") {
		return "", false
	}
	addr, err := netip.ParseAddr(inner)
	if err != nil || !addr.Is6() {
		return "", false
	}
	return inner, true
}

func isValidDNSHostname(hostname string) bool {
	raw := strings.ToLower(strings.TrimSpace(hostname))
	if raw == "" || strings.ContainsAny(raw, "[]%") {
		return false
	}
	norm := strings.TrimSuffix(raw, ".")
	if len(norm) < 1 || len(norm) > 253 {
		return false
	}
	labels := strings.Split(norm, ".")
	for _, label := range labels {
		if len(label) < 1 || len(label) > 63 {
			return false
		}
		if label[0] == '-' || label[len(label)-1] == '-' || strings.HasPrefix(label, "xn--") {
			return false
		}
		for i := 0; i < len(label); i++ {
			c := label[i]
			if !((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-') {
				return false
			}
		}
	}
	tld := labels[len(labels)-1]
	if isNumericOrHexLabel(tld) {
		return false
	}
	return true
}

func isNumericOrHexLabel(label string) bool {
	if label == "" {
		return false
	}
	if strings.HasPrefix(label, "0x") {
		for i := 2; i < len(label); i++ {
			c := label[i]
			if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
				return false
			}
		}
		return true
	}
	for i := 0; i < len(label); i++ {
		if label[i] < '0' || label[i] > '9' {
			return false
		}
	}
	return true
}

func isValidRemotePort(portStr string) bool {
	if portStr == "" {
		return false
	}
	for i := 0; i < len(portStr); i++ {
		if portStr[i] < '0' || portStr[i] > '9' {
			return false
		}
	}
	n, err := strconv.Atoi(portStr)
	return err == nil && n >= 1 && n <= 65535
}

func parseRemoteAddr(remoteAddr string) (netip.Addr, bool) {
	s := strings.TrimSpace(remoteAddr)
	if s == "" {
		return netip.Addr{}, false
	}
	if strings.HasPrefix(s, "[") {
		closeIdx := strings.IndexByte(s, ']')
		if closeIdx <= 1 {
			return netip.Addr{}, false
		}
		inner := s[1:closeIdx]
		if strings.ContainsAny(inner, "[]") {
			return netip.Addr{}, false
		}
		rest := s[closeIdx+1:]
		if rest != "" {
			if !strings.HasPrefix(rest, ":") || !isValidRemotePort(rest[1:]) {
				return netip.Addr{}, false
			}
		}
		addr, err := netip.ParseAddr(inner)
		if err != nil || !addr.Is6() {
			return netip.Addr{}, false
		}
		return addr.WithZone("").Unmap(), true
	}
	if strings.ContainsAny(s, "[]") {
		return netip.Addr{}, false
	}
	firstColon := strings.IndexByte(s, ':')
	if firstColon < 0 {
		addr, err := netip.ParseAddr(s)
		if err != nil || !addr.Is4() {
			return netip.Addr{}, false
		}
		return addr, true
	}
	if strings.IndexByte(s[firstColon+1:], ':') < 0 {
		hostPart := s[:firstColon]
		portPart := s[firstColon+1:]
		if !isValidRemotePort(portPart) {
			return netip.Addr{}, false
		}
		addr, err := netip.ParseAddr(hostPart)
		if err != nil || !addr.Is4() {
			return netip.Addr{}, false
		}
		return addr, true
	}
	addr, err := netip.ParseAddr(s)
	if err != nil || !addr.Is6() {
		return netip.Addr{}, false
	}
	return addr.WithZone("").Unmap(), true
}

func isTailscaleIP(addr netip.Addr) bool {
	addr = addr.Unmap()
	if !addr.IsValid() || prefixAlibabaIMDSV4.Contains(addr) || addr == tailscaleQuad100V6 {
		return false
	}
	return prefixTailscaleV4.Contains(addr) || prefixTailscaleV6.Contains(addr)
}

func isUnsafeIP(addr netip.Addr) bool {
	addr = addr.Unmap()
	if !addr.IsValid() || addr.IsUnspecified() {
		return true
	}
	if addr.Is4() {
		v4 := addr.As4()
		if v4[0] == 0 || v4[0] >= 240 {
			return true
		}
	}
	if addr.IsMulticast() || addr.IsLinkLocalUnicast() || addr.IsLinkLocalMulticast() {
		return true
	}
	if prefixLinkLocalV4.Contains(addr) || prefixLinkLocalV6.Contains(addr) || prefixAlibabaIMDSV4.Contains(addr) {
		return true
	}
	if addr == awsIMDSv6Addr || addr == tailscaleQuad100V6 {
		return true
	}
	if prefixV4CompatV6.Contains(addr) && addr != netip.IPv6Loopback() {
		return true
	}
	return false
}

func isMetadataHostname(normHost string) bool {
	return normHost == "metadata.google.internal" ||
		strings.HasSuffix(normHost, ".metadata.google.internal") ||
		normHost == "metadata.goog" ||
		strings.HasSuffix(normHost, ".metadata.goog") ||
		normHost == "instance-data" ||
		strings.HasSuffix(normHost, ".instance-data") ||
		strings.HasSuffix(normHost, ".internal")
}

func hasControlChar(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] < 0x20 || s[i] >= 0x7f {
			return true
		}
	}
	return false
}

func extractRawAuthorityHost(rawAuth string) (string, error) {
	if rawAuth == "" {
		return "", errors.New("empty host")
	}
	if strings.HasPrefix(rawAuth, "[") {
		end := strings.IndexByte(rawAuth, ']')
		if end <= 1 {
			return "", errors.New("invalid IPv6 literal")
		}
		rest := rawAuth[end+1:]
		if rest != "" && !strings.HasPrefix(rest, ":") {
			return "", errors.New("invalid host authority")
		}
		return rawAuth[:end+1], nil
	}
	if strings.ContainsRune(rawAuth, '[') || strings.ContainsRune(rawAuth, ']') {
		return "", errors.New("invalid bracket in host")
	}
	colon := strings.IndexByte(rawAuth, ':')
	if colon < 0 {
		return rawAuth, nil
	}
	if strings.IndexByte(rawAuth[colon+1:], ':') >= 0 {
		return "", errors.New("multiple colons in non-bracketed host")
	}
	return rawAuth[:colon], nil
}

func isIPv4NumericPart(p string) bool {
	if p == "" {
		return false
	}
	if strings.HasPrefix(p, "0x") || strings.HasPrefix(p, "0X") {
		for i := 2; i < len(p); i++ {
			c := p[i]
			if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')) {
				return false
			}
		}
		return true
	}
	for i := 0; i < len(p); i++ {
		if p[i] < '0' || p[i] > '9' {
			return false
		}
	}
	return true
}

// isNonStandardNumericIPv4Host rejects hex, octal, 32-bit integer, and
// short-form IPv4 hostnames (e.g. 0xa9fea9fe, 2852039166, 0177.0.0.1, 127.1)
// on the raw authority string before URL parsers canonicalize them.
func isNonStandardNumericIPv4Host(host string) bool {
	h := strings.ToLower(strings.TrimSpace(host))
	if h == "" || strings.HasPrefix(h, "[") {
		return false
	}
	hasTrailingDot := strings.HasSuffix(h, ".")
	trimmed := strings.TrimSuffix(h, ".")
	if trimmed == "" {
		return false
	}
	parts := strings.Split(trimmed, ".")
	if len(parts) < 1 || len(parts) > 4 {
		return false
	}
	for _, p := range parts {
		if !isIPv4NumericPart(p) {
			return false
		}
	}
	if hasTrailingDot || len(parts) != 4 {
		return true
	}
	for _, p := range parts {
		if len(p) > 1 && strings.HasPrefix(p, "0") {
			return true
		}
		n, err := strconv.Atoi(p)
		if err != nil || n < 0 || n > 255 {
			return true
		}
	}
	return false
}

func shouldAllowInsecureHTTP(rawURL string) bool {
	parsed, err := url.Parse(rawURL)
	if err != nil || !strings.EqualFold(parsed.Scheme, "http") {
		return false
	}
	if isLoopbackHost(parsed.Hostname()) {
		return false
	}
	return true
}

func isTailscaleHost(host string) bool {
	trimmed := strings.ToLower(strings.TrimSpace(host))
	if trimmed == "" || strings.ContainsRune(trimmed, '%') {
		return false
	}
	if unbracketed, ok := unbracketIPv6Host(trimmed); ok {
		if addr, err := netip.ParseAddr(unbracketed); err == nil {
			return isTailscaleIP(addr)
		}
	}
	if !isValidDNSHostname(trimmed) {
		return false
	}
	norm := strings.TrimSuffix(trimmed, ".")
	return strings.HasSuffix(norm, ".ts.net") && len(norm) > len(".ts.net")
}

func validateRegistrationTransport(rawURL, transport string) error {
	parsed, err := url.Parse(rawURL)
	if err != nil || parsed.Hostname() == "" {
		return fmt.Errorf("invalid node URL: %s", rawURL)
	}
	scheme := strings.ToLower(parsed.Scheme)
	switch transport {
	case "":
		if scheme != "http" && scheme != "https" {
			return fmt.Errorf("unsupported URL protocol: %s", parsed.Scheme)
		}
		if scheme == "http" && !isLoopbackHost(parsed.Hostname()) {
			return fmt.Errorf("refusing insecure HTTP for remote node; use transport tailscale or explicit legacy-http")
		}
	case "https":
		if scheme != "https" {
			return fmt.Errorf("transport https requires an https:// URL")
		}
	case "tailscale":
		if scheme != "http" {
			return fmt.Errorf("transport tailscale requires an http:// Tailscale URL; use transport https for HTTPS")
		}
		if !isTailscaleHost(parsed.Hostname()) {
			return fmt.Errorf("transport tailscale requires a Tailscale IP or *.ts.net MagicDNS URL")
		}
	case "legacy-http":
		if scheme != "http" {
			return fmt.Errorf("transport legacy-http requires an http:// URL")
		}
	default:
		return fmt.Errorf("unsupported transport: %s", transport)
	}
	return nil
}

func validateRegistrationURL(rawURL, transport, remoteAddr string) error {
	if rawURL == "" || strings.TrimSpace(rawURL) != rawURL || hasControlChar(rawURL) {
		return fmt.Errorf("invalid node URL: %s", rawURL)
	}
	schemeEnd := strings.Index(rawURL, "://")
	if schemeEnd <= 0 {
		return fmt.Errorf("invalid node URL: %s", rawURL)
	}
	rawScheme := strings.ToLower(rawURL[:schemeEnd])
	if rawScheme != "http" && rawScheme != "https" {
		return fmt.Errorf("unsupported URL protocol: %s", rawURL[:schemeEnd])
	}
	rest := rawURL[schemeEnd+3:]
	rawAuth := rest
	if authEnd := strings.IndexAny(rest, "/?#\\"); authEnd >= 0 {
		if rest[authEnd] == '\\' {
			return fmt.Errorf("invalid node URL: %s", rawURL)
		}
		rawAuth = rest[:authEnd]
	}
	if strings.ContainsRune(rawAuth, '@') {
		return fmt.Errorf("node URL must not contain credentials")
	}
	rawHost, rawHostErr := extractRawAuthorityHost(rawAuth)
	if rawHostErr != nil {
		return fmt.Errorf("invalid node URL: %s", rawURL)
	}
	if strings.ContainsRune(rawHost, '%') {
		if strings.HasPrefix(rawHost, "[") {
			return fmt.Errorf("node URL must not contain an IPv6 zone identifier")
		}
		return fmt.Errorf("invalid node URL host: %s", rawHost)
	}
	if isNonStandardNumericIPv4Host(rawHost) {
		return fmt.Errorf("refusing non-standard numeric IPv4 host in registration URL: %s", rawHost)
	}
	if strings.ContainsRune(rawURL, '#') {
		return fmt.Errorf("node URL must not contain a fragment")
	}
	parsed, err := url.Parse(rawURL)
	if err != nil || parsed == nil {
		return fmt.Errorf("invalid node URL: %s", rawURL)
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return fmt.Errorf("unsupported URL protocol: %s", parsed.Scheme)
	}
	if parsed.User != nil {
		return fmt.Errorf("node URL must not contain credentials")
	}
	if parsed.Path != "" && parsed.Path != "/" {
		return fmt.Errorf("node URL must not contain a path")
	}
	if parsed.RawQuery != "" || parsed.ForceQuery {
		return fmt.Errorf("node URL must not contain a query string")
	}
	if parsed.Fragment != "" || parsed.RawFragment != "" {
		return fmt.Errorf("node URL must not contain a fragment")
	}
	host := parsed.Hostname()
	if host == "" {
		return fmt.Errorf("invalid node URL: %s", rawURL)
	}
	if isNonStandardNumericIPv4Host(host) {
		return fmt.Errorf("refusing non-standard numeric IPv4 host in registration URL: %s", host)
	}
	if strings.ContainsRune(host, '%') || strings.ContainsRune(parsed.Host, '%') {
		return fmt.Errorf("node URL must not contain an IPv6 zone identifier")
	}
	if strings.HasSuffix(parsed.Host, ":") {
		return fmt.Errorf("invalid node URL port: %s", rawURL)
	}
	if p := parsed.Port(); p != "" {
		port, perr := strconv.Atoi(p)
		if perr != nil || port < 1 || port > 65535 {
			return fmt.Errorf("invalid node URL port: %s", p)
		}
	}

	addr, ipErr := netip.ParseAddr(host)
	hasIP := ipErr == nil
	if hasIP {
		addr = addr.Unmap()
	}
	normHost := strings.TrimSuffix(strings.ToLower(host), ".")
	if !hasIP && !isValidDNSHostname(host) {
		return fmt.Errorf("invalid node URL host: %s", host)
	}

	if err := validateRegistrationTransport(rawURL, transport); err != nil {
		return err
	}

	peerAddr, hasPeer := parseRemoteAddr(remoteAddr)
	if !hasPeer {
		return fmt.Errorf("cannot determine registration peer IP")
	}

	// Check loopback FIRST so ::1 is allowed for loopback peers before ::/96 bans IPv4-compatible IPv6.
	targetIsLoopback := (hasIP && addr.IsLoopback()) || (!hasIP && (normHost == "localhost" || strings.HasSuffix(normHost, ".localhost")))
	if targetIsLoopback {
		if !peerAddr.IsLoopback() {
			return fmt.Errorf("refusing loopback registration URL from non-loopback peer %s", peerAddr)
		}
		return nil
	}

	if hasIP {
		if isUnsafeIP(addr) {
			return fmt.Errorf("refusing unsafe registration URL target %s", addr)
		}
	} else if isMetadataHostname(normHost) {
		return fmt.Errorf("refusing metadata hostname in registration URL: %s", host)
	}

	if peerAddr.IsLoopback() {
		return fmt.Errorf("refusing non-loopback registration URL %s from loopback peer %s", host, peerAddr)
	}

	if transport == "tailscale" {
		if !hasIP || !isTailscaleIP(addr) {
			return fmt.Errorf("transport tailscale requires a Tailscale IP literal (100.64.0.0/10 or fd7a:115c:a1e0::/48)")
		}
		if isTailscaleIP(peerAddr) && addr != peerAddr {
			return fmt.Errorf("tailscale registration URL host %s must match Tailscale peer IP %s", addr, peerAddr)
		}
		return nil
	}
	if !hasIP || addr != peerAddr {
		return fmt.Errorf("registration URL host %q must match peer IP %s", host, peerAddr)
	}
	return nil
}

func canonicalizeRegistrationURL(rawURL string) string {
	parsed, err := url.Parse(rawURL)
	if err != nil || parsed == nil {
		return rawURL
	}
	scheme := strings.ToLower(parsed.Scheme)
	host := parsed.Hostname()
	var fmtHost string
	if addr, ipErr := netip.ParseAddr(host); ipErr == nil {
		unmapped := addr.WithZone("").Unmap()
		if unmapped.Is6() {
			fmtHost = "[" + unmapped.String() + "]"
		} else {
			fmtHost = unmapped.String()
		}
	} else {
		fmtHost = strings.TrimSuffix(strings.ToLower(host), ".")
	}
	portPart := ""
	if p := parsed.Port(); p != "" {
		if portNum, perr := strconv.Atoi(p); perr == nil {
			if !((scheme == "http" && portNum == 80) || (scheme == "https" && portNum == 443)) {
				portPart = ":" + strconv.Itoa(portNum)
			}
		}
	}
	return scheme + "://" + fmtHost + portPart
}

func isLoopbackHost(host string) bool {
	trimmed := strings.ToLower(strings.TrimSpace(host))
	if trimmed == "" || strings.ContainsRune(trimmed, '%') {
		return false
	}
	if unbracketed, ok := unbracketIPv6Host(trimmed); ok {
		if addr, err := netip.ParseAddr(unbracketed); err == nil {
			return addr.Unmap().IsLoopback()
		}
	}
	if !isValidDNSHostname(trimmed) {
		return false
	}
	norm := strings.TrimSuffix(trimmed, ".")
	return norm == "localhost" || strings.HasSuffix(norm, ".localhost")
}
