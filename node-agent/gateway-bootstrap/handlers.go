package main

import (
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// ---------------------------------------------------------------- http helpers

func httpErr(w http.ResponseWriter, status int, msg string) {
	w.Header().Set("content-type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]string{"error": msg})
}

func clientIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err == nil && host != "" {
		return host
	}
	return r.RemoteAddr
}

const (
	inviteFailureMaxEntries = 4096
	inviteOverflowBucket    = "__overflow__"
)

func (a *app) pruneExpiredInviteFailuresLocked(now time.Time) {
	for address, candidate := range a.inviteFails {
		if now.Sub(candidate.windowStart) >= inviteFailureWindow {
			delete(a.inviteFails, address)
		}
	}
}

func (a *app) recordInviteFailure(r *http.Request) bool {
	now := time.Now()
	a.inviteMu.Lock()
	defer a.inviteMu.Unlock()
	if a.inviteFails == nil {
		a.inviteFails = make(map[string]rateState)
	}
	key := clientIP(r)
	if _, exists := a.inviteFails[key]; !exists && len(a.inviteFails) >= inviteFailureMaxEntries {
		a.pruneExpiredInviteFailuresLocked(now)
		if len(a.inviteFails) >= inviteFailureMaxEntries {
			key = inviteOverflowBucket
		}
	}
	state := a.inviteFails[key]
	if state.windowStart.IsZero() || now.Sub(state.windowStart) >= inviteFailureWindow {
		state = rateState{windowStart: now}
	}
	if state.failures >= inviteFailureLimit {
		a.inviteFails[key] = state
		return false
	}
	state.failures++
	a.inviteFails[key] = state
	return true
}

func (a *app) inviteRateLimited(r *http.Request) bool {
	now := time.Now()
	key := clientIP(r)
	a.inviteMu.Lock()
	defer a.inviteMu.Unlock()
	state, ok := a.inviteFails[key]
	if !ok && len(a.inviteFails) >= inviteFailureMaxEntries {
		state, ok = a.inviteFails[inviteOverflowBucket]
		key = inviteOverflowBucket
	}
	if !ok {
		return false
	}
	if now.Sub(state.windowStart) >= inviteFailureWindow {
		delete(a.inviteFails, key)
		return false
	}
	return state.failures >= inviteFailureLimit
}

func (a *app) inviteValid(r *http.Request, bootstrap bootstrapConfig, code string, requireHeader bool) bool {
	if a.inviteRateLimited(r) {
		return false
	}
	if code == "" || (requireHeader && r.Header.Get("X-Onboard-Invite") != code) {
		a.recordInviteFailure(r)
		return false
	}
	allowed := false
	for _, invite := range bootstrap.Invites {
		if hmac.Equal([]byte(invite), []byte(code)) {
			allowed = true
			break
		}
	}
	if allowed {
		if exp, ok := bootstrap.InviteExpiries[code]; ok && exp <= time.Now().UnixMilli() {
			allowed = false
		}
	}
	if !allowed {
		a.recordInviteFailure(r)
	}
	return allowed
}

func nodeAssetMessage(node, binary, exp string) string {
	return "node-update\n" + node + "\n" + binary + "\n" + exp
}

func nodeAssetSignature(token, node, binary, exp string) string {
	h := hmac.New(sha256.New, []byte(token))
	_, _ = h.Write([]byte(nodeAssetMessage(node, binary, exp)))
	return hex.EncodeToString(h.Sum(nil))
}

func verifyNodeAsset(nf *nodesFile, node, binary, exp, signature string) bool {
	if node == "" || binary == "" || signature == "" {
		return false
	}
	expires, err := strconv.ParseInt(exp, 10, 64)
	if err != nil || expires <= time.Now().Unix() || expires > time.Now().Add(nodeAssetURLTTL).Unix() {
		return false
	}
	for _, candidate := range nf.Nodes {
		if candidate.Name != node {
			continue
		}
		expected := nodeAssetSignature(candidate.Token, node, binary, exp)
		provided, err := hex.DecodeString(signature)
		if err != nil {
			return false
		}
		want, err := hex.DecodeString(expected)
		if err != nil || len(provided) != len(want) {
			return false
		}
		return hmac.Equal(provided, want)
	}
	return false
}

var binName = regexp.MustCompile(`^node-agent-(linux|darwin|windows)-(amd64|arm64)(\.exe)?$`)
var safeServerHostRe = regexp.MustCompile(`^(?:\[[0-9a-fA-F:.]+\]|[A-Za-z0-9.-]+)(?::(\d{1,5}))?$`)

func isSafeServerHost(host string) bool {
	host = strings.TrimSpace(host)
	matches := safeServerHostRe.FindStringSubmatch(host)
	if matches == nil {
		return false
	}
	if matches[1] != "" {
		if len(matches[1]) > 1 && strings.HasPrefix(matches[1], "0") {
			return false
		}
		port, err := strconv.Atoi(matches[1])
		if err != nil || port < 1 || port > 65535 {
			return false
		}
	}
	u, err := url.Parse("http://" + host)
	if err != nil || u.Host != host || u.Hostname() == "" || u.User != nil || u.Path != "" || u.RawQuery != "" || u.Fragment != "" {
		return false
	}
	if strings.HasPrefix(host, "[") {
		addr, err := netip.ParseAddr(u.Hostname())
		if err != nil || !addr.Is6() {
			return false
		}
	}
	return true
}

func (a *app) effectiveScheme() string {
	if a.scheme == "https" || a.scheme == "http" {
		return a.scheme
	}
	return "http"
}

type platformBinarySpec struct {
	filename    string
	placeholder string
}

var platformBinarySpecs = []platformBinarySpec{
	{"node-agent-linux-amd64", "{{SHA256_LINUX_AMD64}}"},
	{"node-agent-linux-arm64", "{{SHA256_LINUX_ARM64}}"},
	{"node-agent-darwin-amd64", "{{SHA256_DARWIN_AMD64}}"},
	{"node-agent-darwin-arm64", "{{SHA256_DARWIN_ARM64}}"},
	{"node-agent-windows-amd64.exe", "{{SHA256_WINDOWS_AMD64}}"},
	{"node-agent-windows-arm64.exe", "{{SHA256_WINDOWS_ARM64}}"},
}

func (a *app) binarySHA256(name string) string {
	path := filepath.Join(a.agentDir, name)
	info, err := os.Stat(path)
	if err != nil || !info.Mode().IsRegular() {
		a.shaCacheMu.Lock()
		if a.shaCache != nil {
			delete(a.shaCache, name)
		}
		a.shaCacheMu.Unlock()
		return ""
	}
	a.shaCacheMu.Lock()
	if a.shaCache != nil {
		if cached, ok := a.shaCache[name]; ok && cached.size == info.Size() && cached.modTime.Equal(info.ModTime()) {
			a.shaCacheMu.Unlock()
			return cached.sha256
		}
	}
	a.shaCacheMu.Unlock()

	f, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil || !st.Mode().IsRegular() {
		return ""
	}
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return ""
	}
	sum := hex.EncodeToString(h.Sum(nil))
	a.shaCacheMu.Lock()
	if a.shaCache == nil {
		a.shaCache = make(map[string]cachedBinarySHA, len(platformBinarySpecs))
	}
	a.shaCache[name] = cachedBinarySHA{
		size:    st.Size(),
		modTime: st.ModTime(),
		sha256:  sum,
	}
	a.shaCacheMu.Unlock()
	return sum
}

