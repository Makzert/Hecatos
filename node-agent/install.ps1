# install.ps1 — Windows C-end onboarding for pi node-agent
# 用法（在目标 Windows 机器上，普通用户即可，无需管理员；使用 /onboard invite 生成的固定指纹命令）:
#   或者在显式 --allow-insecure-http 模式下运行已渲染脚本。

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"   # iwr 大文件提速
if ($PSVersionTable.PSVersion.Major -le 5 -and $env:SystemRoot) {
  $winPsMod = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\Modules"
  if (($env:PSModulePath -split ';') -notcontains $winPsMod) {
    $env:PSModulePath = "$winPsMod;$env:PSModulePath"
  }
}
$SERVER = "{{SERVER}}"
$INVITE = "{{INVITE}}"
$SCHEME = "{{SCHEME}}".ToLowerInvariant()
$CERT_SHA256 = "{{CERT_SHA256}}".ToLowerInvariant()
$SHA256_WINDOWS_AMD64 = "{{SHA256_WINDOWS_AMD64}}".ToLowerInvariant()
$SHA256_WINDOWS_ARM64 = "{{SHA256_WINDOWS_ARM64}}".ToLowerInvariant()
$PORT = 18789
$FORCE = $args -contains "--force" -or $env:FORCE -eq "1"
$cliInvite = $args | Where-Object { $_ -like "--invite=*" } | Select-Object -First 1
if ($cliInvite) { $INVITE = $cliInvite.Substring(9) }
$TAILSCALE = $args -contains "--tailscale"
$LEGACY_HTTP = $args -contains "--legacy-http"
if ($TAILSCALE -and $LEGACY_HTTP) { Write-Host "--tailscale 与 --legacy-http 不能同时使用" -ForegroundColor Red; exit 1 }
$NODE_TRANSPORT = $null
$NODE_URL = $null

if ($SCHEME -ne "https" -and $SCHEME -ne "http") {
  Write-Host "❌ 无效的引导协议 SCHEME: $SCHEME（仅支持 https 或 http）" -ForegroundColor Red
  exit 1
}
if ($SCHEME -eq "https" -and $CERT_SHA256 -notmatch '\A[0-9a-f]{64}\z') {
  Write-Host "❌ HTTPS 模式缺少有效的证书 SHA-256 指纹 (CERT_SHA256)，拒绝连接" -ForegroundColor Red
  exit 1
}

if ([string]::IsNullOrWhiteSpace($INVITE) -or $INVITE -notmatch '^[A-Za-z0-9._~\-]+$') {
  Write-Host "邀请码无效或安装入口已升级，请重新获取 /i/<邀请码> 安装命令" -ForegroundColor Red
  exit 1
}
$headers = @{ "X-Onboard-Invite" = $INVITE }

