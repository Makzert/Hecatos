package main

import (
	"crypto/sha256"
	"crypto/tls"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func writeExecutable(t *testing.T, path, content string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), 0o755); err != nil {
		t.Fatal(err)
	}
}

func renderUnixInstaller(template, serverHost, scheme, tlsPin, payloadSha string) string {
	return strings.NewReplacer(
		"{{SERVER}}", serverHost,
		"{{INVITE}}", testInvite,
		"{{SCHEME}}", scheme,
		"{{TLS_PIN}}", tlsPin,
		"{{CERT_SHA256}}", "",
		"{{SHA256_LINUX_AMD64}}", payloadSha,
		"{{SHA256_LINUX_ARM64}}", payloadSha,
		"{{SHA256_DARWIN_AMD64}}", payloadSha,
		"{{SHA256_DARWIN_ARM64}}", payloadSha,
		"{{SHA256_WINDOWS_AMD64}}", "",
		"{{SHA256_WINDOWS_ARM64}}", "",
	).Replace(template)
}

func newMockOnboardingHandler(
	payload []byte,
	failBinary *atomic.Bool,
	binaryRequests *atomic.Int32,
	mu *sync.Mutex,
	requestPaths *[]string,
	authFailures *[]string,
	registeredInvite *string,
) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		*requestPaths = append(*requestPaths, r.URL.Path)
		if r.Header.Get("X-Onboard-Invite") != testInvite {
			*authFailures = append(*authFailures, r.URL.Path)
		}
		mu.Unlock()

		switch {
		case strings.HasPrefix(r.URL.Path, "/binary/"):
			binaryRequests.Add(1)
			if failBinary.Load() {
				http.Error(w, "temporary failure", http.StatusServiceUnavailable)
				return
			}
			_, _ = w.Write(payload)
		case r.URL.Path == "/register":
			var body struct {
				Invite string `json:"invite"`
			}
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				http.Error(w, "bad body", http.StatusBadRequest)
				return
			}
			mu.Lock()
			*registeredInvite = body.Invite
			mu.Unlock()
			w.Header().Set("content-type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true,"verified":true}`))
		case r.URL.Path == "/welcome":
			_, _ = w.Write([]byte("<h1>welcome</h1>"))
		default:
			http.NotFound(w, r)
		}
	})
}

func setupUnixInstallerEnv(t *testing.T, platform string) (root, home, fakeBin string) {
	t.Helper()
	root = t.TempDir()
	home = filepath.Join(root, "home")
	fakeBin = filepath.Join(root, "bin")
	if err := os.MkdirAll(fakeBin, 0o755); err != nil {
		t.Fatal(err)
	}
	writeExecutable(t, filepath.Join(fakeBin, "uname"), "#!/bin/sh\nif [ \"${1:-}\" = -m ]; then echo x86_64; else echo \"$TEST_UNAME\"; fi\n")
	writeExecutable(t, filepath.Join(fakeBin, "node"), "#!/bin/sh\n[ \"${1:-}\" = -p ] && echo 20\n")
	for _, command := range []string{"npm", "systemctl", "launchctl", "xdg-open"} {
		writeExecutable(t, filepath.Join(fakeBin, command), "#!/bin/sh\nexit 0\n")
	}
	writeExecutable(t, filepath.Join(fakeBin, "hostname"), "#!/bin/sh\necho qa-node\n")
	return root, home, fakeBin
}

func runUnixInstaller(scriptPath, root, home, fakeBin, platform string) ([]byte, error) {
	cmd := exec.Command("/bin/bash", scriptPath)
	cmd.Env = []string{
		"DISPLAY=:99",
		"HOME=" + home,
		"LC_ALL=C",
		"PATH=" + fakeBin + ":" + os.Getenv("PATH"),
		"TEST_UNAME=" + platform,
		"TMPDIR=" + root,
	}
	return cmd.CombinedOutput()
}

