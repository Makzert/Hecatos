package main

import (
	"encoding/base64"
	"encoding/binary"
	"strings"
	"testing"
	"unicode/utf16"
)

func decodePowerShellEncodedCommand(t *testing.T, args []string) string {
	t.Helper()
	if len(args) < 2 || args[len(args)-2] != "-EncodedCommand" {
		t.Fatalf("expected trailing -EncodedCommand argument, got %v", args)
	}
	raw, err := base64.StdEncoding.DecodeString(args[len(args)-1])
	if err != nil {
		t.Fatalf("decode -EncodedCommand base64: %v", err)
	}
	if len(raw)%2 != 0 {
		t.Fatalf("UTF-16LE payload has odd length %d", len(raw))
	}
	units := make([]uint16, len(raw)/2)
	for i := range units {
		units[i] = binary.LittleEndian.Uint16(raw[i*2 : i*2+2])
	}
	return string(utf16.Decode(units))
}

func TestPowerShellUTF8ScriptTrailingBacktickGuard(t *testing.T) {
	cmd := "Write-Output 'ok' `"
	script := powershellUTF8Script(cmd)
	wantBoundary := cmd + "\r\n\r\n" + powershellExitCodeExpr
	if !strings.Contains(script, wantBoundary) {
		t.Fatalf("powershellUTF8Script must separate command from exit-code epilogue with \\r\\n\\r\\n:\n%s", script)
	}
	if !strings.HasSuffix(script, "exit $__hecatos_rc") {
		t.Fatalf("powershellUTF8Script must end with exit $__hecatos_rc:\n%s", script)
	}
	args := powershellUTF8Arguments(cmd)
	hasOutputFormatText := false
	for i := 0; i+1 < len(args); i++ {
		if args[i] == "-OutputFormat" && args[i+1] == "Text" {
			hasOutputFormatText = true
			break
		}
	}
	if !hasOutputFormatText {
		t.Fatalf("powershellUTF8Arguments must pass -OutputFormat Text: %v", args)
	}
	decoded := decodePowerShellEncodedCommand(t, args)
	if decoded != script {
		t.Fatalf("decoded -EncodedCommand mismatch:\ngot:\n%s\nwant:\n%s", decoded, script)
	}
}

func TestWindowsSessionScriptSingleWrappingAndBacktickGuard(t *testing.T) {
	cmd := "Write-Output 'sess' `"
	tok := "a1b2c3d4"
	script := buildWindowsSessionScript(cmd, tok)

	// Must have a single UTF-8 preamble and a single exit-code epilogue — never double-wrapped.
	if got := strings.Count(script, "[Console]::OutputEncoding = $__hecatos_utf8"); got != 1 {
		t.Fatalf("expected exactly 1 UTF-8 preamble, got %d:\n%s", got, script)
	}
	if got := strings.Count(script, "$global:LASTEXITCODE = $null"); got != 1 {
		t.Fatalf("expected exactly 1 LASTEXITCODE reset, got %d:\n%s", got, script)
	}
	if got := strings.Count(script, "$__hecatos_ok = $?"); got != 1 {
		t.Fatalf("expected exactly 1 exit-code epilogue, got %d:\n%s", got, script)
	}
	// Must guard trailing backtick before powershellExitCodeExpr.
	wantBoundary := cmd + "\r\n\r\n" + powershellExitCodeExpr
	if !strings.Contains(script, wantBoundary) {
		t.Fatalf("buildWindowsSessionScript missing \\r\\n\\r\\n backtick guard:\n%s", script)
	}
	// Must wrap [Console]::InputEncoding / OutputEncoding in try/catch for headless consoles.
	if !strings.Contains(script, "try { [Console]::InputEncoding = $__hecatos_utf8 } catch {}") ||
		!strings.Contains(script, "try { [Console]::OutputEncoding = $__hecatos_utf8 } catch {}") {
		t.Fatalf("powershellPreamble must guard [Console] encoding setters with try/catch:\n%s", script)
	}
	// Must emit single-% marker and exit with $__hecatos_rc so truncated output still preserves non-zero exit code.
	if !strings.Contains(script, "%__NODE_AGENT_META_"+tok+"__%") || strings.Contains(script, "%%__NODE_AGENT_META_") {
		t.Fatalf("unexpected meta marker in Windows session script:\n%s", script)
	}
	if !strings.HasSuffix(script, "exit $__hecatos_rc") {
		t.Fatalf("Windows session script must end with exit $__hecatos_rc:\n%s", script)
	}

	// Encoding with powershellRawUTF8Arguments must NOT add a second preamble/epilogue.
	args := powershellRawUTF8Arguments(script)
	decoded := decodePowerShellEncodedCommand(t, args)
	if decoded != script {
		t.Fatalf("raw PowerShell args altered pre-wrapped script:\ngot:\n%s\nwant:\n%s", decoded, script)
	}
	if got := strings.Count(decoded, "$__hecatos_ok = $?"); got != 1 {
		t.Fatalf("decoded Windows session script was double-wrapped (count=%d):\n%s", got, decoded)
	}

	// Cross-platform buildCmd sanity check for rawShellScript: true.
	built := buildCmd(commandSpec{
		mode:           "shell",
		program:        script,
		shellProfile:   "powershell",
		rawShellScript: true,
	})
	if built == nil || len(built.Args) == 0 {
		t.Fatalf("buildCmd(rawShellScript: true) returned empty command: %+v", built)
	}
}

