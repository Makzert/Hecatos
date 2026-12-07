package main

import (
	"errors"
	"fmt"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"strings"
)

var (
	errCopyIntoSelf  = errors.New("cannot copy directory into itself")
	errPathForbidden = errors.New("path is not permitted")
)

type stringListFlag []string

func (s *stringListFlag) String() string {
	return strings.Join(*s, ",")
}

func (s *stringListFlag) Set(value string) error {
	value = strings.TrimSpace(value)
	if value == "" {
		return fmt.Errorf("empty value")
	}
	*s = append(*s, value)
	return nil
}

func hasSandboxRoots(cfg *config) bool {
	return cfg != nil && len(cfg.roots) > 0
}

func isASCIILetter(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z')
}

func isWindowsUNCRoot(uncTail string) bool {
	if uncTail == "" || uncTail[0] == '\\' {
		return path.Clean("/"+strings.ReplaceAll(uncTail, "\\", "/")) == "/"
	}
	idx1 := strings.IndexByte(uncTail, '\\')
	if idx1 < 0 {
		return true
	}
	afterServer := uncTail[idx1+1:]
	if afterServer == "" {
		return true
	}
	if afterServer[0] == '\\' {
		return strings.Trim(afterServer, "\\") == ""
	}
	idx2 := strings.IndexByte(afterServer, '\\')
	if idx2 < 0 {
		return true
	}
	rem := afterServer[idx2:]
	return path.Clean(strings.ReplaceAll(rem, "\\", "/")) == "/"
}

// isFilesystemRootForOS reports whether p refers to a filesystem or UNC share
// root on goos using OS-independent string parsing.
func isFilesystemRootForOS(p, goos string) bool {
	if p == "" {
		return false
	}
	if goos != "windows" {
		return path.Clean(p) == "/"
	}
	s := strings.ReplaceAll(p, "/", "\\")
	if strings.HasPrefix(s, "\\\\?\\") || strings.HasPrefix(s, "\\\\.\\") {
		tail := s[4:]
		if len(tail) >= 4 && strings.EqualFold(tail[:4], "UNC\\") {
			return isWindowsUNCRoot(tail[4:])
		}
		if len(tail) >= 2 && isASCIILetter(tail[0]) && tail[1] == ':' {
			rest := tail[2:]
			if rest == "" {
				return true
			}
			if !strings.HasPrefix(rest, "\\") {
				return false
			}
			return path.Clean(strings.ReplaceAll(rest, "\\", "/")) == "/"
		}
		trimmed := strings.TrimRight(tail, "\\")
		return trimmed == "" || !strings.ContainsRune(trimmed, '\\')
	}
	if strings.HasPrefix(s, "\\\\") {
		return isWindowsUNCRoot(s[2:])
	}
	if len(s) >= 2 && isASCIILetter(s[0]) && s[1] == ':' {
		rest := s[2:]
		if !strings.HasPrefix(rest, "\\") {
			return false
		}
		return path.Clean(strings.ReplaceAll(rest, "\\", "/")) == "/"
	}
	if strings.HasPrefix(s, "\\") {
		return path.Clean(strings.ReplaceAll(s, "\\", "/")) == "/"
	}
	return false
}

func normalizeRoots(raw []string) ([]string, error) {
	if len(raw) == 0 {
		return nil, nil
	}
	out := make([]string, 0, len(raw))
	for _, r := range raw {
		if strings.ContainsRune(r, '\x00') || strings.TrimSpace(r) == "" {
			return nil, fmt.Errorf("invalid --root value %q", r)
		}
		if isFilesystemRootForOS(r, runtime.GOOS) {
			return nil, fmt.Errorf("refusing filesystem root as --root: %q", r)
		}
		abs, err := filepath.Abs(r)
		if err != nil {
			return nil, fmt.Errorf("resolve --root %q: %w", r, err)
		}
		if isFilesystemRootForOS(abs, runtime.GOOS) {
			return nil, fmt.Errorf("refusing filesystem root as --root: %q", r)
		}
		real, err := filepath.EvalSymlinks(abs)
		if err != nil {
			return nil, fmt.Errorf("resolve --root %q: %w", r, err)
		}
		clean := filepath.Clean(real)
		if isFilesystemRootForOS(clean, runtime.GOOS) {
			return nil, fmt.Errorf("refusing filesystem root as --root: %q", r)
		}
		info, err := os.Stat(clean)
		if err != nil {
			return nil, fmt.Errorf("stat --root %q: %w", r, err)
		}
		if !info.IsDir() {
			return nil, fmt.Errorf("--root %q is not a directory", r)
		}
		out = append(out, clean)
	}
	return out, nil
}

