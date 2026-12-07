package main

import (
	"crypto/sha256"
	"crypto/subtle"
	"fmt"
	"net/http"
	"runtime"
	"strings"
)

const (
	allowlistForbiddenCommon  = ";&|`$()<>\n\r\x00"
	allowlistForbiddenWindows = "%^!{}"
	allowlistForbiddenUnix    = "\\{}*?[]~#"
)

var blockedAllowlistEnvKeys = map[string]struct{}{
	"PATH":                               {},
	"LD_PRELOAD":                         {},
	"LD_LIBRARY_PATH":                    {},
	"LD_AUDIT":                           {},
	"DYLD_INSERT_LIBRARIES":              {},
	"DYLD_LIBRARY_PATH":                  {},
	"DYLD_FALLBACK_LIBRARY_PATH":         {},
	"DYLD_FRAMEWORK_PATH":                {},
	"BASH_ENV":                           {},
	"BASH_XTRACEFD":                      {},
	"SHELLOPTS":                          {},
	"PS4":                                {},
	"ENV":                                {},
	"IFS":                                {},
	"KSH_ENV":                            {},
	"SHINIT":                             {},
	"ZDOTDIR":                            {},
	"FPATH":                              {},
	"COMSPEC":                            {},
	"PATHEXT":                            {},
	"PROMPT_COMMAND":                     {},
	"NODE_OPTIONS":                       {},
	"NODE_PATH":                          {},
	"NPM_CONFIG_SCRIPT_SHELL":            {},
	"PYTHONPATH":                         {},
	"PYTHONSTARTUP":                      {},
	"PYTHONHOME":                         {},
	"PYTHONUSERBASE":                     {},
	"PIP_CONFIG_FILE":                    {},
	"RUBYOPT":                            {},
	"RUBYLIB":                            {},
	"PERL5OPT":                           {},
	"PERL5LIB":                           {},
	"PERL5DB":                            {},
	"JAVA_TOOL_OPTIONS":                  {},
	"JDK_JAVA_OPTIONS":                   {},
	"_JAVA_OPTIONS":                      {},
	"GOFLAGS":                            {},
	"MAKEFLAGS":                          {},
	"RUSTC_WRAPPER":                      {},
	"CARGO_BUILD_RUSTC_WRAPPER":          {},
	"GIT_SSH":                            {},
	"GIT_SSH_COMMAND":                    {},
	"GIT_EXEC_PATH":                      {},
	"GIT_CONFIG_COUNT":                   {},
	"GIT_CONFIG_PARAMETERS":              {},
	"GIT_EXTERNAL_DIFF":                  {},
	"GIT_ASKPASS":                        {},
	"SSH_ASKPASS":                        {},
	"OPENSSL_CONF":                       {},
	"GCONV_PATH":                         {},
	"NODEFAULTCURRENTDIRECTORYINEXEPATH": {},
	"HOME":                               {},
	"CDPATH":                             {},
	"TMPDIR":                             {},
	"GIT_CONFIG_GLOBAL":                  {},
	"GIT_CONFIG_SYSTEM":                  {},
	"GIT_CONFIG":                         {},
	"GIT_PAGER":                          {},
	"GIT_EDITOR":                         {},
	"DYLD_IMAGE_SUFFIX":                  {},
	"DYLD_FALLBACK_FRAMEWORK_PATH":       {},
	"PSMODULEPATH":                       {},
	"COR_PROFILER":                       {},
	"CORECLR_PROFILER":                   {},
	"DOTNET_STARTUP_HOOKS":               {},
	"SYSTEMROOT":                         {},
	"WINDIR":                             {},
	"USERPROFILE":                        {},
	"APPDATA":                            {},
	"LOCALAPPDATA":                       {},
	"TEMP":                               {},
	"TMP":                                {},
	"HOMEDRIVE":                          {},
	"HOMEPATH":                           {},
}

func checkAuth(r *http.Request, token string) bool {
	if token == "" {
		return false
	}
	expected := sha256.Sum256([]byte("Bearer " + token))
	provided := sha256.Sum256([]byte(r.Header.Get("Authorization")))
	return subtle.ConstantTimeCompare(expected[:], provided[:]) == 1
}

func hasDisallowedAllowlistChars(command, goos string) bool {
	if strings.ContainsAny(command, allowlistForbiddenCommon) {
		return true
	}
	if goos == "windows" {
		return strings.ContainsAny(command, allowlistForbiddenWindows)
	}
	return strings.ContainsAny(command, allowlistForbiddenUnix)
}

