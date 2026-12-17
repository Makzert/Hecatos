package main

// uninstall.go — POST /uninstall: remove node-agent from this machine.
//
// One-shot teardown that mirrors install.sh/install.ps1:
//   darwin  -> launchctl bootout ~/Library/LaunchAgents/com.node-agent.plist
//   linux   -> systemd (system-level or --user unit), else graceful self-exit
//   windows -> schtasks /Delete node-agent + startup-folder .cmd launcher
//
// Order matters: first disable autostart (without killing the process),
// then delete files, then stop the service / exit (the final stop signal
// terminates our own process — by then everything is already removed).
// The HTTP response is written before any of this runs.
//
// Platform-specific bits that need build tags (self-delete on Windows)
// live in shell_unix.go / shell_windows.go.

import (
	"bytes"
	"encoding/xml"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	unixpath "path"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
)

var (
	pendingUninstallMu   sync.Mutex
	pendingUninstallPlan *uninstallPlan
	buildUninstallPlanFn = buildUninstallPlan
)

func setPendingUninstall(plan *uninstallPlan) {
	pendingUninstallMu.Lock()
	pendingUninstallPlan = plan
	pendingUninstallMu.Unlock()
}

func takePendingUninstall() *uninstallPlan {
	pendingUninstallMu.Lock()
	plan := pendingUninstallPlan
	pendingUninstallPlan = nil
	pendingUninstallMu.Unlock()
	return plan
}

// execPendingUninstall executes the deferred uninstall plan after run() has
// drained HTTP requests, stopped background jobs, closed the SQLite journal,
// closed sandbox *os.Root handles, and released the instance lock.
func execPendingUninstall() {
	plan := takePendingUninstall()
	if plan == nil {
		return
	}
	_ = plan.execute()
}

type uninstallPlan struct {
	disable [][]string // stop autostart without killing the process
	stop    [][]string // final actions that terminate our own process
	files   []string   // files to remove (binary, token, service file, logs)
}

func fileExists(p string) bool {
	st, err := os.Stat(p)
	return err == nil && !st.IsDir()
}

func unquoteSystemd(s string) string {
	if len(s) >= 2 && ((s[0] == '"' && s[len(s)-1] == '"') || (s[0] == '\'' && s[len(s)-1] == '\'')) {
		return s[1 : len(s)-1]
	}
	return s
}

// parseSystemdUnit extracts the binary path and --token-file value from a
// systemd unit's ExecStart= line (enough for the layouts install.sh writes).
func parseSystemdUnit(file string) (bin, tokenFile string) {
	data, err := os.ReadFile(file)
	if err != nil {
		return "", ""
	}
	for _, line := range strings.Split(string(data), "\n") {
		line = strings.TrimSpace(line)
		if !strings.HasPrefix(line, "ExecStart=") {
			continue
		}
		val := strings.TrimPrefix(line, "ExecStart=")
		fields := strings.Fields(val)
		if len(fields) == 0 {
			continue
		}
		bin = unquoteSystemd(fields[0])
		for i, f := range fields {
			if f == "--token-file" && i+1 < len(fields) {
				tokenFile = unquoteSystemd(fields[i+1])
			}
		}
		return bin, tokenFile
	}
	return "", ""
}

// parseLaunchdPlist extracts the top-level launchd Label, binary path, and
// --token-file value from ProgramArguments in a launchd plist XML document.
func parseLaunchdPlist(file string) (label, bin, tokenFile string) {
	data, err := os.ReadFile(file)
	if err != nil {
		return "", "", ""
	}
	dec := xml.NewDecoder(bytes.NewReader(data))
	var strs []string
	var curTag string
	var curText strings.Builder
	var topKey string
	dictDepth := 0
	arrayDepth := 0
	for {
		tok, err := dec.Token()
		if err != nil {
			break
		}
		switch t := tok.(type) {
		case xml.StartElement:
			switch t.Name.Local {
			case "dict":
				dictDepth++
				curTag = ""
			case "array":
				arrayDepth++
				curTag = ""
			case "key", "string":
				curTag = t.Name.Local
				curText.Reset()
			default:
				curTag = ""
			}
		case xml.CharData:
			if curTag != "" {
				curText.Write(t)
			}
		case xml.EndElement:
			val := strings.TrimSpace(curText.String())
			switch t.Name.Local {
			case "key":
				if curTag == "key" && dictDepth == 1 && arrayDepth == 0 {
					topKey = val
				}
			case "string":
				if curTag == "string" {
					if dictDepth == 1 && arrayDepth == 0 {
						if topKey == "Label" && label == "" && val != "" {
							label = val
						}
						topKey = ""
					} else if dictDepth == 1 && arrayDepth == 1 && topKey == "ProgramArguments" && val != "" {
						strs = append(strs, val)
					}
				}
			case "array":
				if arrayDepth > 0 {
					arrayDepth--
				}
				if dictDepth == 1 && arrayDepth == 0 {
					topKey = ""
				}
			case "dict":
				if dictDepth > 0 {
					dictDepth--
				}
				if dictDepth == 1 && arrayDepth == 0 {
					topKey = ""
				}
			case "true", "false", "integer", "real", "date", "data":
				if dictDepth == 1 && arrayDepth == 0 {
					topKey = ""
				}
			}
			curTag = ""
		}
	}
	for i := 0; i < len(strs); i++ {
		s := strs[i]
		switch {
		case s == "--token-file" && i+1 < len(strs):
			tokenFile = strs[i+1]
			i++
		case strings.HasPrefix(s, "--token-file="):
			tokenFile = strings.TrimPrefix(s, "--token-file=")
		case bin == "" && (i == 0 || !strings.HasPrefix(strs[i-1], "-")) && (strings.HasSuffix(s, "node-agent") || strings.HasSuffix(s, "node-agent.exe")):
			bin = s
		}
	}
	return label, bin, tokenFile
}

