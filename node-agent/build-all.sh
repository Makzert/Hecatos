#!/usr/bin/env bash
# build-all.sh — build node-agent for all supported platforms (linux + darwin + windows × amd64 + arm64)
# and atomically emit manifest.json alongside the compiled binaries.
set -euo pipefail
CALLER_PWD="$PWD"
if [ -n "${HECATOS_OFFLINE_SIGNING_KEY_FILE:-}" ]; then
  case "$HECATOS_OFFLINE_SIGNING_KEY_FILE" in
    /*) ;;
    *) HECATOS_OFFLINE_SIGNING_KEY_FILE="$CALLER_PWD/$HECATOS_OFFLINE_SIGNING_KEY_FILE" ;;
  esac
fi
cd "$(dirname "${BASH_SOURCE[0]}")"

# 非交互 shell 可能没有 go（Homebrew / 官方安装位置），显式补入 PATH
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/local/go/bin:$PATH"

VERSION_FILE="./VERSION"
if [ ! -f "$VERSION_FILE" ]; then
  echo "Missing base version file: $VERSION_FILE" >&2
  exit 2
fi
RAW_BASE_VERSION="$(cat "$VERSION_FILE"; printf x)"
RAW_BASE_VERSION="${RAW_BASE_VERSION%x}"
BASE_VERSION="${RAW_BASE_VERSION%$'\n'}"
if [ "$BASE_VERSION" != "$RAW_BASE_VERSION" ]; then
  BASE_VERSION="${BASE_VERSION%$'\r'}"
fi
BASE_SEMVER_RE='^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'
if [[ "$BASE_VERSION" == *$'\n'* || "$BASE_VERSION" == *$'\r'* ]] || ! LC_ALL=C bash -c '[[ "$1" =~ $2 ]]' _ "$BASE_VERSION" "$BASE_SEMVER_RE"; then
  echo "VERSION file must contain single-line ASCII X.Y.Z base semver: $BASE_VERSION" >&2
  exit 2
fi
IFS=. read -r _bv_maj _bv_min _bv_patch <<< "$BASE_VERSION"
for _bv_part in "$_bv_maj" "$_bv_min" "$_bv_patch"; do
  if [ "${#_bv_part}" -gt 10 ] || [ "$_bv_part" -gt 2147483647 ]; then
    echo "BASE_VERSION numeric component exceeds 32-bit int max (2147483647): $BASE_VERSION" >&2
    exit 2
  fi
done

# Snapshot git metadata BEFORE creating any temp/staging paths or running go build.
GIT_COMMIT=""
GIT_SHORT=""
GIT_DIRTY="false"
if command -v git >/dev/null 2>&1 && git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  _raw_commit="$(git rev-parse --verify HEAD 2>/dev/null || true)"
  if LC_ALL=C bash -c '[[ "$1" =~ ^[0-9a-fA-F]{7,40}$ ]]' _ "$_raw_commit"; then
    GIT_COMMIT="$(printf '%s' "$_raw_commit" | tr '[:upper:]' '[:lower:]')"
  fi
  _raw_short="$(git rev-parse --verify --short HEAD 2>/dev/null || true)"
  if LC_ALL=C bash -c '[[ "$1" =~ ^[0-9a-fA-F]{7,40}$ ]]' _ "$_raw_short"; then
    GIT_SHORT="$(printf '%s' "$_raw_short" | tr '[:upper:]' '[:lower:]')"
  fi
  _raw_status="$(git status --porcelain -- . 2>/dev/null || true)"
  if [ -n "$_raw_status" ]; then
    GIT_DIRTY="true"
  fi
fi

VERSION="${VERSION:-${BASE_VERSION}-${GIT_SHORT:-dev}}"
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
if [ "${#BUILD_SEQ}" -gt 16 ] || { [ "${#BUILD_SEQ}" -eq 16 ] && LC_ALL=C bash -c '[[ "$1" > "9007199254740991" ]]' _ "$BUILD_SEQ"; }; then
  echo "BUILD_SEQ exceeds MAX_SAFE_INTEGER (9007199254740991): $BUILD_SEQ" >&2
  exit 2
fi

SIGNED="false"
if [ -n "${HECATOS_OFFLINE_SIGNING_KEY_FILE:-}" ]; then
  if [ ! -f "$HECATOS_OFFLINE_SIGNING_KEY_FILE" ]; then
    echo "Signing key file does not exist or is not a regular file: $HECATOS_OFFLINE_SIGNING_KEY_FILE" >&2
    exit 2
  fi
  if ! command -v node >/dev/null 2>&1; then
    echo "node is required when HECATOS_OFFLINE_SIGNING_KEY_FILE is set" >&2
    exit 1
  fi
  SIGNED="true"
fi

compute_sha256() {
  local target="$1"
  local digest=""
  if command -v sha256sum >/dev/null 2>&1; then
    digest="$(sha256sum "$target" | awk '{print tolower($1)}')"
  elif command -v shasum >/dev/null 2>&1; then
    digest="$(shasum -a 256 "$target" | awk '{print tolower($1)}')"
  elif command -v openssl >/dev/null 2>&1; then
    digest="$(openssl dgst -sha256 "$target" | awk '{print tolower($NF)}')"
  else
    echo "No sha256 tool found (need sha256sum, shasum, or openssl)" >&2
    return 1
  fi
  if ! LC_ALL=C bash -c '[[ "$1" =~ ^[0-9a-f]{64}$ ]]' _ "$digest"; then
    echo "Invalid sha256 digest for $target: $digest" >&2
    return 1
  fi
  printf '%s' "$digest"
}

PLATFORMS="linux amd64
linux arm64
darwin amd64
darwin arm64
windows amd64
windows arm64"

# Pre-check all 6 .sig refusal guards BEFORE starting any build.
while read -r os arch; do
  [ -n "$os" ] || continue
  ext=""; [ "$os" = "windows" ] && ext=".exe"
  out="node-agent-$os-$arch$ext"
  if { [ -e "$out.sig" ] || [ -L "$out.sig" ]; } && [ -z "${HECATOS_OFFLINE_SIGNING_KEY_FILE:-}" ]; then
    echo "Refusing to overwrite $out while $out.sig exists without HECATOS_OFFLINE_SIGNING_KEY_FILE (remove $out.sig or pass signing key)" >&2
    exit 2
  fi
done <<< "$PLATFORMS"

STAGE_DIR=""
cleanup() {
  if [ -n "${STAGE_DIR:-}" ]; then
    rm -rf -- "$STAGE_DIR"
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

STAGE_DIR="$(mktemp -d ./.build-all.tmp.XXXXXX)"

BUILD_STAMP="hecatos-build-meta|$VERSION|$BUILD_SEQ|end"
LDFLAGS="-s -w -X main.version=$VERSION -X main.buildSeq=$BUILD_SEQ -X main.buildStamp=$BUILD_STAMP"
BUILT_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
echo "== build version: $VERSION (buildSeq: $BUILD_SEQ) =="

ARTIFACTS_JSON=""
while read -r os arch; do
  [ -n "$os" ] || continue
  ext=""; [ "$os" = "windows" ] && ext=".exe"
  out="node-agent-$os-$arch$ext"
  stage_out="$STAGE_DIR/$out"
  echo "== build $os/$arch =="
  CGO_ENABLED=0 GOOS="$os" GOARCH="$arch" go build -trimpath -ldflags "$LDFLAGS" -o "$stage_out" .
  if [ "$SIGNED" = "true" ]; then
    node ./scripts/sign-update.mjs \
      --binary "$stage_out" \
      --key-file "$HECATOS_OFFLINE_SIGNING_KEY_FILE" \
      --os "$os" \
      --arch "$arch" \
      --version "$VERSION" \
      --build-seq "$BUILD_SEQ"
  fi
  sha="$(compute_sha256 "$stage_out")"
  size="$(wc -c < "$stage_out" | tr -d '[:space:]')"
  case "$size" in
    ''|0*|*[!0-9]*) echo "Invalid binary size for $stage_out: $size" >&2; exit 1 ;;
  esac
  sig_field=""
  if [ "$SIGNED" = "true" ]; then
    sig_field=", \"sigFile\": \"$out.sig\""
  fi
  entry="    \"$os/$arch\": { \"file\": \"$out\", \"sha256\": \"$sha\", \"size\": $size$sig_field }"
  if [ -n "$ARTIFACTS_JSON" ]; then
    ARTIFACTS_JSON="${ARTIFACTS_JSON},
${entry}"
  else
    ARTIFACTS_JSON="${entry}"
  fi
done <<< "$PLATFORMS"

cat > "$STAGE_DIR/manifest.json" <<EOF
{
  "schemaVersion": 1,
  "version": "$VERSION",
  "baseVersion": "$BASE_VERSION",
  "buildSeq": $BUILD_SEQ,
  "gitCommit": "$GIT_COMMIT",
  "gitDirty": $GIT_DIRTY,
  "builtAt": "$BUILT_AT",
  "signed": $SIGNED,
  "artifacts": {
$ARTIFACTS_JSON
  }
}
EOF
chmod 0644 "$STAGE_DIR/manifest.json"

# Promote all 6 binaries (+ optional .sig) first, and manifest.json last so concurrent
# readers never observe a newer manifest pointing to older on-disk binaries.
while read -r os arch; do
  [ -n "$os" ] || continue
  ext=""; [ "$os" = "windows" ] && ext=".exe"
  out="node-agent-$os-$arch$ext"
  mv -f "$STAGE_DIR/$out" "./$out"
  if [ "$SIGNED" = "true" ]; then
    mv -f "$STAGE_DIR/$out.sig" "./$out.sig"
  fi
done <<< "$PLATFORMS"
mv -f "$STAGE_DIR/manifest.json" ./manifest.json

echo "✅ done"
ls -lh node-agent-* manifest.json
