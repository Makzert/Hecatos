#!/usr/bin/env bash
# node-agent 一键接入脚本
# 由 bootstrap server 动态渲染（{{SERVER}} → 服务器地址），
# 新机器上执行（HTTPS + SPKI 指纹固定，命令由 /onboard invite 自动生成）:
#   curl -fsS -k --pinnedpubkey '{{TLS_PIN}}' https://{{SERVER}}/i/<邀请码> | bash
set -euo pipefail

SERVER="{{SERVER}}"
SCHEME="{{SCHEME}}"
TLS_PIN="{{TLS_PIN}}"
SHA256_LINUX_AMD64="{{SHA256_LINUX_AMD64}}"
SHA256_LINUX_ARM64="{{SHA256_LINUX_ARM64}}"
SHA256_DARWIN_AMD64="{{SHA256_DARWIN_AMD64}}"
SHA256_DARWIN_ARM64="{{SHA256_DARWIN_ARM64}}"
INVITE=""
FORCE=0
TAILSCALE=0
LEGACY_HTTP=0
for a in "$@"; do
  case "$a" in
    --force) FORCE=1 ;;
    --tailscale) TAILSCALE=1 ;;
    --legacy-http) LEGACY_HTTP=1 ;;
    --invite=*) INVITE="${a#--invite=}" ;;
    --*) : ;;
    *) [ -n "$INVITE" ] || INVITE="$a" ;;
  esac
done
if [ "$TAILSCALE" = "1" ] && [ "$LEGACY_HTTP" = "1" ]; then
  echo "--tailscale 与 --legacy-http 不能同时使用" >&2
  exit 1
fi
if [ -z "$INVITE" ]; then INVITE="{{INVITE}}"; fi
# 邀请码格式校验（不依赖模板字面量，避免被渲染替换后误判）
case "$INVITE" in
  ""|*[!A-Za-z0-9._~-]*)
    echo "邀请码无效或安装入口已升级，请重新获取 /i/<邀请码> 安装命令"
    exit 1
    ;;
  *) : ;;
esac
case "$SCHEME" in
  https)
    case "$TLS_PIN" in
      sha256//[A-Za-z0-9+/=]*)
        case "$TLS_PIN" in
          sha256//*[!A-Za-z0-9+/=]*)
            echo "❌ 无效的 TLS SPKI 指纹 (TLS_PIN): $TLS_PIN" >&2
            exit 1
            ;;
        esac
        ;;
      *)
        echo "❌ HTTPS 模式缺少有效的 TLS SPKI 指纹 (sha256//...)，拒绝连接" >&2
        exit 1
        ;;
    esac
    ;;
  http) : ;;
  *)
    echo "❌ 无效的引导协议 SCHEME: $SCHEME（仅支持 https 或 http）" >&2
    exit 1
    ;;
esac

onboarding_curl() {
  if [ "$SCHEME" = "https" ]; then
    if ! curl -fsS --proto "=https" -k --pinnedpubkey "$TLS_PIN" --retry 2 --retry-delay 1 -H "X-Onboard-Invite: $INVITE" "$@"; then
      echo "下载失败：邀请码无效、TLS 指纹不匹配或 onboarding 服务拒绝了请求" >&2
      return 1
    fi
  else
    if ! curl -fsSL --retry 2 --retry-delay 1 -H "X-Onboard-Invite: $INVITE" "$@"; then
      echo "下载失败：邀请码无效、已撤销或 onboarding 服务拒绝了请求" >&2
      return 1
    fi
  fi
}

echo "== 1/6 检测平台 =="
OS="$(uname -s)"; MACH="$(uname -m)"
case "$OS" in Linux) os=linux ;; Darwin) os=darwin ;; *) echo "不支持的系统: $OS"; exit 1 ;; esac
case "$MACH" in x86_64|amd64) arch=amd64 ;; aarch64|arm64) arch=arm64 ;; *) echo "不支持的架构: $MACH"; exit 1 ;; esac
echo "平台: $os/$arch ($OS $MACH)"

case "$os/$arch" in
  linux/amd64) EXPECTED_SHA256="$SHA256_LINUX_AMD64" ;;
  linux/arm64) EXPECTED_SHA256="$SHA256_LINUX_ARM64" ;;
  darwin/amd64) EXPECTED_SHA256="$SHA256_DARWIN_AMD64" ;;
  darwin/arm64) EXPECTED_SHA256="$SHA256_DARWIN_ARM64" ;;
  *) echo "不支持的平台: $os/$arch" >&2; exit 1 ;;