func canonicalRootPair(root string) (rawAbs, canon string) {
	abs, err := filepath.Abs(root)
	if err != nil {
		return filepath.Clean(root), filepath.Clean(root)
	}
	rawAbs = filepath.Clean(abs)
	if real, err := filepath.EvalSymlinks(rawAbs); err == nil {
		return rawAbs, filepath.Clean(real)
	}
	return rawAbs, rawAbs
}

func isWithinRoot(root, target string) bool {
	return isWithinRootForOS(root, target, runtime.GOOS)
}

func isWithinRootForOS(root, target, goos string) bool {
	if root == "" || target == "" {
		return false
	}
	r := filepath.Clean(root)
	t := filepath.Clean(target)
	if goos == "windows" {
		if !strings.EqualFold(filepath.VolumeName(r), filepath.VolumeName(t)) {
			return false
		}
		r = strings.ToLower(r)
		t = strings.ToLower(t)
	}
	rel, err := filepath.Rel(r, t)
	if err != nil {
		return false
	}
	return rel == "." || (rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)))
}

// isLinkOrJunction detects POSIX/Windows symlinks (os.ModeSymlink) as well as
// Windows NTFS directory junctions / mount points (os.ModeIrregular in Go 1.23+).
func isLinkOrJunction(p string, st os.FileInfo) (bool, error) {
	if st.Mode()&os.ModeSymlink != 0 {
		return true, nil
	}
	if runtime.GOOS == "windows" && st.Mode()&os.ModeIrregular != 0 {
		if _, err := os.Readlink(p); err == nil {
			return true, nil
		} else if errors.Is(err, os.ErrNotExist) {
			return false, nil
		} else {
			return true, err
		}
	}
	return false, nil
}

func isDarwinSystemSymlink(p string) bool {
	if runtime.GOOS != "darwin" {
		return false
	}
	clean := filepath.Clean(p)
	if clean != "/tmp" && clean != "/var" && clean != "/etc" {
		return false
	}
	target, err := os.Readlink(clean)
	if err != nil {
		return false
	}
	return target == "private"+clean || target == "/private"+clean
}

func isAllowedRootPrefixSymlink(cfg *config, cur string) bool {
	if cfg == nil {
		return false
	}
	cleanCur := filepath.Clean(cur)
	for _, r := range cfg.rawRoots {
		if abs, err := filepath.Abs(r); err == nil && isWithinRoot(cleanCur, filepath.Clean(abs)) {
			return true
		}
	}
	for _, r := range cfg.roots {
		if abs, err := filepath.Abs(r); err == nil && isWithinRoot(cleanCur, filepath.Clean(abs)) {
			return true
		}
	}
	return false
}

func hasDisallowedSymlink(cfg *config, targetAbs string, checkLeaf bool) bool {
	cur := filepath.Clean(targetAbs)
	if !checkLeaf {
		parent := filepath.Dir(cur)
		if parent == cur {
			return false
		}
		cur = parent
	}
	for {
		st, err := os.Lstat(cur)
		if err != nil {
			if !os.IsNotExist(err) {
				return true
			}
		} else {
			isLink, lerr := isLinkOrJunction(cur, st)
			if lerr != nil || isLink {
				if !isDarwinSystemSymlink(cur) && !isAllowedRootPrefixSymlink(cfg, cur) {
					return true
				}
			}
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return false
		}
		cur = parent
	}
}

// evalPathAllowMissing resolves abs by walking up to the deepest existing
// ancestor, canonicalizing it with filepath.EvalSymlinks, and re-attaching
// any missing tail components.
func evalPathAllowMissing(abs string) (string, error) {
	abs = filepath.Clean(abs)
	if real, err := filepath.EvalSymlinks(abs); err == nil {
		return filepath.Clean(real), nil
	} else if !os.IsNotExist(err) {
		return "", err
	}
	var tail []string
	cur := abs
	for {
		if real, err := filepath.EvalSymlinks(cur); err == nil {
			out := real
			for i := len(tail) - 1; i >= 0; i-- {
				out = filepath.Join(out, tail[i])
			}
			return filepath.Clean(out), nil
		} else if !os.IsNotExist(err) {
			return "", err
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return abs, nil
		}
		tail = append(tail, filepath.Base(cur))
		cur = parent
	}
}

// isDirInsideSelf checks whether realDst is realSrc or a descendant of realSrc.
// When strictDescendant is true (used by /fs/mv), equal directories (including
// case-only renames on case-insensitive APFS/NTFS) return false.
func isDirInsideSelf(realSrc, realDst string, strictDescendant bool) bool {
	if !strictDescendant && isWithinRoot(realSrc, realDst) {
		return true
	}
	if strictDescendant && isWithinRoot(realSrc, realDst) {
		r, t := filepath.Clean(realSrc), filepath.Clean(realDst)
		if runtime.GOOS == "windows" {
			r, t = strings.ToLower(r), strings.ToLower(t)
		}
		if r != t {
			return true
		}
	}
	srcInfo, err := os.Stat(realSrc)
	if err != nil {
		return false
	}
	cur := filepath.Clean(realDst)
	if strictDescendant {
		parent := filepath.Dir(cur)
		if parent == cur {
			return false
		}
		cur = parent
	}
	for {
		if curInfo, serr := os.Stat(cur); serr == nil && os.SameFile(srcInfo, curInfo) {
			return true
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return false
		}
		cur = parent
	}
}

