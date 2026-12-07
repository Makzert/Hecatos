#!/usr/bin/env bash
# install-bootstrap.sh — build + install gateway-bootstrap as a launchd daemon (always-on).
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# 注意：不要直接用通用环境变量 PORT（易与其他服务冲突），用独立的 BOOTSTRAP_PORT
PORT="${BOOTSTRAP_PORT:-8888}"
NODES_FILE="${NODES_FILE:-$HOME/.pi/agent/nodes.json}"
# 可选欢迎页 HTML 路径（留空则不启用 --welcome-file）；重装守护进程不会丢这个参数
WELCOME_FILE="${WELCOME_FILE:-}"
BIN="$HOME/.local/bin/gateway-bootstrap"
PLIST="$HOME/Library/LaunchAgents/com.pi.gateway-bootstrap.plist"

echo "== 1/3 构建 =="
(cd "$DIR/gateway-bootstrap" && go build -trimpath -ldflags "-s -w" -o "$BIN" .)
chmod +x "$BIN"
echo "已安装到 $BIN"

echo "== 2/3 写入 LaunchAgent =="
mkdir -p "$HOME/Library/LaunchAgents"
cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.pi.gateway-bootstrap</string>
  <key>ProgramArguments</key>
  <array>
    <string>$BIN</string>
    <string>--port</string><string>${PORT}</string>
    <string>--agent-dir</string><string>$DIR</string>
    <string>--nodes-file</string><string>$NODES_FILE</string>${WELCOME_FILE:+
    <string>--welcome-file</string><string>${WELCOME_FILE}</string>}
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>/tmp/gateway-bootstrap.log</string>
  <key>StandardErrorPath</key><string>/tmp/gateway-bootstrap.err.log</string>
</dict>
</plist>
EOF
echo "plist: $PLIST"

echo "== 3/3 加载守护进程 =="
launchctl unload "$PLIST" 2>/dev/null || true
launchctl load "$PLIST"
sleep 1
if curl -fsS -k --max-time 3 "https://127.0.0.1:${PORT}/health"; then
  echo
elif curl -fsS --max-time 3 "http://127.0.0.1:${PORT}/health"; then
  echo
  echo "ℹ️  gateway-bootstrap 当前运行在明文 HTTP 模式（--allow-insecure-http）"
else
  echo "❌ gateway-bootstrap 健康检查失败（端口 ${PORT}），请检查 /tmp/gateway-bootstrap.err.log" >&2
  exit 1
fi
echo "✅ gateway-bootstrap 常驻服务已启动（端口 ${PORT}）"
echo "  停止: launchctl unload $PLIST"