$pinCallback = $null
$pinHttpClientFactory = $null
if ($SCHEME -eq "https") {
  if ($PSVersionTable.PSVersion.Major -ge 6) {
    if (-not ('HecatosTlsPinHttpClient' -as [type])) {
      Add-Type -TypeDefinition @'
using System;
using System.Net.Http;
using System.Net.Security;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;

public sealed class HecatosTlsPinHttpClient {
  private readonly string _expected;
  public HecatosTlsPinHttpClient(string expectedSha256) {
    _expected = (expectedSha256 ?? string.Empty).ToLowerInvariant();
  }
  private static bool MatchesSha256(X509Certificate cert, string expected) {
    if (cert == null || string.IsNullOrEmpty(expected) || expected.Length != 64) {
      return false;
    }
    byte[] raw = cert.GetRawCertData();
    if (raw == null || raw.Length == 0) {
      return false;
    }
    byte[] hash;
    using (SHA256 sha = SHA256.Create()) {
      hash = sha.ComputeHash(raw);
    }
    char[] hex = new char[64];
    const string digits = "0123456789abcdef";
    for (int i = 0; i < 32; i++) {
      byte b = hash[i];
      hex[i * 2] = digits[b >> 4];
      hex[i * 2 + 1] = digits[b & 0x0F];
    }
    int diff = 0;
    for (int i = 0; i < 64; i++) {
      diff |= hex[i] ^ expected[i];
    }
    return diff == 0;
  }
  private bool Validate(HttpRequestMessage req, X509Certificate2 cert, X509Chain chain, SslPolicyErrors errors) {
    return MatchesSha256(cert, _expected);
  }
  public HttpClientHandler CreateHandler() {
    var handler = new HttpClientHandler();
    handler.AllowAutoRedirect = false;
    handler.ServerCertificateCustomValidationCallback = new Func<HttpRequestMessage, X509Certificate2, X509Chain, SslPolicyErrors, bool>(this.Validate);
    return handler;
  }
}
'@
    }
    $pinHttpClientFactory = New-Object HecatosTlsPinHttpClient $CERT_SHA256
  } else {
    if (-not ('HecatosTlsPin' -as [type])) {
      Add-Type -TypeDefinition @'
using System;
using System.Net;
using System.Net.Security;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;

public sealed class HecatosTlsPin {
  private readonly string _expected;
  public HecatosTlsPin(string expectedSha256) {
    _expected = (expectedSha256 ?? string.Empty).ToLowerInvariant();
  }
  public static bool MatchesSha256(X509Certificate cert, string expected) {
    if (cert == null || string.IsNullOrEmpty(expected) || expected.Length != 64) {
      return false;
    }
    byte[] raw = cert.GetRawCertData();
    if (raw == null || raw.Length == 0) {
      return false;
    }
    byte[] hash;
    using (SHA256 sha = SHA256.Create()) {
      hash = sha.ComputeHash(raw);
    }
    char[] hex = new char[64];
    const string digits = "0123456789abcdef";
    for (int i = 0; i < 32; i++) {
      byte b = hash[i];
      hex[i * 2] = digits[b >> 4];
      hex[i * 2 + 1] = digits[b & 0x0F];
    }
    int diff = 0;
    for (int i = 0; i < 64; i++) {
      diff |= hex[i] ^ expected[i];
    }
    return diff == 0;
  }
  public bool ValidateCallback(object sender, X509Certificate cert, X509Chain chain, SslPolicyErrors errors) {
    return MatchesSha256(cert, _expected);
  }
  public RemoteCertificateValidationCallback AsCallback() {
    return new RemoteCertificateValidationCallback(this.ValidateCallback);
  }
}
'@
    }
    $pinValidator = New-Object HecatosTlsPin $CERT_SHA256
    $pinCallback = $pinValidator.AsCallback()
  }
}

function Invoke-OnboardingGetFileOnce($uri, $outFile) {
  if ($SCHEME -eq "https") {
    if ($PSVersionTable.PSVersion.Major -ge 6) {
      $handler = $pinHttpClientFactory.CreateHandler()
      $client = New-Object System.Net.Http.HttpClient($handler)
      $client.Timeout = [TimeSpan]::FromSeconds(60)
      $req = $null
      $resp = $null
      $inStream = $null
      $outStream = $null
      try {
        $req = New-Object System.Net.Http.HttpRequestMessage([System.Net.Http.HttpMethod]::Get, $uri)
        $req.Headers.Add("X-Onboard-Invite", $INVITE)
        $resp = $client.SendAsync($req, [System.Net.Http.HttpCompletionOption]::ResponseHeadersRead).GetAwaiter().GetResult()
        $null = $resp.EnsureSuccessStatusCode()
        $inStream = $resp.Content.ReadAsStreamAsync().GetAwaiter().GetResult()
        $outStream = [IO.File]::Create($outFile)
        $inStream.CopyTo($outStream)
      } finally {
        if ($outStream) { $outStream.Dispose() }
        if ($inStream) { $inStream.Dispose() }
        if ($resp) { $resp.Dispose() }
        if ($req) { $req.Dispose() }
        $client.Dispose()
      }
      return
    }
    $prevProto = [Net.ServicePointManager]::SecurityProtocol
    $prevCb = [Net.ServicePointManager]::ServerCertificateValidationCallback
    try {
      [Net.ServicePointManager]::SecurityProtocol = 'Tls12'
      [Net.ServicePointManager]::ServerCertificateValidationCallback = $pinCallback
      Invoke-WebRequest -UseBasicParsing -MaximumRedirection 0 -Headers $headers -Uri $uri -OutFile $outFile
    } finally {
      [Net.ServicePointManager]::ServerCertificateValidationCallback = $prevCb
      [Net.ServicePointManager]::SecurityProtocol = $prevProto
    }
    return
  }
  Invoke-WebRequest -UseBasicParsing -Headers $headers -Uri $uri -OutFile $outFile
}

function Invoke-OnboardingDownload($uri, $outFile) {
  for ($attempt = 1; $attempt -le 3; $attempt++) {
    try {
      Invoke-OnboardingGetFileOnce $uri $outFile
      return
    } catch {
      Remove-Item -LiteralPath $outFile -Force -ErrorAction SilentlyContinue
      if ($attempt -eq 3) {
        Write-Host "下载失败：邀请码无效、证书指纹不匹配或 onboarding 服务拒绝了请求" -ForegroundColor Red
        exit 1
      }
      Start-Sleep -Seconds 1
    }
  }
}