func TestRenderedUnixInstallerHTTPFallbackAndRetries(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Unix bash installer integration test requires /bin/bash")
	}
	scriptTemplate, err := os.ReadFile(filepath.Join("..", "install.sh"))
	if err != nil {
		t.Fatal(err)
	}
	payload := []byte("#!/bin/sh\nexit 0\n")
	sum := sha256.Sum256(payload)
	payloadSha := hex.EncodeToString(sum[:])

	for _, platform := range []string{"Linux", "Darwin"} {
		t.Run(platform, func(t *testing.T) {
			var failBinary atomic.Bool
			var binaryRequests atomic.Int32
			var mu sync.Mutex
			var requestPaths []string
			var authFailures []string
			var registeredInvite string

			server := httptest.NewServer(newMockOnboardingHandler(
				payload, &failBinary, &binaryRequests, &mu, &requestPaths, &authFailures, &registeredInvite,
			))
			defer server.Close()

			root, home, fakeBin := setupUnixInstallerEnv(t, platform)
			serverHost := strings.TrimPrefix(server.URL, "http://")
			rendered := renderUnixInstaller(string(scriptTemplate), serverHost, "http", "", payloadSha)
			scriptPath := filepath.Join(root, "install.sh")
			writeExecutable(t, scriptPath, rendered)

			if platform == "Linux" {
				failBinary.Store(true)
				if output, err := runUnixInstaller(scriptPath, root, home, fakeBin, platform); err == nil {
					t.Fatalf("installer unexpectedly succeeded while download failed:\n%s", output)
				}
				if got := binaryRequests.Load(); got != 3 {
					t.Fatalf("binary requests after curl retries = %d, want 3", got)
				}
				failBinary.Store(false)
			}

			if output, err := runUnixInstaller(scriptPath, root, home, fakeBin, platform); err != nil {
				t.Fatalf("installer failed after service recovered: %v\n%s", err, output)
			}

			for _, installed := range []string{
				filepath.Join(home, ".local", "bin", "node-agent"),
				filepath.Join(home, ".config", "node-agent.token"),
			} {
				if _, err := os.Stat(installed); err != nil {
					t.Errorf("expected installed file %s: %v", installed, err)
				}
			}

			mu.Lock()
			defer mu.Unlock()
			if len(authFailures) != 0 {
				t.Errorf("requests missing the onboarding header: %v", authFailures)
			}
			if registeredInvite != testInvite {
				t.Errorf("register body invite = %q, want %q", registeredInvite, testInvite)
			}
			for _, required := range []string{
				"/binary/node-agent-" + strings.ToLower(platform) + "-amd64",
				"/register",
				"/welcome",
			} {
				found := false
				for _, path := range requestPaths {
					if path == required {
						found = true
						break
					}
				}
				if !found {
					t.Errorf("installer never requested %s; requests: %v", required, requestPaths)
				}
			}
		})
	}
}

