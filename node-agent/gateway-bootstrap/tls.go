package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"fmt"
	"math/big"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

const (
	onboardingCertValidity = 30 * 24 * time.Hour
	onboardingCertRenewAt  = 7 * 24 * time.Hour
	onboardingCertFileName = "onboarding-tls.crt"
	onboardingKeyFileName  = "onboarding-tls.key"
)

type onboardingTLSConfig struct {
	Scheme      string
	Certificate tls.Certificate
	SPKIPin     string
	CertSHA256  string
	LANIP       string
}

func isVirtualInterfaceName(name string) bool {
	lower := strings.ToLower(strings.TrimSpace(name))
	for _, prefix := range []string{
		"lo", "utun", "tun", "tap", "tailscale", "docker", "bridge", "br", "awdl", "llw", "veth", "virbr",
	} {
		if strings.HasPrefix(lower, prefix) {
			return true
		}
	}
	for _, sub := range []string{"openvpn", "wireguard", "zerotier", "tailscale", "vpn"} {
		if strings.Contains(lower, sub) {
			return true
		}
	}
	return false
}

func detectLANIP() string {
	ifaces, err := net.Interfaces()
	if err != nil {
		return "127.0.0.1"
	}
	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		if isVirtualInterfaceName(iface.Name) {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, addr := range addrs {
			var ip net.IP
			switch v := addr.(type) {
			case *net.IPNet:
				ip = v.IP
			case *net.IPAddr:
				ip = v.IP
			}
			if ip == nil {
				continue
			}
			v4 := ip.To4()
			if v4 == nil || v4.IsLoopback() || v4.IsUnspecified() || v4.IsLinkLocalUnicast() {
				continue
			}
			return v4.String()
		}
	}
	return "127.0.0.1"
}

func computeCertPins(leaf *x509.Certificate) (string, string) {
	spkiSum := sha256.Sum256(leaf.RawSubjectPublicKeyInfo)
	spkiPin := "sha256//" + base64.StdEncoding.EncodeToString(spkiSum[:])
	certSum := sha256.Sum256(leaf.Raw)
	certSha256 := hex.EncodeToString(certSum[:])
	return spkiPin, certSha256
}

func ipSliceContains(ips []net.IP, target net.IP) bool {
	if target == nil {
		return false
	}
	for _, ip := range ips {
		if ip.Equal(target) {
			return true
		}
	}
	return false
}

func dnsSliceContains(names []string, target string) bool {
	for _, n := range names {
		if strings.EqualFold(n, target) {
			return true
		}
	}
	return false
}

func loadValidPersistedTLS(certFile, keyFile, lanIP string, now time.Time) (tls.Certificate, *x509.Certificate, bool) {
	if runtime.GOOS != "windows" {
		st, err := os.Stat(keyFile)
		if err != nil || (st.Mode().Perm()&0o077) != 0 {
			return tls.Certificate{}, nil, false
		}
	}
	cert, err := tls.LoadX509KeyPair(certFile, keyFile)
	if err != nil || len(cert.Certificate) == 0 {
		return tls.Certificate{}, nil, false
	}
	leaf, err := x509.ParseCertificate(cert.Certificate[0])
	if err != nil {
		return tls.Certificate{}, nil, false
	}
	if now.Before(leaf.NotBefore) || leaf.NotAfter.Sub(now) < onboardingCertRenewAt {
		return tls.Certificate{}, nil, false
	}
	if !ipSliceContains(leaf.IPAddresses, net.ParseIP("127.0.0.1")) ||
		!ipSliceContains(leaf.IPAddresses, net.ParseIP("::1")) ||
		!dnsSliceContains(leaf.DNSNames, "localhost") {
		return tls.Certificate{}, nil, false
	}
	if parsedLAN := net.ParseIP(lanIP); parsedLAN != nil && !ipSliceContains(leaf.IPAddresses, parsedLAN) {
		return tls.Certificate{}, nil, false
	}
	cert.Leaf = leaf
	return cert, leaf, true
}

func writeFileAtomic0600(targetPath string, data []byte) error {
	dir := filepath.Dir(targetPath)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".onboarding-tls-*")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := replaceFile(tmpPath, targetPath); err != nil {
		return err
	}
	cleanup = false
	return syncParentDir(targetPath)
}