function Invoke-OnboardingPostJson($uri, $jsonBody) {
  if ($SCHEME -eq "https") {
    if ($PSVersionTable.PSVersion.Major -ge 6) {
      $handler = $pinHttpClientFactory.CreateHandler()
      $client = New-Object System.Net.Http.HttpClient($handler)
      $client.Timeout = [TimeSpan]::FromSeconds(15)
      $req = $null
      $resp = $null
      try {
        $req = New-Object System.Net.Http.HttpRequestMessage([System.Net.Http.HttpMethod]::Post, $uri)
        $req.Headers.Add("X-Onboard-Invite", $INVITE)
        $req.Content = New-Object System.Net.Http.StringContent($jsonBody, [Text.Encoding]::UTF8, "application/json")
        $resp = $client.SendAsync($req).GetAwaiter().GetResult()
        $null = $resp.EnsureSuccessStatusCode()
        $raw = $resp.Content.ReadAsStringAsync().GetAwaiter().GetResult()
        return ($raw | ConvertFrom-Json)
      } finally {
        if ($resp) { $resp.Dispose() }
        if ($req) { $req.Dispose() }
        $client.Dispose()
      }
    }
    $prevProto = [Net.ServicePointManager]::SecurityProtocol
    $prevCb = [Net.ServicePointManager]::ServerCertificateValidationCallback
    try {
      [Net.ServicePointManager]::SecurityProtocol = 'Tls12'
      [Net.ServicePointManager]::ServerCertificateValidationCallback = $pinCallback
      return (Invoke-RestMethod -Uri $uri -Method Post -Headers $headers -ContentType "application/json" -MaximumRedirection 0 -Body $jsonBody -TimeoutSec 15)
    } finally {
      [Net.ServicePointManager]::ServerCertificateValidationCallback = $prevCb
      [Net.ServicePointManager]::SecurityProtocol = $prevProto
    }
  }
  return (Invoke-RestMethod -Uri $uri -Method Post -Headers $headers -ContentType "application/json" -Body $jsonBody -TimeoutSec 15)
}

function Write-Step($msg) { Write-Host "== $msg ==" -ForegroundColor Cyan }

# 静默执行原生命令：PS 5.1 下 EAP=Stop + 2>$null 仍会把 stderr 变成终止错误
# （如 taskkill 报“没有找到进程”、schtasks 删除不存在的任务），需要临时降级 EAP
function Invoke-Native($scriptBlock) {
  $old = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  & $scriptBlock 2>$null | Out-Null
  $code = $LASTEXITCODE
  $ErrorActionPreference = $old
  return $code
}

Write-Step "1/7 检测平台"
switch ($env:PROCESSOR_ARCHITECTURE) {
  "AMD64" { $arch = "amd64" }
  "ARM64" { $arch = "arm64" }
  default { Write-Host "不支持架构: $env:PROCESSOR_ARCHITECTURE" -ForegroundColor Red; exit 1 }
}
Write-Host "平台: windows/$arch"
$expectedSha256 = switch ($arch) {
  "amd64" { $SHA256_WINDOWS_AMD64 }
  "arm64" { $SHA256_WINDOWS_ARM64 }
  default { "" }
}
if ($expectedSha256 -notmatch '\A[0-9a-f]{64}\z') {
  Write-Host "❌ 引导脚本中缺少有效的 windows/$arch 二进制 SHA-256（拒绝未校验安装）" -ForegroundColor Red
  exit 1
}

if (Test-Path (Join-Path $env:APPDATA "node-agent\agent.json")) { throw "检测到旧版 Supervised Runtime v2 配置（agent.json）；请先停用并清理旧 v2 服务与 agent.json 后，再重新运行本脚本安装单进程 node-agent。" }

if ($TAILSCALE) {
  Write-Step "Tailscale 模式检查"
  $ts = Get-Command tailscale -ErrorAction SilentlyContinue
  if (-not $ts) { Write-Host "❌ 未找到 tailscale 客户端，请先安装并登录后重试" -ForegroundColor Red; exit 1 }
  & $ts.Source status *> $null
  if ($LASTEXITCODE -ne 0) { Write-Host "❌ Tailscale 未登录或状态不可用，请先执行 tailscale up" -ForegroundColor Red; exit 1 }
  $tailIp = (& $ts.Source ip -4 2>$null | Select-Object -First 1).Trim()
  if ($tailIp -notmatch '^100\.(6[4-9]|[789][0-9]|1[01][0-9]|12[0-7])\.') {
    Write-Host "❌ 无法获取有效的 Tailscale IPv4（tailscale ip -4）" -ForegroundColor Red; exit 1
  }
  $NODE_TRANSPORT = "tailscale"
  $NODE_URL = "http://$tailIp`:$PORT"
  Write-Host "Tailscale 节点地址: $NODE_URL"
} elseif ($LEGACY_HTTP) {
  $NODE_TRANSPORT = "legacy-http"
}