func TestRenderedUnixInstallerHTTPSPinnedAndFailClosed(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Unix bash installer integration test requires /bin/bash")
	}
	scriptTemplate, err := os.ReadFile(filepath.Join("..", "install.sh"))
	if err != nil {
		t.Fatal(err)
	}
	payload := []byte("#!/bin/sh\necho https-verified\n")
	sum := sha256.Sum256(payload)
	payloadSha := hex.EncodeToString(sum[:])

	cert, leaf, _, _, err := generateSelfSignedCert("127.0.0.1", time.Now())
	if err != nil {
		t.Fatal(err)
	}
	spkiPin, _ := computeCertPins(leaf)

	_, otherLeaf, _, _, err := generateSelfSignedCert("127.0.0.1", time.Now())
	if err != nil {
		t.Fatal(err)
	}
	wrongPin, _ := computeCertPins(otherLeaf)

	var failBinary atomic.Bool
	var binaryRequests atomic.Int32
	var mu sync.Mutex
	var requestPaths []string
	var authFailures []string
	var registeredInvite string

	tlsServer := httptest.NewUnstartedServer(newMockOnboardingHandler(
		payload, &failBinary, &binaryRequests, &mu, &requestPaths, &authFailures, &registeredInvite,
	))
	tlsServer.TLS = &tls.Config{
		MinVersion:   tls.VersionTLS12,
		Certificates: []tls.Certificate{cert},
	}
	tlsServer.StartTLS()
	defer tlsServer.Close()

	serverHost := strings.TrimPrefix(tlsServer.URL, "https://")

	// (a) Real HTTPS + curl -k --pinnedpubkey + SHA-256 verified install.
	for _, platform := range []string{"Linux", "Darwin"} {
		t.Run("HTTPS_"+platform, func(t *testing.T) {
			root, home, fakeBin := setupUnixInstallerEnv(t, platform)
			scriptPath := filepath.Join(root, "install.sh")
			writeExecutable(t, scriptPath, renderUnixInstaller(string(scriptTemplate), serverHost, "https", spkiPin, payloadSha))

			if output, err := runUnixInstaller(scriptPath, root, home, fakeBin, platform); err != nil {
				t.Fatalf("HTTPS pinned installer failed on %s: %v\n%s", platform, err, output)
			}
			installedBin := filepath.Join(home, ".local", "bin", "node-agent")
			gotBytes, err := os.ReadFile(installedBin)
			if err != nil || string(gotBytes) != string(payload) {
				t.Fatalf("installed binary mismatch: err=%v got=%q", err, string(gotBytes))
			}
		})
	}

	// (b) Wrong SPKI pin fails before install.
	t.Run("WrongSPKIPinFails", func(t *testing.T) {
		root, home, fakeBin := setupUnixInstallerEnv(t, "Linux")
		scriptPath := filepath.Join(root, "install.sh")
		writeExecutable(t, scriptPath, renderUnixInstaller(string(scriptTemplate), serverHost, "https", wrongPin, payloadSha))

		if output, err := runUnixInstaller(scriptPath, root, home, fakeBin, "Linux"); err == nil {
			t.Fatalf("installer unexpectedly succeeded with wrong SPKI pin:\n%s", output)
		}
		if _, err := os.Stat(filepath.Join(home, ".local", "bin", "node-agent")); !os.IsNotExist(err) {
			t.Fatal("wrong SPKI pin still installed node-agent binary")
		}
	})

	// (c) Missing TLS pin in HTTPS mode fails closed.
	t.Run("MissingTLSPinFailsClosed", func(t *testing.T) {
		root, home, fakeBin := setupUnixInstallerEnv(t, "Linux")
		scriptPath := filepath.Join(root, "install.sh")
		writeExecutable(t, scriptPath, renderUnixInstaller(string(scriptTemplate), serverHost, "https", "", payloadSha))

		if output, err := runUnixInstaller(scriptPath, root, home, fakeBin, "Linux"); err == nil {
			t.Fatalf("installer unexpectedly succeeded without TLS_PIN in HTTPS mode:\n%s", output)
		}
	})

	// (d) Tampered binary SHA-256 fails before install and cleans temp download.
	t.Run("TamperedBinarySHA256Fails", func(t *testing.T) {
		root, home, fakeBin := setupUnixInstallerEnv(t, "Linux")
		scriptPath := filepath.Join(root, "install.sh")
		wrongSha := strings.Repeat("f", 64)
		writeExecutable(t, scriptPath, renderUnixInstaller(string(scriptTemplate), serverHost, "https", spkiPin, wrongSha))

		if output, err := runUnixInstaller(scriptPath, root, home, fakeBin, "Linux"); err == nil {
			t.Fatalf("installer unexpectedly succeeded with tampered SHA-256:\n%s", output)
		}
		if _, err := os.Stat(filepath.Join(home, ".local", "bin", "node-agent")); !os.IsNotExist(err) {
			t.Fatal("tampered binary was still installed")
		}
		if _, err := os.Stat(filepath.Join(home, ".node-agent-download")); !os.IsNotExist(err) {
			t.Fatal("tampered temporary download file was left behind")
		}
	})

	// (e) Empty expected SHA-256 fails closed before install.
	t.Run("MissingBinarySHA256FailsClosed", func(t *testing.T) {
		root, home, fakeBin := setupUnixInstallerEnv(t, "Linux")
		scriptPath := filepath.Join(root, "install.sh")
		writeExecutable(t, scriptPath, renderUnixInstaller(string(scriptTemplate), serverHost, "https", spkiPin, ""))

		if output, err := runUnixInstaller(scriptPath, root, home, fakeBin, "Linux"); err == nil {
			t.Fatalf("installer unexpectedly succeeded without EXPECTED_SHA256:\n%s", output)
		}
	})

	mu.Lock()
	defer mu.Unlock()
	if len(authFailures) != 0 {
		t.Errorf("requests missing onboarding header: %v", authFailures)
	}
	if registeredInvite != testInvite {
		t.Errorf("registeredInvite = %q, want %q", registeredInvite, testInvite)
	}
}