func buildUninstallPlan() *uninstallPlan {
	home, _ := os.UserHomeDir()
	return buildUninstallPlanFor(runtime.GOOS, home, os.Getuid())
}

func buildUninstallPlanFor(goos, home string, uid int) *uninstallPlan {
	return buildUninstallPlanForWithSysUnit(goos, home, uid, "/etc/systemd/system/node-agent.service")
}

func buildUninstallPlanForWithSysUnit(goos, home string, uid int, sysUnit string) *uninstallPlan {
	p := &uninstallPlan{}
	joinPath := func(elem ...string) string {
		if goos == "windows" {
			return filepath.Join(elem...)
		}
		return unixpath.Join(elem...)
	}
	cleanPath := func(raw string) string {
		if goos == "windows" {
			return filepath.Clean(raw)
		}
		return unixpath.Clean(raw)
	}
	add := func(raw string) {
		if raw == "" {
			return
		}
		clean := cleanPath(raw)
		for _, e := range p.files {
			if e == clean {
				return
			}
		}
		p.files = append(p.files, clean)
	}

	// Standard install locations (both user-level and system-level variants).
	if goos == "windows" {
		add(joinPath(home, ".local", "bin", "node-agent.exe"))
		add(joinPath(home, ".local", "bin", "node-agent-watchdog.vbs"))
		add(joinPath(home, ".config", "node-agent.token"))
		add(joinPath(home, "AppData", "Roaming", "Microsoft", "Windows", "Start Menu", "Programs", "Startup", "node-agent.cmd"))
	} else {
		add("/usr/local/bin/node-agent")
		add(joinPath(home, ".local", "bin", "node-agent"))
		add("/etc/node-agent.token")
		add(joinPath(home, ".config", "node-agent.token"))
		add(joinPath(home, ".node-agent.log"))
		add("/var/log/node-agent.log")
	}

	switch goos {
	case "darwin":
		plist := joinPath(home, "Library", "LaunchAgents", "com.node-agent.plist")
		add(plist)
		label, bin, tok := parseLaunchdPlist(plist)
		if bin != "" || tok != "" {
			add(bin)
			add(tok)
		}
		if label == "" {
			label = "com.node-agent"
		}
		// bootout removes the launchd job AND terminates the process — it must
		// run last, after files are gone (KeepAlive would otherwise respawn us).
		// Target the service by label (`gui/<uid>/<label>`) so bootout still
		// succeeds after the plist file itself has already been deleted.
		p.stop = append(p.stop, []string{"launchctl", "bootout", fmt.Sprintf("gui/%d/%s", uid, label)})

	case "linux":
		userUnit := joinPath(home, ".config", "systemd", "user", "node-agent.service")
		switch {
		case fileExists(sysUnit):
			add(sysUnit)
			if bin, tok := parseSystemdUnit(sysUnit); bin != "" || tok != "" {
				add(bin)
				add(tok)
			}
			p.disable = append(p.disable, []string{"systemctl", "disable", "node-agent"})
			p.stop = append(p.stop,
				[]string{"systemctl", "daemon-reload"},
				[]string{"systemctl", "stop", "node-agent"},
			)
		case fileExists(userUnit):
			add(userUnit)
			if bin, tok := parseSystemdUnit(userUnit); bin != "" || tok != "" {
				add(bin)
				add(tok)
			}
			p.disable = append(p.disable, []string{"systemctl", "--user", "disable", "node-agent"})
			p.stop = append(p.stop,
				[]string{"systemctl", "--user", "daemon-reload"},
				[]string{"systemctl", "--user", "stop", "node-agent"},
			)
		default:
			// nohup mode: no autostart unit to disable; process exits cleanly
			// via gracefulShutdown without killing unrelated processes.
		}

	case "windows":
		p.disable = append(p.disable, []string{"schtasks", "/Delete", "/TN", "node-agent-watchdog", "/F"})
		p.stop = append(p.stop, []string{"schtasks", "/Delete", "/TN", "node-agent", "/F"})
	}
	return p
}

// execute runs the teardown and returns a log of what happened. It does not
// os.Exit — the caller decides (the final stop command usually kills us first).
func (p *uninstallPlan) execute() []string {
	var log []string
	run := func(args []string, desc string) {
		if len(args) == 0 {
			return
		}
		if err := exec.Command(args[0], args[1:]...).Run(); err != nil {
			log = append(log, fmt.Sprintf("%s failed: %v", desc, err))
		} else {
			log = append(log, desc+" ok")
		}
	}

	for _, c := range p.disable {
		run(c, "disable autostart")
	}
	for _, f := range p.files {
		if err := os.Remove(f); err == nil {
			log = append(log, "removed "+f)
		}
	}
	for _, c := range p.stop {
		run(c, "stop")
	}
	if runtime.GOOS == "windows" {
		if exe, err := os.Executable(); err == nil {
			scheduleSelfDelete(exe)
			log = append(log, "scheduled self-delete: "+exe)
		}
	}
	return log
}

func prepareUninstallWithConfig(cfg *config, b reqBody) (map[string]any, int, *uninstallPlan) {
	if cfg != nil && (cfg.allowlist != nil || hasSandboxRoots(cfg)) {
		return map[string]any{"error": "uninstall is not permitted when --allowlist or --root is configured"}, http.StatusForbidden, nil
	}
	plan := buildUninstallPlanFn()
	if b.DryRun != nil && *b.DryRun {
		return map[string]any{"ok": true, "dryRun": true, "targets": plan.files}, http.StatusOK, nil
	}
	return map[string]any{"ok": true, "message": "uninstall started — node will remove itself and exit"}, http.StatusOK, plan
}