Write-Step "2/7 下载 agent"
$binDir  = Join-Path $env:USERPROFILE ".local\bin"
$cfgDir  = Join-Path $env:USERPROFILE ".config"
New-Item -ItemType Directory -Force -Path $binDir, $cfgDir | Out-Null
$binPath = Join-Path $binDir "node-agent.exe"
$tmpBin  = Join-Path $env:TEMP "node-agent-download.exe"
Invoke-OnboardingDownload "${SCHEME}://$SERVER/binary/node-agent-windows-$arch.exe" $tmpBin
$actualSha256 = if (Get-Command Get-FileHash -ErrorAction SilentlyContinue) {
  (Get-FileHash -LiteralPath $tmpBin -Algorithm SHA256).Hash.ToLowerInvariant()
} else {
  $sha = [System.Security.Cryptography.SHA256]::Create()
  $fs = [System.IO.File]::OpenRead($tmpBin)
  try { [System.BitConverter]::ToString($sha.ComputeHash($fs)).Replace("-", "").ToLowerInvariant() } finally { $fs.Dispose(); $sha.Dispose() }
}
if ($actualSha256 -ne $expectedSha256) {
  Remove-Item -LiteralPath $tmpBin -Force -ErrorAction SilentlyContinue
  Write-Host "❌ 二进制 SHA-256 校验失败：期望 $expectedSha256，实际 $actualSha256" -ForegroundColor Red
  exit 1
}
# Stop only this installation's exact image through a retained process handle.
# An unrelated node-agent.exe must not be killed by an image-name wildcard.
foreach ($candidate in [Diagnostics.Process]::GetProcessesByName("node-agent")) {
  try {
    $null = $candidate.Handle
    if ([IO.Path]::GetFullPath($candidate.MainModule.FileName) -ieq [IO.Path]::GetFullPath($binPath)) {
      $candidate.Kill()
      if (-not $candidate.WaitForExit(5000)) { throw "旧安装进程未退出，拒绝覆盖 exe" }
    }
  } finally { $candidate.Dispose() }
}
Move-Item -Force $tmpBin $binPath
Write-Host "已安装到 $binPath"

Write-Step "3/7 生成/复用 token"
$tokenFile = Join-Path $cfgDir "node-agent.token"
if ((Test-Path $tokenFile) -and ((Get-Item $tokenFile).Length -gt 0) -and (-not $FORCE)) {
  $TOKEN = (Get-Content $tokenFile -Raw).Trim()
  Write-Host "复用已有 token（如需轮换设置环境变量 FORCE=1）"
} else {
  $TOKEN = [System.Guid]::NewGuid().ToString("N") + [System.Guid]::NewGuid().ToString("N").Substring(0, 16)
  Set-Content -Path $tokenFile -Value $TOKEN -NoNewline
}
Write-Host "token 位于 $tokenFile"

