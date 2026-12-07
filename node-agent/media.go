package main

// Media ticket subsystem: short-lived HMAC-signed tickets plus Range-aware
// streaming of local files over /media. Route registration lives in
// http_server.go; this file owns ticket issuance/verification and the Range
// file server.

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

const (
	mediaTicketLifetime   = 5 * time.Minute
	mediaTicketHMACDomain = "hecatos-media-ticket-v1"
)

func mediaTicketKey(secret string) []byte {
	mac := hmac.New(sha256.New, []byte(secret))
	_, _ = mac.Write([]byte(mediaTicketHMACDomain))
	return mac.Sum(nil)
}

type mediaTicketClaims struct {
	Path             string `json:"path"`
	Size             int64  `json:"size"`
	ModifiedUnixNano int64  `json:"modifiedUnixNano"`
	ExpiresAt        int64  `json:"expiresAt"`
}

var mediaMimeByExtension = map[string]string{
	".mp4":  "video/mp4",
	".webm": "video/webm",
	".mov":  "video/quicktime",
	".m4v":  "video/x-m4v",
	".ogv":  "video/ogg",
}

func mediaMimeType(path string) (string, bool) {
	mime, ok := mediaMimeByExtension[strings.ToLower(filepath.Ext(path))]
	return mime, ok
}

func mediaURLForIP(ip net.IP, port int, tlsEnabled bool) string {
	scheme := "http"
	if tlsEnabled {
		scheme = "https"
	}
	if v4 := ip.To4(); v4 != nil {
		return fmt.Sprintf("%s://%s:%d", scheme, v4.String(), port)
	}
	return fmt.Sprintf("%s://[%s]:%d", scheme, ip.String(), port)
}

func mediaAdvertisedAddresses(cfg *config) []string {
	bindHost := strings.Trim(strings.TrimSpace(cfg.host), "[]")
	if ip := net.ParseIP(bindHost); ip != nil {
		if ip.IsLoopback() {
			return nil
		}
		if !ip.IsUnspecified() {
			return []string{mediaURLForIP(ip, cfg.port, cfg.tlsEnabled)}
		}
	}

	interfaces, err := net.Interfaces()
	if err != nil {
		return nil
	}
	seen := make(map[string]struct{})
	addresses := make([]string, 0)
	for _, iface := range interfaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, addr := range addrs {
			var ip net.IP
			switch value := addr.(type) {
			case *net.IPNet:
				ip = value.IP
			case *net.IPAddr:
				ip = value.IP
			}
			if ip == nil || ip.IsLoopback() || ip.IsUnspecified() || ip.IsLinkLocalUnicast() {
				continue
			}
			url := mediaURLForIP(ip, cfg.port, cfg.tlsEnabled)
			if _, ok := seen[url]; ok {
				continue
			}
			seen[url] = struct{}{}
			addresses = append(addresses, url)
		}
	}
	sort.Strings(addresses)
	return addresses
}

func encodeMediaTicket(secret string, claims mediaTicketClaims) (string, error) {
	if secret == "" {
		return "", fmt.Errorf("media ticket secret is empty")
	}
	payload, err := json.Marshal(claims)
	if err != nil {
		return "", err
	}
	encoded := base64.RawURLEncoding.EncodeToString(payload)
	mac := hmac.New(sha256.New, mediaTicketKey(secret))
	_, _ = mac.Write([]byte(encoded))
	signature := base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
	return encoded + "." + signature, nil
}

func decodeMediaTicket(secret, ticket string) (mediaTicketClaims, error) {
	var claims mediaTicketClaims
	if secret == "" {
		return claims, fmt.Errorf("invalid media ticket secret")
	}
	parts := strings.Split(ticket, ".")
	if len(parts) != 2 || parts[0] == "" || parts[1] == "" {
		return claims, fmt.Errorf("invalid media ticket")
	}
	mac := hmac.New(sha256.New, mediaTicketKey(secret))
	_, _ = mac.Write([]byte(parts[0]))
	want, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil || !hmac.Equal(want, mac.Sum(nil)) {
		return claims, fmt.Errorf("invalid media ticket signature")
	}
	payload, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil || json.Unmarshal(payload, &claims) != nil {
		return claims, fmt.Errorf("invalid media ticket payload")
	}
	if claims.Path == "" || claims.Size <= 0 || claims.ExpiresAt <= time.Now().Unix() {
		return claims, fmt.Errorf("expired media ticket")
	}
	return claims, nil
}