func matchConfiguredRoot(cfg *config, resolved string) bool {
	if !hasSandboxRoots(cfg) {
		return true
	}
	for _, r := range cfg.roots {
		rawAbs, canon := canonicalRootPair(r)
		if isWithinRoot(canon, resolved) || (rawAbs != canon && isWithinRoot(rawAbs, resolved)) {
			return true
		}
	}
	return false
}

// isConfiguredRootDir reports whether target is a configured --root directory
// itself (so /fs/rm and /fs/mv cannot delete or replace a sandbox root).
func isConfiguredRootDir(cfg *config, target string) bool {
	if !hasSandboxRoots(cfg) {
		return false
	}
	cleanTarget := filepath.Clean(target)
	for _, r := range cfg.roots {
		rawAbs, canon := canonicalRootPair(r)
		if isWithinRoot(cleanTarget, canon) || (rawAbs != canon && isWithinRoot(cleanTarget, rawAbs)) {
			return true
		}
	}
	return false
}

func joinRootRel(parent, name string) string {
	if parent == "" || parent == "." {
		return name
	}
	return filepath.Join(parent, name)
}

// isRootLinkOrJunction detects symlinks and Windows NTFS junctions via an *os.Root.
func isRootLinkOrJunction(root *os.Root, rel string, st os.FileInfo) (bool, error) {
	if st.Mode()&os.ModeSymlink != 0 {
		return true, nil
	}
	if runtime.GOOS == "windows" && st.Mode()&os.ModeIrregular != 0 {
		if _, err := root.Readlink(rel); err == nil {
			return true, nil
		} else if errors.Is(err, os.ErrNotExist) {
			return false, nil
		} else {
			return true, err
		}
	}
	return false, nil
}

// openRootFor returns the cached kernel-pinned *os.Root matching the longest
// configured --root prefix for resolvedAbs along with the clean relative path
// inside that root ("." for the root itself, never leading with a slash).
func (cfg *config) openRootFor(resolvedAbs string) (*os.Root, string, error) {
	if !hasSandboxRoots(cfg) {
		return nil, "", fmt.Errorf("sandbox roots are not configured")
	}
	target := filepath.Clean(resolvedAbs)
	bestCanon := ""
	bestRel := ""
	for _, r := range cfg.roots {
		rawAbs, canon := canonicalRootPair(r)
		matchedBase := ""
		if isWithinRoot(canon, target) {
			matchedBase = canon
		} else if rawAbs != canon && isWithinRoot(rawAbs, target) {
			matchedBase = rawAbs
		}
		if matchedBase == "" {
			continue
		}
		rel, err := filepath.Rel(matchedBase, target)
		if err != nil {
			continue
		}
		if rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
			continue
		}
		if len(canon) > len(bestCanon) {
			bestCanon = canon
			bestRel = rel
		}
	}
	if bestCanon == "" {
		return nil, "", fmt.Errorf("%w: path %q is outside allowed roots", errPathForbidden, resolvedAbs)
	}
	if bestRel == "" {
		bestRel = "."
	}
	cfg.sandboxRootsMu.Lock()
	defer cfg.sandboxRootsMu.Unlock()
	if cfg.sandboxRootsClosed {
		return nil, "", os.ErrClosed
	}
	if cfg.sandboxRoots == nil {
		cfg.sandboxRoots = make(map[string]*os.Root)
	}
	if root, ok := cfg.sandboxRoots[bestCanon]; ok && root != nil {
		return root, bestRel, nil
	}
	root, err := os.OpenRoot(bestCanon)
	if err != nil {
		return nil, "", fmt.Errorf("open sandbox root %q: %w", bestCanon, err)
	}
	cfg.sandboxRoots[bestCanon] = root
	return root, bestRel, nil
}

// openRootFileNoSymlink verifies via root.Lstat (when rel != ".") that rel is
// not a symlink or NTFS junction, then opens it via root.Open.
func openRootFileNoSymlink(root *os.Root, rel, fullAbs string) (*os.File, error) {
	if rel != "." {
		st, err := root.Lstat(rel)
		if err != nil {
			return nil, err
		}
		if isLink, lerr := isRootLinkOrJunction(root, rel, st); lerr != nil || isLink {
			return nil, fmt.Errorf("%w: symlinks are not permitted under --root: %s", errPathForbidden, fullAbs)
		}
	}
	return root.Open(rel)
}