Write-Step "4/7 安装自启动（登录时运行 + watchdog 自愈）"
$cmdLine = "`"$binPath`" --port $PORT --host 0.0.0.0 --token-file `"$tokenFile`""
Invoke-Native { schtasks /Delete /TN node-agent /F } | Out-Null
$taskOk = (Invoke-Native { schtasks /Create /TN node-agent /TR $cmdLine /SC ONLOGON /F }) -eq 0
if ($taskOk) {
  Write-Host "已创建计划任务 node-agent (登录时启动)"
} else {
  # 备选：启动文件夹（零依赖，cmd 启动器）
  $startup = Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs\Startup"
  New-Item -ItemType Directory -Force -Path $startup | Out-Null
  Set-Content -Path (Join-Path $startup "node-agent.cmd") -Value "@echo off`r`nstart `"`" /b $cmdLine"
  Write-Host "计划任务失败，改用启动文件夹: $startup"
}

# watchdog：每 3 分钟检查 agent 进程，挂了自动拉起（schtasks ONLOGON 无 keep-alive）
# 用 wscript + VBS 隐藏窗口执行，避免每 3 分钟闪控制台窗口（-WindowStyle Hidden 对交互任务无效）
Invoke-Native { schtasks /Delete /TN node-agent-watchdog /F } | Out-Null
$vbsPath = Join-Path $binDir "node-agent-watchdog.vbs"
$vbsContent = @"
' node-agent watchdog: restart agent if it died (wscript => no console window)
Set ws = CreateObject("WScript.Shell")
ws.Run "powershell -NoProfile -WindowStyle Hidden -Command ""if(-not(Get-Process node-agent -ErrorAction SilentlyContinue)){Start-ScheduledTask -TaskName 'node-agent' -ErrorAction SilentlyContinue | Out-Null;if(-not(Get-Process node-agent -ErrorAction SilentlyContinue)){Start-Process -FilePath '$binPath' -ArgumentList '--port','$PORT','--host','0.0.0.0','--token-file','$tokenFile' -WindowStyle Hidden}}""", 0, False
"@
Set-Content -Path $vbsPath -Value $vbsContent -Encoding ASCII
$watchCmd = "wscript.exe $vbsPath"
$wdOk = (Invoke-Native { schtasks /Create /TN node-agent-watchdog /SC MINUTE /MO 3 /TR $watchCmd /F }) -eq 0
if ($wdOk) {
  Write-Host "已创建 watchdog 任务 node-agent-watchdog (每 3 分钟自愈, 无窗口)"
} else {
  Write-Host "⚠️ watchdog 任务创建失败（agent 挂后不会自动重启）" -ForegroundColor Yellow
}

Write-Step "5/7 启动 agent"
Start-Process -FilePath $binPath -ArgumentList "--port $PORT --host 0.0.0.0 --token-file `"$tokenFile`"" -WindowStyle Hidden
Start-Sleep -Seconds 1

Write-Step "6/7 注册到网关"
$name = $env:COMPUTERNAME.ToLower() -replace '[^a-z0-9-]', ''
if (-not $name) { $name = "win-node" }
# 不主动上报 url：网卡探测会命中虚拟网卡(VMware/Hyper-V)导致不可达。
# 网关直接用对端 IP（= 本机连网关的 LAN/tailnet 地址，必然可达）
$body = @{ invite = $INVITE; name = $name; token = $TOKEN }
if ($TAILSCALE) { $body.transport = $NODE_TRANSPORT; $body.url = $NODE_URL }
elseif ($LEGACY_HTTP) { $body.transport = $NODE_TRANSPORT }
$body = $body | ConvertTo-Json
$resp = $null
try { $resp = Invoke-OnboardingPostJson "${SCHEME}://$SERVER/register" $body } catch { $resp = $null }
if ($resp -and $resp.ok) {
  Write-Host "✅ 节点 $name 已接入！" -ForegroundColor Green
  if ($resp.verified -eq $false) { Write-Host "⚠️  网关暂无法验证 token（重跑本脚本会自动对齐）" -ForegroundColor Yellow }
} else {
  Write-Host "❌ 注册失败：邀请码无效、已撤销或安装入口已升级；也可能是网关地址不可达" -ForegroundColor Red
  exit 1
}

if ($TAILSCALE) {
  Write-Host "⚠️ Tailscale 传输已启用，但安装脚本不会静默覆盖现有防火墙。请以管理员身份确认：" -ForegroundColor Yellow
  Write-Host "  New-NetFirewallRule -DisplayName 'node-agent Tailscale' -Direction Inbound -Protocol TCP -LocalPort 18789 -RemoteAddress 100.64.0.0/10 -Action Allow"
  Write-Host "  Get-NetAdapter | Format-Table Name,InterfaceAlias,Status"
  Write-Host "  对每个非 Tailscale 接口执行：New-NetFirewallRule -DisplayName 'node-agent LAN block' -Direction Inbound -InterfaceAlias '<LAN接口>' -Protocol TCP -LocalPort 18789 -Action Block"
  Write-Host "  未完成隔离前不应将 0.0.0.0:18789 作为生产配置。"
}

Write-Step "7/7 打开欢迎页"
try {
  $welcome = Join-Path $env:USERPROFILE "node-welcome.html"
  Invoke-OnboardingGetFileOnce "${SCHEME}://$SERVER/welcome" $welcome
  Start-Process $welcome
  Write-Host "欢迎页已打开"
} catch {
  Write-Host "（欢迎页下载失败：邀请码无效、服务拒绝或资源不可用，已跳过）"
}
Write-Host "完成！网关面板 /nodes 可见 $name" -ForegroundColor Green