esac
case "$EXPECTED_SHA256" in
  *[!0-9a-f]*)
    echo "❌ 引导脚本中缺少有效的 $os/$arch 二进制 SHA-256 校验和，拒绝安装" >&2
    exit 1
    ;;
esac
if [ "${#EXPECTED_SHA256}" -ne 64 ]; then
  echo "❌ 引导脚本中缺少有效的 $os/$arch 二进制 SHA-256 校验和（期望 64 位小写十六进制），拒绝安装" >&2
  exit 1
fi

if [ -f "$HOME/.config/node-agent/agent.json" ] || [ -f /etc/node-agent/agent.json ]; then
  echo "检测到旧版 Supervised Runtime v2 配置（agent.json）；请先停用并清理旧 v2 服务与 agent.json 后，再重新运行本脚本安装单进程 node-agent。" >&2
  exit 1
fi

NODE_TRANSPORT=""
NODE_URL=""
if [ "$TAILSCALE" = "1" ]; then
  echo "== Tailscale 模式检查 =="
  if ! command -v tailscale >/dev/null 2>&1; then
    echo "❌ 未找到 tailscale 客户端，请先安装并登录后重试" >&2
    exit 1
  fi
  if ! tailscale status >/dev/null 2>&1; then
    echo "❌ Tailscale 未登录或状态不可用，请先执行 tailscale up" >&2
    exit 1
  fi
  TAILSCALE_IP="$(tailscale ip -4 2>/dev/null | awk 'NF { print $1; exit }')"
  case "$TAILSCALE_IP" in
    100.*) : ;;
    *) echo "❌ 无法获取有效的 Tailscale IPv4（tailscale ip -4）" >&2; exit 1 ;;
  esac
  NODE_TRANSPORT="tailscale"
  NODE_URL="http://$TAILSCALE_IP:18789"
  echo "Tailscale 节点地址: $NODE_URL"
elif [ "$LEGACY_HTTP" = "1" ]; then
  NODE_TRANSPORT="legacy-http"
fi

# 安装模式：桌面环境 → 用户级（免 sudo）；服务器/容器 → 系统级
HAS_DESKTOP=0
case "$OS" in
  Darwin) HAS_DESKTOP=1 ;;
  Linux)
    if [ -n "${DISPLAY:-}" ] || [ -n "${WAYLAND_DISPLAY:-}" ]; then HAS_DESKTOP=1; fi
    ;;
esac

SUDO=""
MODE="user"
echo "== 2/6 下载 agent =="
if [ "$os" = "darwin" ] || [ "$HAS_DESKTOP" = "1" ]; then
  # macOS 或 Linux 桌面：用户级安装，全程无需 sudo
  INSTALL_DIR="$HOME/.local/bin"; TOKEN_FILE="$HOME/.config/node-agent.token"
  mkdir -p "$INSTALL_DIR" "$HOME/.config"
else
  # Linux 服务器/容器：系统级安装（需要 sudo）
  MODE="system"
  INSTALL_DIR="/usr/local/bin"; TOKEN_FILE="/etc/node-agent.token"
  [ "$(id -u)" = "0" ] || SUDO="sudo"
  $SUDO mkdir -p "$INSTALL_DIR"
fi
compute_sha256() {
  local file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print tolower($1)}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print tolower($1)}'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 "$file" | awk '{print tolower($NF)}'
  else
    echo "❌ 未找到 sha256sum / shasum / openssl，无法校验二进制 SHA-256" >&2
    return 1
  fi
}

DL_TMP="$HOME/.node-agent-download"
rm -f "$DL_TMP"
onboarding_curl "$SCHEME://$SERVER/binary/node-agent-$os-$arch" -o "$DL_TMP" || { rm -f "$DL_TMP"; exit 1; }
ACTUAL_SHA256="$(compute_sha256 "$DL_TMP")" || { rm -f "$DL_TMP"; exit 1; }
if [ "$ACTUAL_SHA256" != "$EXPECTED_SHA256" ]; then
  echo "❌ 二进制 SHA-256 校验失败：期望 $EXPECTED_SHA256，实际 $ACTUAL_SHA256" >&2
  rm -f "$DL_TMP"
  exit 1
fi
$SUDO install -m 0755 "$DL_TMP" "$INSTALL_DIR/node-agent"
rm -f "$DL_TMP"
echo "已安装到 $INSTALL_DIR/node-agent"

echo "== 3/6 生成/复用 token =="
if [ -f "$TOKEN_FILE" ] && [ -s "$TOKEN_FILE" ] && [ "$FORCE" != "1" ]; then
  TOKEN="$(cat "$TOKEN_FILE")"
  echo "复用已有 token（如需轮换用 --force）"
