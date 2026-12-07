package main

import (
	"encoding/base64"
	"fmt"
	"runtime"
	"strings"
)

func normalizeShellProfile(profile string, argv bool) (string, error) {
	profile = strings.ToLower(strings.TrimSpace(profile))
	if profile == "" {
		return "", nil
	}
	if argv {
		return "", fmt.Errorf("shellProfile applies only to command shell mode; argv mode is passed through unchanged")
	}
	if profile != "cmd" && profile != "powershell" && profile != "pwsh" {
		return "", fmt.Errorf("unsupported shellProfile %q; use cmd, powershell or pwsh", profile)
	}
	if runtime.GOOS != "windows" {
		return "", fmt.Errorf("shellProfile %s requires a Windows node", profile)
	}
	return profile, nil
}

const powershellPreamble = "$__hecatos_utf8 = [System.Text.UTF8Encoding]::new($false)\r\n" +
	"try { [Console]::InputEncoding = $__hecatos_utf8 } catch {}\r\n" +
	"try { [Console]::OutputEncoding = $__hecatos_utf8 } catch {}\r\n" +
	"$OutputEncoding = $__hecatos_utf8\r\n" +
	"$ProgressPreference = 'SilentlyContinue'\r\n" +
	"$ErrorActionPreference = 'Continue'\r\n" +
	"if (Test-Path variable:PSNativeCommandArgumentPassing) { $PSNativeCommandArgumentPassing = 'Standard' }\r\n" +
	"$Error.Clear()\r\n" +
	"$global:LASTEXITCODE = $null\r\n"

// windowsCmdChcpPath resolves the absolute path to Windows' system chcp.com so
// cmd.exe never searches the current working directory for a rogue chcp.bat/exe.
func windowsCmdChcpPath(systemRoot string) string {
	root := strings.TrimSpace(systemRoot)
	if root == "" {
		root = `C:\Windows`
	}
	root = strings.TrimRight(root, `\/`)
	return root + `\System32\chcp.com`
}

// windowsCmdProfileCommand prefixes a cmd.exe command with the absolute chcp.com
// invocation required for the UTF-8 cmd shellProfile.
func windowsCmdProfileCommand(command, systemRoot string) string {
	return `"` + windowsCmdChcpPath(systemRoot) + `" 65001 >nul || exit /b 1 & ` + command
}

// windowsCmdLine builds the exact SysProcAttr.CmdLine passed to cmd.exe /d /s /c.
// Kept cross-platform so macOS/Linux unit tests can verify exact quoting.
func windowsCmdLine(command, profile, systemRoot string) string {
	if profile == "cmd" {
		command = windowsCmdProfileCommand(command, systemRoot)
	}
	return `cmd.exe /d /s /c "` + command + `"`
}

// powershellExitCodeExpr resolves the exit code after user commands so that:
//   - $? == $true -> 0 (last statement succeeded, matching POSIX sh / PowerShell semantics)
//   - non-zero $LASTEXITCODE -> exact native exit code (instead of collapsing to 1)
//   - $LASTEXITCODE == 0 with NativeCommandError* on stderr (PS 5.1 redirected native stderr) -> 0
//   - PowerShell cmdlet error (not NativeCommandError*) -> 1
const powershellExitCodeExpr = "$__hecatos_ok = $?\r\n" +
	"$__hecatos_rc = if ($__hecatos_ok) { 0 } " +
	"elseif ($null -ne $global:LASTEXITCODE -and $global:LASTEXITCODE -ne 0) { [int]$global:LASTEXITCODE } " +
	"elseif ($global:LASTEXITCODE -eq 0 -and $Error.Count -gt 0 -and $Error[0].FullyQualifiedErrorId -in @('NativeCommandError','NativeCommandErrorMessage')) { 0 } " +
	"else { 1 }\r\n"

func powershellUTF8Script(command string) string {
	// Separate user command from the exit-code epilogue with a blank line
	// (\r\n\r\n) so a trailing PowerShell line-continuation backtick (`) in
	// command cannot swallow the newline and fuse into `$__hecatos_ok = $?`.
	return powershellPreamble + command + "\r\n\r\n" + powershellExitCodeExpr + "exit $__hecatos_rc"
}

func powershellRawUTF8Arguments(script string) []string {
	encoded, _ := encodeTextInput(script, "utf16le")
	return []string{"-NoLogo", "-NoProfile", "-NonInteractive", "-OutputFormat", "Text", "-EncodedCommand", base64.StdEncoding.EncodeToString(encoded)}
}

func powershellUTF8Arguments(command string) []string {
	return powershellRawUTF8Arguments(powershellUTF8Script(command))
}