func handleMediaTicket(b reqBody, cfg *config) (map[string]any, int) {
	if b.Path == nil || strings.TrimSpace(*b.Path) == "" {
		return map[string]any{"error": "path is required"}, http.StatusBadRequest
	}
	path, errmsg, status := resolveSafePath(cfg, *b.Path, true)
	if status != 0 {
		return map[string]any{"error": errmsg}, status
	}
	mimeType, ok := mediaMimeType(path)
	if !ok {
		return map[string]any{"error": "unsupported media format"}, http.StatusUnsupportedMediaType
	}
	var info os.FileInfo
	var err error
	if hasSandboxRoots(cfg) {
		root, rel, rerr := cfg.openRootFor(path)
		if rerr != nil {
			return map[string]any{"error": rerr.Error()}, http.StatusForbidden
		}
		info, err = root.Lstat(rel)
		if err == nil {
			if isLink, jerr := isRootLinkOrJunction(root, rel, info); jerr != nil || isLink {
				return map[string]any{"error": "symlinks are not permitted under --root: " + path}, http.StatusForbidden
			}
		}
	} else {
		info, err = os.Stat(path)
	}
	if err != nil {
		return map[string]any{"error": fmt.Sprintf("cannot open %s: %v", path, err)}, http.StatusNotFound
	}
	if !info.Mode().IsRegular() || info.Size() <= 0 || info.Size() > maxTransferBytes {
		return map[string]any{"error": "media file is invalid or too large"}, http.StatusBadRequest
	}
	expiresAt := time.Now().Add(mediaTicketLifetime).Unix()
	claims := mediaTicketClaims{
		Path:             path,
		Size:             info.Size(),
		ModifiedUnixNano: info.ModTime().UnixNano(),
		ExpiresAt:        expiresAt,
	}
	secret := ""
	if cfg != nil {
		secret = cfg.token
	}
	ticket, err := encodeMediaTicket(secret, claims)
	if err != nil {
		return map[string]any{"error": "cannot create media ticket: " + err.Error()}, http.StatusInternalServerError
	}
	return map[string]any{
		"ticket":     ticket,
		"mimeType":   mimeType,
		"totalBytes": info.Size(),
		"expiresAt":  expiresAt,
		"addresses":  mediaAdvertisedAddresses(cfg),
	}, http.StatusOK
}

func mediaContentDisposition(path string) string {
	name := filepath.Base(path)
	name = strings.NewReplacer("\"", "_", "\\", "_", "\r", "_", "\n", "_").Replace(name)
	if name == "" || name == "." || name == string(filepath.Separator) {
		name = "video"
	}
	return `inline; filename="` + name + `"`
}

func handleMedia(w http.ResponseWriter, r *http.Request, secret string) {
	handleMediaWithConfig(w, r, &config{token: secret})
}

func handleMediaWithConfig(w http.ResponseWriter, r *http.Request, cfg *config) {
	w.Header().Set("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS")
	w.Header().Set("Access-Control-Allow-Headers", "Range")
	w.Header().Set("Access-Control-Expose-Headers", "Accept-Ranges, Content-Length, Content-Range, Content-Type")
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		httpErr(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	secret := ""
	if cfg != nil {
		secret = cfg.token
	}
	ticket := strings.TrimSpace(r.URL.Query().Get("ticket"))
	claims, err := decodeMediaTicket(secret, ticket)
	if err != nil {
		httpErr(w, http.StatusUnauthorized, err.Error())
		return
	}
	path, errmsg, status := resolveSafePath(cfg, claims.Path, true)
	if status != 0 {
		httpErr(w, status, errmsg)
		return
	}
	mimeType, ok := mediaMimeType(path)
	if !ok {
		httpErr(w, http.StatusUnsupportedMediaType, "unsupported media format")
		return
	}
	file, err := openInRootNoSymlink(cfg, path)
	if err != nil {
		if errors.Is(err, errPathForbidden) {
			httpErr(w, http.StatusForbidden, err.Error())
			return
		}
		httpErr(w, http.StatusNotFound, "media file is no longer available")
		return
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() {
		httpErr(w, http.StatusNotFound, "media file is no longer available")
		return
	}
	if info.Size() != claims.Size || info.ModTime().UnixNano() != claims.ModifiedUnixNano {
		httpErr(w, http.StatusConflict, "media file changed; request a new ticket")
		return
	}
	w.Header().Set("Content-Type", mimeType)
	w.Header().Set("Content-Disposition", mediaContentDisposition(path))
	w.Header().Set("Cache-Control", "private, max-age=60")
	w.Header().Set("Accept-Ranges", "bytes")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	http.ServeContent(w, r, filepath.Base(path), info.ModTime(), file)
}