else
  TOKEN="$(openssl rand -hex 24 2>/dev/null || od -An -N24 -tx1 /dev/urandom | tr -d ' \n')"
  echo -n "$TOKEN" | $SUDO tee "$TOKEN_FILE" > /dev/null
  $SUDO chmod 600 "$TOKEN_FILE"
fi
echo "token 位于 $TOKEN_FILE"

echo "== 4/6 安装服务 =="
if [ "$os" = "darwin" ]; then
  xml_escape() {
    printf '%s' "$1" | sed 's/&/\&amp;/g; s/</\&lt;/g; s/>/\&gt;/g'
  }
  PLIST="$HOME/Library/LaunchAgents/com.node-agent.plist"
  mkdir -p "$HOME/Library/LaunchAgents"
  if [ -d /usr/share/locale/C.UTF-8 ]; then
    PLIST_LOCALE_KEY="LANG"
    PLIST_LOCALE_VAL="C.UTF-8"
  else
    PLIST_LOCALE_KEY="LC_CTYPE"
    PLIST_LOCALE_VAL="UTF-8"
  fi
  PLIST_PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
  case "$HOME" in
    /*)
      case "$HOME" in
        *:*) ;;
        *) PLIST_PATH="$PLIST_PATH:$HOME/.local/bin" ;;
      esac
      ;;
  esac
  PLIST_BIN_XML="$(xml_escape "$INSTALL_DIR/node-agent")"
  PLIST_TOKEN_XML="$(xml_escape "$TOKEN_FILE")"
  PLIST_PATH_XML="$(xml_escape "$PLIST_PATH")"
  cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.node-agent</string>
  <key>ProgramArguments</key>
  <array>
    <string>$PLIST_BIN_XML</string>
    <string>--port</string><string>18789</string>
    <string>--host</string><string>0.0.0.0</string>
    <string>--token-file</string><string>$PLIST_TOKEN_XML</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>$PLIST_PATH_XML</string>
    <key>$PLIST_LOCALE_KEY</key><string>$PLIST_LOCALE_VAL</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
</dict>
</plist>
EOF
  launchctl unload "$PLIST" 2>/dev/null || true
  launchctl load "$PLIST"
  echo "已安装 LaunchAgent (com.node-agent)"
elif [ "$MODE" = "user" ]; then
  # Linux 桌面：systemd --user（无需 sudo；桌面场景已有登录会话）
  if command -v systemctl >/dev/null 2>&1; then
    mkdir -p "$HOME/.config/systemd/user"
    SERVICE_TMP="$(mktemp "${TMPDIR:-/tmp}/node-agent.service.XXXXXX")"
    cat > "$SERVICE_TMP" <<EOF
[Unit]
Description=node-agent for pi
After=network-online.target
Wants=network-online.target
[Service]
ExecStart=$INSTALL_DIR/node-agent --port 18789 --host 0.0.0.0 --token-file $TOKEN_FILE
Restart=on-failure
RestartSec=2
[Install]
WantedBy=default.target
EOF
    install -m 0644 "$SERVICE_TMP" "$HOME/.config/systemd/user/node-agent.service"
    rm -f "$SERVICE_TMP"
    systemctl --user daemon-reload
    systemctl --user enable node-agent
    # 显式 restart：enable 不重启已运行的服务（token 复用后不重启 = 401）
    systemctl --user restart node-agent
    echo "已安装 systemd 用户服务 (node-agent)"
  else
    echo "没有可用的 systemd 用户服务，拒绝退回无生命周期保证的 nohup。" >&2
    exit 1
  fi
elif command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
  SERVICE_TMP="$(mktemp "${TMPDIR:-/tmp}/node-agent.service.XXXXXX")"
  cat > "$SERVICE_TMP" <<EOF
[Unit]
Description=node-agent for pi
After=network-online.target
Wants=network-online.target
[Service]
ExecStart=$INSTALL_DIR/node-agent --port 18789 --host 0.0.0.0 --token-file $TOKEN_FILE
Restart=on-failure
RestartSec=2
[Install]
WantedBy=multi-user.target
EOF
  $SUDO install -m 0644 "$SERVICE_TMP" /etc/systemd/system/node-agent.service
  rm -f "$SERVICE_TMP"
  $SUDO systemctl daemon-reload
  $SUDO systemctl enable node-agent
  # 必须显式 restart：enable --now 对已在运行的服务不会重启，
  # 否则 agent 进程仍持有内存里的旧 token（token 复用后不重启 = 401）
  $SUDO systemctl restart node-agent
  echo "已安装 systemd 服务 (node-agent)"
else
  echo "没有可用的 systemd 服务，拒绝退回无生命周期保证的 nohup。" >&2
  exit 1
fi

if [ "$TAILSCALE" = "1" ]; then
  echo ""
  echo "⚠️ Tailscale 传输已启用，但安装脚本不会静默覆盖现有防火墙。请确认以下规则已生效："
  case "$OS" in
    Linux)
      echo "  UFW: sudo ufw allow in on tailscale0 to any port 18789 proto tcp"
      echo "       sudo ufw deny in to any port 18789 proto tcp（确认 tailscale0 allow 规则优先）"
      echo "  nft: sudo nft add rule inet filter input iifname tailscale0 tcp dport 18789 accept"
      echo "       sudo nft add rule inet filter input tcp dport 18789 drop"
      echo "  同时拒绝其他接口到 18789；具体默认策略请结合现有防火墙审查。"
      ;;
    Darwin)
      echo "  macOS pf 示例：pass in on utun* proto tcp from 100.64.0.0/10 to any port 18789"
      echo "  请将规则加入 /etc/pf.conf 后 reload，并确认普通 LAN 接口不放行 18789。"
      ;;
  esac
  echo "  未完成防火墙隔离前，不应将 0.0.0.0:18789 作为生产配置。"
fi

echo "== 5/6 注册到网关 =="
NAME="$(hostname | tr 'A-Z' 'a-z' | tr -cd 'a-z0-9-' | head -c 24)"
[ -n "$NAME" ] || NAME="node"
REGISTER_BODY="{\"invite\":\"$INVITE\",\"name\":\"$NAME\",\"token\":\"$TOKEN\""
if [ "$TAILSCALE" = "1" ]; then
  REGISTER_BODY="$REGISTER_BODY,\"transport\":\"$NODE_TRANSPORT\",\"url\":\"$NODE_URL\""
elif [ "$LEGACY_HTTP" = "1" ]; then
  REGISTER_BODY="$REGISTER_BODY,\"transport\":\"legacy-http\""
fi
REGISTER_BODY="$REGISTER_BODY}"
RESP="$(onboarding_curl -X POST "$SCHEME://$SERVER/register" -H 'content-type: application/json' \
  -d "$REGISTER_BODY" 2>/dev/null || echo '')"
echo "注册响应: ${RESP:-（无响应——无法连接网关 $SERVER）}"
case "$RESP" in
  *'"ok":true'*|*'"ok": true'*)
    echo "✅ 节点 $NAME 已接入！"
    case "$RESP" in
      *'"verified":false'*|*'"verified": false'*)
        echo "⚠️  网关暂无法用此 token 验证节点——若 node_status 报 401，请检查 $TOKEN_FILE 与网关注册是否一致（重跑本脚本会自动对齐）"
        ;;
    esac
    ;;
  *)
    echo "❌ 注册失败：邀请码无效、已撤销或安装入口已升级；也可能是网关地址 $SERVER 不可达"
    exit 1
    ;;
esac

echo "== 6/6 桌面环境检查 =="
HAS_DESKTOP=0
case "$(uname)" in
  Darwin) HAS_DESKTOP=1 ;; # macOS 一定有桌面
  Linux)
    if [ -n "${DISPLAY:-}" ] || [ -n "${WAYLAND_DISPLAY:-}" ]; then HAS_DESKTOP=1; fi
    ;;
esac
HAS_BROWSER=0
for b in xdg-open open google-chrome google-chrome-stable chromium chromium-browser firefox microsoft-edge; do
  if command -v "$b" >/dev/null 2>&1; then HAS_BROWSER=1; break; fi
done
if [ "$HAS_DESKTOP" = "1" ] && [ "$HAS_BROWSER" = "1" ]; then
  echo "检测到桌面环境，尝试打开欢迎页..."
  if onboarding_curl "$SCHEME://$SERVER/welcome" -o "$HOME/node-welcome.html" 2>/dev/null; then
    if command -v xdg-open >/dev/null 2>&1; then
      nohup xdg-open "$HOME/node-welcome.html" >/dev/null 2>&1 &
    else
      nohup open "$HOME/node-welcome.html" >/dev/null 2>&1 &
    fi
    echo "欢迎页已打开: $HOME/node-welcome.html"
  else
    echo "（欢迎页下载失败，跳过）"
  fi
else
  echo "（无桌面环境或浏览器，跳过欢迎页）"
fi