func (a *app) renderScript(w http.ResponseWriter, server, invite, scriptName, contentType string) {
	script, err := os.ReadFile(filepath.Join(a.agentDir, scriptName))
	if err != nil {
		httpErr(w, http.StatusInternalServerError, scriptName+" not found in agentDir ("+a.agentDir+")")
		return
	}
	replacements := []string{
		"{{SERVER}}", server,
		"{{SCHEME}}", a.effectiveScheme(),
		"{{TLS_PIN}}", a.spkiPin,
		"{{CERT_SHA256}}", a.certSha256,
	}
	if invite != "" {
		replacements = append(replacements, "{{INVITE}}", invite)
	}
	for _, spec := range platformBinarySpecs {
		replacements = append(replacements, spec.placeholder, a.binarySHA256(spec.filename))
	}
	out := strings.NewReplacer(replacements...).Replace(string(script))
	w.Header().Set("content-type", contentType)
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write([]byte(out))
}

// ---------------------------------------------------------------- handlers

func (a *app) handler() http.Handler {
	mux := http.NewServeMux()

	mux.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("content-type", "application/json; charset=utf-8")
		resp := map[string]any{
			"ok":      true,
			"version": version,
			"server":  "gateway-bootstrap",
			"time":    time.Now().Unix(),
			"scheme":  a.effectiveScheme(),
		}
		if a.spkiPin != "" {
			resp["spkiPin"] = a.spkiPin
		}
		if a.certSha256 != "" {
			resp["certSha256"] = a.certSha256
		}
		_ = json.NewEncoder(w).Encode(resp)
	})

	mux.HandleFunc("/install", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			httpErr(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		httpErr(w, http.StatusGone, "此安装入口已停用，请改用 /i/<邀请码>。")
	})

	mux.HandleFunc("/install.ps1", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			httpErr(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		httpErr(w, http.StatusGone, "此安装入口已停用，请改用 /i/<邀请码>.ps1。")
	})

	mux.HandleFunc("/i/", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			httpErr(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		code := strings.TrimPrefix(r.URL.Path, "/i/")
		scriptName := "install.sh"
		if strings.HasSuffix(code, ".ps1") {
			code = strings.TrimSuffix(code, ".ps1")
			scriptName = "install.ps1"
		}
		nf, err := a.load()
		if err != nil || !a.inviteValid(r, nf.Bootstrap, code, false) {
			httpErr(w, http.StatusForbidden, "invalid invite code")
			return
		}
		serverHost := strings.TrimSpace(r.Host)
		if !isSafeServerHost(serverHost) {
			httpErr(w, http.StatusBadRequest, "invalid Host header")
			return
		}
		a.renderScript(w, serverHost, code, scriptName, "text/plain; charset=utf-8")
	})

	mux.HandleFunc("/binary/", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			httpErr(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		name := strings.TrimPrefix(r.URL.Path, "/binary/")
		nf, err := a.load()
		if err != nil {
			httpErr(w, http.StatusInternalServerError, "cannot read nodes file: "+err.Error())
			return
		}
		invite := r.Header.Get("X-Onboard-Invite")
		authorized := invite != "" && a.inviteValid(r, nf.Bootstrap, invite, true)
		if !authorized {
			authorized = verifyNodeAsset(nf, r.URL.Query().Get("node"), name, r.URL.Query().Get("exp"), r.URL.Query().Get("sig"))
		}
		if !authorized {
			httpErr(w, http.StatusForbidden, "onboarding authorization required")
			return
		}
		if !binName.MatchString(name) {
			httpErr(w, http.StatusNotFound, "unknown binary")
			return
		}
		file := filepath.Join(a.agentDir, name)
		f, err := os.Open(file)
		if err != nil {
			httpErr(w, http.StatusNotFound, "not built: "+name+" (run build-all.sh)")
			return
		}
		defer f.Close()
		info, err := f.Stat()
		if err != nil || !info.Mode().IsRegular() {
			httpErr(w, http.StatusNotFound, "not built: "+name+" (run build-all.sh)")
			return
		}
		w.Header().Set("content-type", "application/octet-stream")
		http.ServeContent(w, r, name, info.ModTime(), f)
	})

	mux.HandleFunc("/welcome", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			httpErr(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		nf, err := a.load()
		if err != nil || !a.inviteValid(r, nf.Bootstrap, r.Header.Get("X-Onboard-Invite"), true) {
			httpErr(w, http.StatusForbidden, "onboarding authorization required")
			return
		}
		if a.welcomeFile == "" {
			httpErr(w, http.StatusNotFound, "welcome file not configured")
			return
		}
		data, err := os.ReadFile(a.welcomeFile)
		if err != nil {
			httpErr(w, http.StatusNotFound, "welcome file unreadable: "+err.Error())
			return
		}
		w.Header().Set("content-type", "text/html; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(data)
	})

	mux.HandleFunc("/register", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			httpErr(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		var body struct {
			Invite    string `json:"invite"`
			Name      string `json:"name"`
			Token     string `json:"token"`
			URL       string `json:"url"`
			Transport string `json:"transport"`
		}
		r.Body = http.MaxBytesReader(w, r.Body, 64*1024)
		raw, err := io.ReadAll(r.Body)
		if err != nil {
			var tooLarge *http.MaxBytesError
			if errors.As(err, &tooLarge) {
				httpErr(w, http.StatusRequestEntityTooLarge, "request body too large")
				return
			}
			httpErr(w, http.StatusBadRequest, "invalid JSON body")
			return
		}
		if err := json.Unmarshal(raw, &body); err != nil {
			httpErr(w, http.StatusBadRequest, "invalid JSON body")
			return
		}
		unlock, err := a.lockConfig()
		if err != nil {
			httpErr(w, http.StatusServiceUnavailable, err.Error())
			return
		}
		defer unlock()
		nf, err := a.load()
		if err != nil {
			httpErr(w, http.StatusInternalServerError, "cannot read nodes file: "+err.Error())
			return
		}
		if !a.inviteValid(r, nf.Bootstrap, body.Invite, true) {
			httpErr(w, http.StatusForbidden, "invalid invite code")
			return
		}
		if body.Token == "" {
			httpErr(w, http.StatusBadRequest, "token is required")
			return
		}
		name := sanitizeName(body.Name)
		peerAddr, hasPeer := parseRemoteAddr(r.RemoteAddr)
		if !hasPeer {
			httpErr(w, http.StatusBadRequest, "cannot determine registration peer IP")
			return
		}
		peerIP := peerAddr.String()
		nodeURL := body.URL
		if nodeURL == "" {
			nodeURL = "http://" + net.JoinHostPort(peerIP, "18789")
		}
		if body.Transport == "tailscale" && body.URL == "" && !isTailscaleIP(peerAddr) {
			httpErr(w, http.StatusBadRequest, "transport tailscale requires a Tailscale source address or explicit Tailscale URL")
			return
		}
		if err := validateRegistrationURL(nodeURL, body.Transport, r.RemoteAddr); err != nil {
			httpErr(w, http.StatusBadRequest, err.Error())
			return
		}
		nodeURL = canonicalizeRegistrationURL(nodeURL)
		existingApproval := true
		for _, n := range nf.Nodes {
			if n.Name != name {
				continue
			}
			sameToken := n.Token != "" && body.Token != "" && subtle.ConstantTimeCompare([]byte(n.Token), []byte(body.Token)) == 1
			if !sameToken {
				httpErr(w, http.StatusConflict, fmt.Sprintf("node %q already exists and cannot be replaced", name))
				return
			}
			existingApproval = n.Approval
		}
		nodes := nf.Nodes[:0]
		for _, n := range nf.Nodes {
			if n.Name != name {
				nodes = append(nodes, n)
			}
		}
		node := nodeConfig{Name: name, URL: nodeURL, Token: body.Token, Approval: existingApproval, Transport: body.Transport}
		if body.Transport == "legacy-http" {
			node.AllowInsecureHTTP = true
		}
		nodes = append(nodes, node)
		nf.Nodes = nodes
		remainingInvites := make([]string, 0, len(nf.Bootstrap.Invites))
		for _, inv := range nf.Bootstrap.Invites {
			if inv != body.Invite {
				remainingInvites = append(remainingInvites, inv)
			}
		}
		nf.Bootstrap.Invites = remainingInvites
		delete(nf.Bootstrap.InviteExpiries, body.Invite)
		if err := a.save(nf); err != nil {
			httpErr(w, http.StatusInternalServerError, "cannot save nodes file: "+err.Error())
			return
		}
		unlock()
		// post-registration verification: can we use this token to reach the node?
		reachable, tokenOK := verifyNodeTokenForPeer(nodeURL, body.Token, clientIP(r))
		w.Header().Set("content-type", "application/json; charset=utf-8")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"ok":        true,
			"name":      name,
			"url":       nodeURL,
			"transport": body.Transport,
			"tokenHint": first6(body.Token),
			"reachable": reachable,
			"verified":  tokenOK,
		})
	})

	return mux
}