func TestRenderedPowerShellInstallerOnboardingContract(t *testing.T) {
	script, err := os.ReadFile(filepath.Join("..", "install.ps1"))
	if err != nil {
		t.Fatal(err)
	}
	certSha := strings.Repeat("a", 64)
	winSha := strings.Repeat("b", 64)
	rendered := strings.NewReplacer(
		"{{SERVER}}", "gateway.example:8888",
		"{{INVITE}}", testInvite,
		"{{SCHEME}}", "https",
		"{{CERT_SHA256}}", certSha,
		"{{TLS_PIN}}", "sha256//pin",
		"{{SHA256_WINDOWS_AMD64}}", winSha,
		"{{SHA256_WINDOWS_ARM64}}", "",
	).Replace(string(script))

	if strings.Contains(rendered, `$INVITE -eq "`+testInvite+`"`) {
		t.Fatal("rendered installer rejects the invite injected by the server")
	}
	if strings.Contains(rendered, "http://$SERVER/") {
		t.Fatal("rendered installer still contains hardcoded http://$SERVER/")
	}
	for _, required := range []string{
		`$INVITE = "` + testInvite + `"`,
		`$SCHEME = "https".ToLowerInvariant()`,
		`$CERT_SHA256 = "` + certSha + `".ToLowerInvariant()`,
		`$SHA256_WINDOWS_AMD64 = "` + winSha + `".ToLowerInvariant()`,
		`$headers = @{ "X-Onboard-Invite" = $INVITE }`,
		`HecatosTlsPin`,
		`GetRawCertData()`,
		`ServerCertificateValidationCallback`,
		`ServerCertificateCustomValidationCallback`,
		`HttpClientHandler`,
		`Get-FileHash -LiteralPath $tmpBin -Algorithm SHA256`,
		`"${SCHEME}://$SERVER/binary/node-agent-windows-$arch.exe"`,
		`"${SCHEME}://$SERVER/register"`,
		`"${SCHEME}://$SERVER/welcome"`,
		`Invoke-RestMethod -Uri $uri -Method Post -Headers $headers`,
		`Invoke-WebRequest -UseBasicParsing -Headers $headers -Uri $uri`,
	} {
		if !strings.Contains(rendered, required) {
			t.Errorf("rendered PowerShell installer is missing %q", required)
		}
	}

	if strings.Contains(rendered, "HecatosTlsPin.MatchesSha256") {
		t.Fatal("HecatosTlsPinHttpClient must be self-contained and not reference HecatosTlsPin across separate Add-Type compilations (PS 7+ CS0103)")
	}
	// Verify SHA-256 verification happens BEFORE killing existing node-agent.exe or Move-Item.
	hashIdx := strings.Index(rendered, `Get-FileHash -LiteralPath $tmpBin -Algorithm SHA256`)
	killIdx := strings.Index(rendered, `[Diagnostics.Process]::GetProcessesByName("node-agent")`)
	moveIdx := strings.Index(rendered, `Move-Item -Force $tmpBin $binPath`)
	if hashIdx < 0 || killIdx < 0 || moveIdx < 0 || !(hashIdx < killIdx && killIdx < moveIdx) {
		t.Fatalf("unexpected step ordering in install.ps1: hash=%d kill=%d move=%d", hashIdx, killIdx, moveIdx)
	}
}
