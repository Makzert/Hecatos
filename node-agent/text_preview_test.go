package main

import (
	"encoding/base64"
	"runtime"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestTextPreviewCapsAtUTF8Boundary(t *testing.T) {
	var out strings.Builder
	input := strings.Repeat("中", maxOutput/3+2) + "ASCII"
	if !copyCapped(&out, strings.NewReader(input)) {
		t.Fatal("preview not marked truncated")
	}
	if !utf8.ValidString(out.String()) || out.Len() > maxOutput || strings.Contains(out.String(), "ASCII") {
		t.Fatal("preview split rune or filled the omitted suffix")
	}
	if out.Len() != maxOutput/3*3 {
		t.Fatal("unexpected UTF-8 boundary")
	}
}

func TestTextPreviewDecodesUTF16AndWarnsWithoutLosingRaw(t *testing.T) {
	raw, _ := encodeTextInput("中文😀", "utf16le")
	var out strings.Builder
	truncated, warned := copyTextPreview(&out, strings.NewReader(string(raw)), "utf16le")
	if truncated || warned || out.String() != "中文😀" {
		t.Fatal("UTF16 human preview was not decoded")
	}
	var malformed strings.Builder
	_, warned = copyTextPreview(&malformed, strings.NewReader(string([]byte{0xff})), "utf8")
	if !warned || !utf8.ValidString(malformed.String()) {
		t.Fatal("malformed output was not made valid with an explicit warning")
	}
}

func TestPowerShellProfileEncodingIsExplicitAndPreservesScript(t *testing.T) {
	command := `Write-Output "中文😀"; $value = 'x'`
	args := powershellUTF8Arguments(command)
	if len(args) != 7 || args[3] != "-OutputFormat" || args[4] != "Text" || args[5] != "-EncodedCommand" {
		t.Fatal(args)
	}
	raw, err := base64.StdEncoding.DecodeString(args[6])
	if err != nil {
		t.Fatal(err)
	}
	doc, err := decodeTextFile(raw, "utf16le")
	if err != nil {
		t.Fatal(err)
	}
	for _, required := range []string{
		"[Console]::InputEncoding",
		"[Console]::OutputEncoding",
		"$OutputEncoding",
		"UTF8Encoding",
		"$ProgressPreference = 'SilentlyContinue'",
		"$ErrorActionPreference = 'Continue'",
		"PSNativeCommandArgumentPassing",
		"$Error.Clear()",
		"$global:LASTEXITCODE = $null",
		"NativeCommandError",
		"exit $__hecatos_rc",
	} {
		if !strings.Contains(doc.Text, required) {
			t.Fatal("profile is missing", required)
		}
	}
	if !strings.Contains(doc.Text, "\r\n"+command+"\r\n") || len(doc.BOM) != 0 {
		t.Fatal("encoded command changed user script or added a BOM")
	}
	winSession := buildWindowsSessionScript(command, "tok123")
	for _, required := range []string{
		"$ProgressPreference = 'SilentlyContinue'",
		"PSNativeCommandArgumentPassing",
		"$Error.Clear()",
		"$global:LASTEXITCODE = $null",
		"NativeCommandError",
		"\r\n" + command + "\r\n",
		"%__NODE_AGENT_META_tok123__%",
	} {
		if !strings.Contains(winSession, required) {
			t.Fatal("windows session script is missing", required)
		}
	}
	profile := "powershell"
	program := "tool"
	if _, _, status := resolveCommand(reqBody{Program: &program, ShellProfile: &profile}); status != 400 {
		t.Fatal("argv mode accepted an implicit shell wrapper")
	}
	if runtime.GOOS != "windows" {
		if _, _, status := resolveCommand(reqBody{Command: &command, ShellProfile: &profile}); status != 400 {
			t.Fatal("Windows profile accepted on a different OS")
		}
	}
}