func TestWindowsCmdAbsoluteChcpAndSafeEnv(t *testing.T) {
	// Default SystemRoot -> C:\Windows\System32\chcp.com
	gotDefault := windowsCmdLine(`echo "中文"`, "cmd", "")
	wantDefault := `cmd.exe /d /s /c ""C:\Windows\System32\chcp.com" 65001 >nul || exit /b 1 & echo "中文""`
	if gotDefault != wantDefault {
		t.Fatalf("windowsCmdLine(default) = %q, want %q", gotDefault, wantDefault)
	}
	// Custom SystemRoot (with trailing backslash)
	gotCustom := windowsCmdLine(`dir`, "cmd", `D:\WinSys\`)
	wantCustom := `cmd.exe /d /s /c ""D:\WinSys\System32\chcp.com" 65001 >nul || exit /b 1 & dir"`
	if gotCustom != wantCustom {
		t.Fatalf("windowsCmdLine(custom) = %q, want %q", gotCustom, wantCustom)
	}
	// Legacy profile must NOT rewrite command with chcp
	gotLegacy := windowsCmdLine(`echo hi`, "", `C:\Windows`)
	wantLegacy := `cmd.exe /d /s /c "echo hi"`
	if gotLegacy != wantLegacy {
		t.Fatalf("windowsCmdLine(legacy) = %q, want %q", gotLegacy, wantLegacy)
	}

	// applyWindowsSafeEnv strips case-insensitive overrides and appends NoDefaultCurrentDirectoryInExePath=1.
	env := applyWindowsSafeEnv([]string{
		"PATH=C:\\Windows\\System32",
		"nodefaultcurrentdirectoryinexepath=0",
		"NoDefaultCurrentDirectoryInExePath=",
		"FOO=bar",
	})
	count := 0
	for _, kv := range env {
		k, v, ok := strings.Cut(kv, "=")
		if ok && strings.EqualFold(k, "NoDefaultCurrentDirectoryInExePath") {
			count++
			if kv != "NoDefaultCurrentDirectoryInExePath=1" || v != "1" {
				t.Fatalf("unexpected NoDefaultCurrentDirectoryInExePath entry: %q", kv)
			}
		}
	}
	if count != 1 {
		t.Fatalf("expected exactly 1 NoDefaultCurrentDirectoryInExePath=1 entry, got %d in %v", count, env)
	}
}

func TestBlockedAllowlistEnvKeysHardening(t *testing.T) {
	hardened := []string{
		"NODEFAULTCURRENTDIRECTORYINEXEPATH",
		"NoDefaultCurrentDirectoryInExePath",
		"HOME",
		"CDPATH",
		"TMPDIR",
		"GIT_CONFIG_GLOBAL",
		"GIT_CONFIG_SYSTEM",
		"GIT_CONFIG",
		"GIT_PAGER",
		"GIT_EDITOR",
		"DYLD_IMAGE_SUFFIX",
		"DYLD_FALLBACK_FRAMEWORK_PATH",
		"PSMODULEPATH",
		"COR_PROFILER",
		"CORECLR_PROFILER",
		"DOTNET_STARTUP_HOOKS",
		"SYSTEMROOT",
		"SystemRoot",
		"WINDIR",
		"USERPROFILE",
		"APPDATA",
		"LOCALAPPDATA",
		"LocalAppData",
		"TEMP",
		"TMP",
		"HOMEDRIVE",
		"HOMEPATH",
	}
	for _, key := range hardened {
		if _, err := parseAllowEnv(key); err == nil {
			t.Fatalf("parseAllowEnv(%q) unexpectedly succeeded; must reject dangerous env key", key)
		}
		cfg := &config{
			allowlist: []string{"echo"},
			allowEnv:  map[string]bool{key: true},
		}
		if bad, blocked := validateAllowlistEnvForOS(cfg, map[string]string{key: "evil"}, "windows"); !blocked || bad != key {
			t.Fatalf("validateAllowlistEnvForOS(%q) = (%q, %v), want blocked", key, bad, blocked)
		}
	}
}