// openInRootNoSymlink opens fullAbs either directly via os.Open (when --root is
// not configured) or confined to the matching *os.Root without following
// symlinks/junctions. Root resolution and symlink rejections wrap errPathForbidden.
func openInRootNoSymlink(cfg *config, fullAbs string) (*os.File, error) {
	if !hasSandboxRoots(cfg) {
		return os.Open(fullAbs)
	}
	root, rel, err := cfg.openRootFor(fullAbs)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", errPathForbidden, err)
	}
	return openRootFileNoSymlink(root, rel, fullAbs)
}

// closeRoots releases all lazily-opened *os.Root directory descriptors and
// prevents subsequent openRootFor calls from reopening them.
func (cfg *config) closeRoots() {
	if cfg == nil {
		return
	}
	cfg.sandboxRootsMu.Lock()
	cfg.sandboxRootsClosed = true
	roots := cfg.sandboxRoots
	cfg.sandboxRoots = nil
	cfg.sandboxRootsMu.Unlock()
	for _, r := range roots {
		if r != nil {
			_ = r.Close()
		}
	}
}

// resolveSafePath enforces --root containment. When --root is configured,
// symlinks and Windows NTFS junctions are never followed (except Darwin OS
// system links /tmp, /var, /etc and configured --root prefix symlinks).
func resolveSafePath(cfg *config, rawPath string, followLeaf bool) (string, string, int) {
	abs, err := absPath(rawPath)
	if err != nil {
		return "", err.Error(), http.StatusBadRequest
	}
	if !hasSandboxRoots(cfg) {
		return abs, "", 0
	}
	if hasDisallowedSymlink(cfg, abs, followLeaf) {
		return "", "symlinks are not permitted under --root: " + rawPath, http.StatusForbidden
	}

	var resolved string
	if followLeaf {
		resolved, err = evalPathAllowMissing(abs)
		if err != nil {
			return "", fmt.Sprintf("cannot resolve path %q: %v", rawPath, err), http.StatusForbidden
		}
		if hasDisallowedSymlink(cfg, resolved, true) {
			return "", "symlinks are not permitted under --root: " + rawPath, http.StatusForbidden
		}
	} else {
		parent := filepath.Dir(abs)
		if parent == abs {
			resolved, err = evalPathAllowMissing(abs)
			if err != nil {
				return "", fmt.Sprintf("cannot resolve path %q: %v", rawPath, err), http.StatusForbidden
			}
		} else {
			resolvedParent, rerr := evalPathAllowMissing(parent)
			if rerr != nil {
				return "", fmt.Sprintf("cannot resolve parent of %q: %v", rawPath, rerr), http.StatusForbidden
			}
			resolved = filepath.Join(resolvedParent, filepath.Base(abs))
		}
	}

	if !matchConfiguredRoot(cfg, resolved) {
		return "", fmt.Sprintf("path %q is outside allowed roots", rawPath), http.StatusForbidden
	}
	return resolved, "", 0
}

// rejectTreeSymlinksInRoot validates that rel (and every descendant when rel is
// a directory) contains no symlinks or junctions, executing all I/O through root.
func rejectTreeSymlinksInRoot(root *os.Root, rel, fullAbs string) error {
	if rel != "." {
		st, err := root.Lstat(rel)
		if err != nil {
			if os.IsNotExist(err) {
				return nil
			}
			return fmt.Errorf("%w: cannot inspect %q: %v", errPathForbidden, fullAbs, err)
		}
		isLink, lerr := isRootLinkOrJunction(root, rel, st)
		if lerr != nil || isLink {
			return fmt.Errorf("%w: symlinks are not permitted under --root (%s)", errPathForbidden, fullAbs)
		}
		if !st.IsDir() {
			return nil
		}
	}
	dirFile, err := root.Open(rel)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return fmt.Errorf("%w: cannot open directory %q: %v", errPathForbidden, fullAbs, err)
	}
	entries, err := dirFile.ReadDir(-1)
	_ = dirFile.Close()
	if err != nil {
		return fmt.Errorf("%w: cannot read directory %q: %v", errPathForbidden, fullAbs, err)
	}
	for _, e := range entries {
		childRel := joinRootRel(rel, e.Name())
		childAbs := filepath.Join(fullAbs, e.Name())
		if e.Type()&os.ModeSymlink != 0 {
			return fmt.Errorf("%w: symlinks are not permitted under --root (%s)", errPathForbidden, childAbs)
		}
		if err := rejectTreeSymlinksInRoot(root, childRel, childAbs); err != nil {
			return err
		}
	}
	return nil
}