func sanitizeName(s string) string {
	var b strings.Builder
	for _, c := range strings.ToLower(s) {
		if (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-' {
			b.WriteRune(c)
		}
		if b.Len() >= 32 {
			break
		}
	}
	if b.Len() == 0 {
		return "node"
	}
	return b.String()
}

var errRegistrationDialBlocked = errors.New("dial target blocked by registration SSRF policy")

// verifyNodeToken: after upsert, confirm the gateway can actually talk to the
// node with the submitted token (retries in case the agent is still starting).
func verifyNodeToken(nodeURL, token string) (reachable, tokenOK bool) {
	return verifyNodeTokenForPeer(nodeURL, token, "127.0.0.1")
}

func checkRegistrationDialAddress(address string, peerIsLoopback, targetURLHostIsLoopback bool) error {
	dialHost, _, splitErr := net.SplitHostPort(address)
	if splitErr != nil {
		return fmt.Errorf("%w: invalid dial address %q", errRegistrationDialBlocked, address)
	}
	addr, parseErr := netip.ParseAddr(dialHost)
	if parseErr != nil {
		return fmt.Errorf("%w: invalid dial IP %q", errRegistrationDialBlocked, dialHost)
	}
	if addr.Zone() != "" {
		return fmt.Errorf("%w: IPv6 zone not permitted", errRegistrationDialBlocked)
	}
	addr = addr.Unmap()
	if addr.IsLoopback() {
		if peerIsLoopback && targetURLHostIsLoopback {
			return nil
		}
		return fmt.Errorf("%w: loopback target %s not permitted", errRegistrationDialBlocked, addr)
	}
	if targetURLHostIsLoopback {
		return fmt.Errorf("%w: loopback hostname resolved to non-loopback IP %s", errRegistrationDialBlocked, addr)
	}
	if prefixAlibabaIMDSV4.Contains(addr) || isUnsafeIP(addr) {
		return fmt.Errorf("%w: unsafe target IP %s", errRegistrationDialBlocked, addr)
	}
	return nil
}

