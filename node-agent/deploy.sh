#!/usr/bin/env bash
# Stage before stopping the exact systemd installation.
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NODE_HOST="${NODE_HOST:-root@test}"
ARCH="${ARCH:-amd64}"
SERVICE="${SERVICE:-node-agent}"
REMOTE_BIN="${REMOTE_BIN:-/usr/local/bin/node-agent}"
CHECK_ONLY=0
for arg in "$@"; do
  case "$arg" in
    --check) CHECK_ONLY=1 ;;
    --arm64) ARCH=arm64 ;;
    --amd64) ARCH=amd64 ;;
    -h|--help)
      cat <<'EOF'
用法：./deploy.sh [--check] [--arm64|--amd64]
NODE_HOST 指定 SSH 目标，SERVICE 指定准确 systemd 单元。
构建与上传先于停服务；失败恢复备份并保持停止。
EOF
      exit 0 ;;
    *) echo "未知参数: $arg" >&2; exit 2 ;;
  esac
done
case "$REMOTE_BIN" in /*) : ;; *) echo "远端路径必须绝对路径" >&2; exit 2 ;; esac
EXPLICIT_LOCAL_BIN="${LOCAL_BIN:-}"
LOCAL_BIN="${LOCAL_BIN:-$DIR/node-agent-linux-$ARCH}"
remote_hash_command="$(printf 'sha256sum -- %q' "$REMOTE_BIN")"
check_hash() {
  local actual expected
  [ -f "$LOCAL_BIN" ] || { echo "本地二进制不存在: $LOCAL_BIN" >&2; return 1; }
  expected="$(shasum -a 256 "$LOCAL_BIN" | cut -d' ' -f1)" || return 1
  actual="$(ssh -o BatchMode=yes -- "$NODE_HOST" "$remote_hash_command" | cut -d' ' -f1)" || return 1
  case "$expected" in
    ''|*[!0-9a-fA-F]*) return 1 ;;
    *) [ "${#expected}" -eq 64 ] || return 1 ;;
  esac
  [ "$actual" = "$expected" ]
}
if [ "$CHECK_ONLY" = 1 ]; then
  if check_hash; then
    echo "二进制哈希一致"
    exit 0
  fi
  echo "二进制哈希不一致或校验失败" >&2
  exit 1
fi
if [ -n "$EXPLICIT_LOCAL_BIN" ]; then
  if [ ! -f "$EXPLICIT_LOCAL_BIN" ]; then
    echo "指定的 LOCAL_BIN 不存在: $EXPLICIT_LOCAL_BIN" >&2
    exit 2
  fi
  LOCAL_BIN="$EXPLICIT_LOCAL_BIN"
else
  if [ -f "$LOCAL_BIN.sig" ] && [ -z "${HECATOS_OFFLINE_SIGNING_KEY_FILE:-}" ]; then
    echo "发现已签名的 $LOCAL_BIN.sig：为避免覆盖二进制导致签名失配，请用 LOCAL_BIN=\"$LOCAL_BIN\" ./deploy.sh 直接部署现有产物，或传入 HECATOS_OFFLINE_SIGNING_KEY_FILE 重新签名" >&2
    exit 2
  fi
  if [ -n "${HECATOS_OFFLINE_SIGNING_KEY_FILE:-}" ] && ! command -v node >/dev/null 2>&1; then
    echo "node is required when HECATOS_OFFLINE_SIGNING_KEY_FILE is set" >&2
    exit 1
  fi
  stage="$(mktemp -d "${TMPDIR:-/tmp}/node-agent-deploy.XXXXXXXX")"
  trap 'rm -rf "$stage"' EXIT
  VERSION="${VERSION:-0.4.0-$(git -C "$DIR" rev-parse --short HEAD 2>/dev/null || echo dev)}"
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
  BUILD_STAMP="hecatos-build-meta|$VERSION|$BUILD_SEQ|end"
  (cd "$DIR" && CGO_ENABLED=0 GOOS=linux GOARCH="$ARCH" go build -trimpath -ldflags "-s -w -X main.version=$VERSION -X main.buildSeq=$BUILD_SEQ -X main.buildStamp=$BUILD_STAMP" -o "$stage/node-agent" .)
  install -m 0755 "$stage/node-agent" "$LOCAL_BIN"
  if [ -n "${HECATOS_OFFLINE_SIGNING_KEY_FILE:-}" ]; then
    node "$DIR/scripts/sign-update.mjs" \
      --binary "$LOCAL_BIN" \
      --key-file "$HECATOS_OFFLINE_SIGNING_KEY_FILE" \
      --os linux \
      --arch "$ARCH" \
      --version "$VERSION" \
      --build-seq "$BUILD_SEQ"
  fi
fi
expected_sha="$(shasum -a 256 "$LOCAL_BIN" | cut -d' ' -f1)"
remote_stage="$(ssh -o BatchMode=yes -- "$NODE_HOST" 'mktemp -d /tmp/node-agent-deploy.XXXXXXXX')"
case "$remote_stage" in /tmp/node-agent-deploy.*) : ;; *) echo "远端未返回唯一暂存目录" >&2; exit 1 ;; esac
scp -o BatchMode=yes -- "$LOCAL_BIN" "$NODE_HOST:$remote_stage/node-agent"
remote_command="$(printf 'bash -s -- %q %q %q %q' "$remote_stage" "$REMOTE_BIN" "$SERVICE" "$expected_sha")"
ssh -o BatchMode=yes -- "$NODE_HOST" "$remote_command" <<'REMOTE'
set -euo pipefail
stage=$1; binary=$2; service=$3; expected=$4
[ "$(sha256sum "$stage/node-agent" | cut -d' ' -f1)" = "$expected" ] || { echo "暂存二进制哈希不符" >&2; exit 1; }
changed=0
finish() {
  result=$?; trap - EXIT
  if [ "$result" != 0 ] && [ "$changed" = 1 ]; then
    systemctl stop -- "$service" || true
    if [ -f "$stage/previous-binary" ]; then install -m 0755 "$stage/previous-binary" "$binary" || true; fi
    echo "部署失败，服务保持停止，备份位于 $stage。" >&2
  elif [ "$result" = 0 ]; then rm -rf "$stage"; fi
  exit "$result"
}
trap finish EXIT
systemctl stop -- "$service"
changed=1
if [ -f "$binary" ]; then cp "$binary" "$stage/previous-binary"; fi
mkdir -p "$(dirname "$binary")"
install -m 0755 "$stage/node-agent" "$binary.next"
mv -f "$binary.next" "$binary"
systemctl start -- "$service"
verified=0
for attempt in $(seq 1 20); do
  if systemctl is-active --quiet -- "$service"; then verified=1; break; fi
  sleep 1
done
[ "$verified" = 1 ] || { echo "部署后验证失败" >&2; exit 1; }
[ "$(sha256sum "$binary" | cut -d' ' -f1)" = "$expected" ]
REMOTE
echo "部署与运行验证完成"
