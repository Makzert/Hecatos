#!/usr/bin/env bash
# build-all.sh — build node-agent for all supported platforms (linux + darwin + windows × amd64 + arm64).
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

# 非交互 shell 可能没有 go（Homebrew / 官方安装位置），显式补入 PATH
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/local/go/bin:$PATH"

VERSION="${VERSION:-0.4.0-$(git rev-parse --short HEAD 2>/dev/null || echo dev)}"
SEMVER_RE='^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[A-Za-z0-9._-]+)?(\+[A-Za-z0-9._-]+)?$'
if [[ "$VERSION" == *$'\n'* || "$VERSION" == *$'\r'* ]] || ! LC_ALL=C bash -c '[[ "$1" =~ $2 ]]' _ "$VERSION" "$SEMVER_RE"; then
  echo "VERSION must be single-line ASCII X.Y.Z semver without leading 'v': $VERSION" >&2
  exit 2
fi
IFS=. read -r _sv_maj _sv_min _sv_patch <<< "${VERSION%%[-+]*}"
for _sv_part in "$_sv_maj" "$_sv_min" "$_sv_patch"; do
  if [ "${#_sv_part}" -gt 10 ] || [ "$_sv_part" -gt 2147483647 ]; then
    echo "VERSION numeric component exceeds 32-bit int max (2147483647): $VERSION" >&2
    exit 2
  fi
done
BUILD_SEQ="${BUILD_SEQ:-$(date +%s)}"
case "$BUILD_SEQ" in
  ''|*[!0-9]*|0*) echo "BUILD_SEQ must be a positive integer: $BUILD_SEQ" >&2; exit 2 ;;
esac
if [ -n "${HECATOS_OFFLINE_SIGNING_KEY_FILE:-}" ] && ! command -v node >/dev/null 2>&1; then
  echo "node is required when HECATOS_OFFLINE_SIGNING_KEY_FILE is set" >&2
  exit 1
fi
BUILD_STAMP="hecatos-build-meta|$VERSION|$BUILD_SEQ|end"
LDFLAGS="-s -w -X main.version=$VERSION -X main.buildSeq=$BUILD_SEQ -X main.buildStamp=$BUILD_STAMP"
echo "== build version: $VERSION (buildSeq: $BUILD_SEQ) =="

while read -r os arch; do
  [ -n "$os" ] || continue
  ext=""; [ "$os" = "windows" ] && ext=".exe"
  out="node-agent-$os-$arch$ext"
  if [ -f "$out.sig" ] && [ -z "${HECATOS_OFFLINE_SIGNING_KEY_FILE:-}" ]; then
    echo "Refusing to overwrite $out while $out.sig exists without HECATOS_OFFLINE_SIGNING_KEY_FILE (remove $out.sig or pass signing key)" >&2
    exit 2
  fi
  echo "== build $os/$arch =="
  CGO_ENABLED=0 GOOS="$os" GOARCH="$arch" go build -trimpath -ldflags "$LDFLAGS" -o "$out" .
  if [ -n "${HECATOS_OFFLINE_SIGNING_KEY_FILE:-}" ]; then
    node ./scripts/sign-update.mjs \
      --binary "$out" \
      --key-file "$HECATOS_OFFLINE_SIGNING_KEY_FILE" \
      --os "$os" \
      --arch "$arch" \
      --version "$VERSION" \
      --build-seq "$BUILD_SEQ"
  fi
done <<'EOF'
linux amd64
linux arm64
darwin amd64
darwin arm64
windows amd64
windows arm64
EOF
echo "✅ done"
ls -lh node-agent-*