func verifyNodeTokenForPeer(nodeURL, token, peerRemoteAddr string) (reachable, tokenOK bool) {
	parsed, err := url.Parse(nodeURL)
	if err != nil || parsed == nil || parsed.Hostname() == "" {
		return false, false
	}
	host := strings.TrimSuffix(strings.ToLower(parsed.Hostname()), ".")
	targetAddr, ipErr := netip.ParseAddr(host)
	targetURLHostIsLoopback := (ipErr == nil && targetAddr.Unmap().IsLoopback()) ||
		(ipErr != nil && (host == "localhost" || strings.HasSuffix(host, ".localhost")))
	peerAddr, hasPeer := parseRemoteAddr(peerRemoteAddr)
	peerIsLoopback := hasPeer && peerAddr.IsLoopback()

	dialer := &net.Dialer{
		Timeout: 1500 * time.Millisecond,
		Control: func(network, address string, c syscall.RawConn) error {
			return checkRegistrationDialAddress(address, peerIsLoopback, targetURLHostIsLoopback)
		},
	}
	transport := &http.Transport{
		DialContext:           dialer.DialContext,
		ForceAttemptHTTP2:     true,
		TLSHandshakeTimeout:   1500 * time.Millisecond,
		ResponseHeaderTimeout: 1500 * time.Millisecond,
	}
	// 限时探测：注册响应不能阻塞太久（Windows 客户端 Invoke-RestMethod 有超时）。
	// 3 次 × (1.5s + 0.5s) ≈ 最坏 6s；verified 只是安装时的早期告警，后续 /nodes 会实时校验。
	client := &http.Client{
		Timeout:   1500 * time.Millisecond,
		Transport: transport,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	defer client.CloseIdleConnections()
	for i := 0; i < 3; i++ {
		req, err := http.NewRequest(http.MethodGet, strings.TrimSuffix(nodeURL, "/")+"/health", nil)
		if err != nil {
			return false, false
		}
		req.Header.Set("authorization", "Bearer "+token)
		resp, err := client.Do(req)
		if err == nil {
			body := make([]byte, 64)
			_, _ = resp.Body.Read(body)
			resp.Body.Close()
			if resp.StatusCode == http.StatusOK {
				return true, true
			}
			if resp.StatusCode == http.StatusUnauthorized {
				return true, false
			}
		} else if errors.Is(err, errRegistrationDialBlocked) {
			return false, false
		}
		if i < 2 {
			time.Sleep(500 * time.Millisecond)
		}
	}
	return false, false
}

func first6(s string) string {
	if len(s) > 6 {
		return s[:6]
	}
	return s
}