func generateSelfSignedCert(lanIP string, now time.Time) (tls.Certificate, *x509.Certificate, []byte, []byte, error) {
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return tls.Certificate{}, nil, nil, nil, fmt.Errorf("generate ECDSA P-256 key: %w", err)
	}
	serialLimit := new(big.Int).Lsh(big.NewInt(1), 128)
	serial, err := rand.Int(rand.Reader, serialLimit)
	if err != nil {
		return tls.Certificate{}, nil, nil, nil, fmt.Errorf("generate serial number: %w", err)
	}
	if serial.Sign() <= 0 {
		serial.SetInt64(1)
	}

	var ipSANs []net.IP
	for _, candidate := range []string{lanIP, "127.0.0.1", "::1"} {
		if ip := net.ParseIP(strings.TrimSpace(candidate)); ip != nil && !ipSliceContains(ipSANs, ip) {
			ipSANs = append(ipSANs, ip)
		}
	}

	dnsSANs := []string{"localhost"}
	if hostname, err := os.Hostname(); err == nil {
		hostname = strings.TrimSpace(hostname)
		if hostname != "" && !strings.EqualFold(hostname, "localhost") {
			dnsSANs = append(dnsSANs, hostname)
		}
	}

	tmpl := &x509.Certificate{
		SerialNumber: serial,
		Subject: pkix.Name{
			CommonName: "hecatos-gateway-bootstrap",
		},
		NotBefore:             now.Add(-5 * time.Minute),
		NotAfter:              now.Add(onboardingCertValidity),
		KeyUsage:              x509.KeyUsageDigitalSignature | x509.KeyUsageKeyEncipherment,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		BasicConstraintsValid: true,
		IPAddresses:           ipSANs,
		DNSNames:              dnsSANs,
	}

	derBytes, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &priv.PublicKey, priv)
	if err != nil {
		return tls.Certificate{}, nil, nil, nil, fmt.Errorf("create self-signed certificate: %w", err)
	}
	keyDER, err := x509.MarshalPKCS8PrivateKey(priv)
	if err != nil {
		return tls.Certificate{}, nil, nil, nil, fmt.Errorf("marshal PKCS8 private key: %w", err)
	}
	certPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: derBytes})
	keyPEM := pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: keyDER})

	cert, err := tls.X509KeyPair(certPEM, keyPEM)
	if err != nil {
		return tls.Certificate{}, nil, nil, nil, fmt.Errorf("load generated keypair: %w", err)
	}
	leaf, err := x509.ParseCertificate(derBytes)
	if err != nil {
		return tls.Certificate{}, nil, nil, nil, fmt.Errorf("parse generated certificate: %w", err)
	}
	cert.Leaf = leaf
	return cert, leaf, certPEM, keyPEM, nil
}

func resolveOnboardingTLS(nodesFile, certFlag, keyFlag string, allowInsecureFlag bool) (*onboardingTLSConfig, error) {
	certPath := strings.TrimSpace(certFlag)
	if certPath == "" {
		certPath = strings.TrimSpace(os.Getenv("HECATOS_ONBOARD_TLS_CERT"))
	}
	keyPath := strings.TrimSpace(keyFlag)
	if keyPath == "" {
		keyPath = strings.TrimSpace(os.Getenv("HECATOS_ONBOARD_TLS_KEY"))
	}
	if (certPath == "") != (keyPath == "") {
		return nil, errors.New("both --tls-cert and --tls-key are required (or set both HECATOS_ONBOARD_TLS_CERT and HECATOS_ONBOARD_TLS_KEY)")
	}
	allowInsecure := allowInsecureFlag || strings.TrimSpace(os.Getenv("HECATOS_ONBOARD_ALLOW_INSECURE_HTTP")) == "1"
	if allowInsecure {
		if certPath != "" {
			return nil, errors.New("cannot combine --allow-insecure-http with --tls-cert/--tls-key")
		}
		return &onboardingTLSConfig{
			Scheme: "http",
			LANIP:  detectLANIP(),
		}, nil
	}

	lanIP := detectLANIP()
	if certPath != "" {
		cert, err := tls.LoadX509KeyPair(certPath, keyPath)
		if err != nil {
			return nil, fmt.Errorf("cannot load TLS keypair: %w", err)
		}
		if len(cert.Certificate) == 0 {
			return nil, errors.New("TLS certificate file contains no certificates")
		}
		leaf, err := x509.ParseCertificate(cert.Certificate[0])
		if err != nil {
			return nil, fmt.Errorf("cannot parse TLS leaf certificate: %w", err)
		}
		cert.Leaf = leaf
		spkiPin, certSha256 := computeCertPins(leaf)
		return &onboardingTLSConfig{
			Scheme:      "https",
			Certificate: cert,
			SPKIPin:     spkiPin,
			CertSHA256:  certSha256,
			LANIP:       lanIP,
		}, nil
	}

	tlsDir := filepath.Dir(nodesFile)
	persistedCert := filepath.Join(tlsDir, onboardingCertFileName)
	persistedKey := filepath.Join(tlsDir, onboardingKeyFileName)
	now := time.Now()
	cert, leaf, ok := loadValidPersistedTLS(persistedCert, persistedKey, lanIP, now)
	if !ok {
		var certPEM, keyPEM []byte
		var err error
		cert, leaf, certPEM, keyPEM, err = generateSelfSignedCert(lanIP, now)
		if err != nil {
			return nil, err
		}
		if err := writeFileAtomic0600(persistedKey, keyPEM); err != nil {
			return nil, fmt.Errorf("persist TLS private key: %w", err)
		}
		if err := writeFileAtomic0600(persistedCert, certPEM); err != nil {
			return nil, fmt.Errorf("persist TLS certificate: %w", err)
		}
	}
	spkiPin, certSha256 := computeCertPins(leaf)
	return &onboardingTLSConfig{
		Scheme:      "https",
		Certificate: cert,
		SPKIPin:     spkiPin,
		CertSHA256:  certSha256,
		LANIP:       lanIP,
	}, nil
}