func splitShellTokensForOS(s, goos string) ([]string, bool) {
	var tokens []string
	var cur strings.Builder
	inToken := false
	var quote byte
	for i := 0; i < len(s); i++ {
		c := s[i]
		if quote != 0 {
			if c == quote {
				quote = 0
			} else {
				cur.WriteByte(c)
			}
			continue
		}
		switch c {
		case ' ', '\t':
			if inToken {
				tokens = append(tokens, cur.String())
				cur.Reset()
				inToken = false
			}
		case '"':
			quote = c
			inToken = true
		case '\'':
			if goos == "windows" {
				cur.WriteByte(c)
				inToken = true
			} else {
				quote = c
				inToken = true
			}
		default:
			cur.WriteByte(c)
			inToken = true
		}
	}
	if quote != 0 {
		return nil, false
	}
	if inToken {
		tokens = append(tokens, cur.String())
	}
	return tokens, true
}

func allowed(command string, allowlist []string) bool {
	return allowedForOS(command, allowlist, runtime.GOOS)
}

func allowedForOS(command string, allowlist []string, goos string) bool {
	if allowlist == nil {
		return true // open mode
	}
	if hasDisallowedAllowlistChars(command, goos) {
		return false
	}
	cmdTokens, ok := splitShellTokensForOS(command, goos)
	if !ok || len(cmdTokens) == 0 {
		return false
	}
	for _, e := range allowlist {
		entryTokens, ok := splitShellTokensForOS(e, goos)
		if !ok || len(entryTokens) == 0 || len(cmdTokens) < len(entryTokens) {
			continue
		}
		match := true
		for i := range entryTokens {
			if cmdTokens[i] != entryTokens[i] {
				match = false
				break
			}
		}
		if match {
			return true
		}
	}
	return false
}

func isBlockedAllowlistShellProfile(profile *string, allowlist []string) bool {
	if allowlist == nil || profile == nil {
		return false
	}
	p := strings.ToLower(strings.TrimSpace(*profile))
	return p == "powershell" || p == "pwsh"
}

func isBlockedAllowlistEnvKey(k string) bool {
	_, blocked := blockedAllowlistEnvKeys[strings.ToUpper(strings.TrimSpace(k))]
	return blocked
}

// parseAllowEnv parses a comma-separated --allow-env list. Every entry must be
// a valid shell identifier and must not be in blockedAllowlistEnvKeys.
func parseAllowEnv(raw string) (map[string]bool, error) {
	if strings.TrimSpace(raw) == "" {
		return nil, nil
	}
	allowedKeys := make(map[string]bool)
	for _, entry := range strings.Split(raw, ",") {
		k := strings.TrimSpace(entry)
		if k == "" {
			continue
		}
		if !validEnvKey(k) {
			return nil, fmt.Errorf("invalid --allow-env key %q: must match ^[A-Za-z_][A-Za-z0-9_]*$", k)
		}
		if isBlockedAllowlistEnvKey(k) {
			return nil, fmt.Errorf("dangerous env key %q cannot be whitelisted via --allow-env", k)
		}
		allowedKeys[k] = true
	}
	if len(allowedKeys) == 0 {
		return nil, nil
	}
	return allowedKeys, nil
}

func isExplicitlyAllowedEnvKey(k string, allowEnv map[string]bool, goos string) bool {
	if len(allowEnv) == 0 {
		return false
	}
	if allowEnv[k] {
		return true
	}
	if goos == "windows" {
		for allowedKey, ok := range allowEnv {
			if ok && strings.EqualFold(allowedKey, k) {
				return true
			}
		}
	}
	return false
}

// validateAllowlistEnv enforces a fail-closed environment override policy in
// --allowlist mode: ALL caller-supplied env overrides are rejected unless the
// key is explicitly whitelisted via --allow-env AND passes validEnvKey AND is
// not in blockedAllowlistEnvKeys (defense-in-depth).
func validateAllowlistEnv(cfg *config, env map[string]string) (string, bool) {
	return validateAllowlistEnvForOS(cfg, env, runtime.GOOS)
}

func validateAllowlistEnvForOS(cfg *config, env map[string]string, goos string) (string, bool) {
	if cfg == nil || cfg.allowlist == nil || len(env) == 0 {
		return "", false
	}
	for k := range env {
		if !validEnvKey(k) || isBlockedAllowlistEnvKey(k) {
			return k, true
		}
		if !isExplicitlyAllowedEnvKey(k, cfg.allowEnv, goos) {
			return k, true
		}
	}
	return "", false
}
