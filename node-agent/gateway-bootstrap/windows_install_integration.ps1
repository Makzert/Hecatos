$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent $PSScriptRoot
$tempRoot = Join-Path ([IO.Path]::GetTempPath()) ("hecatos-win-onboard-" + [Guid]::NewGuid().ToString("N"))
$serverRoot = Join-Path $tempRoot "server"
$testUserProfile = Join-Path $tempRoot "home"
$appData = Join-Path $tempRoot "appdata"
$temp = Join-Path $tempRoot "temp"
$log = Join-Path $tempRoot "requests.jsonl"
$failFlag = Join-Path $tempRoot "fail-binary"
$ready = Join-Path $tempRoot "server.ready"
$installer = Join-Path $tempRoot "install.ps1"
$stdout = Join-Path $tempRoot "installer.stdout.log"
$stderr = Join-Path $tempRoot "installer.stderr.log"
$port = Get-Random -Minimum 19000 -Maximum 29000
$invite = "CLAM-CI1234"
$serverProcess = $null
$nodeProcesses = @()

function Assert-True($condition, $message) {
  if (-not $condition) { throw $message }
}

function Invoke-Installer {
  Remove-Item -LiteralPath $stdout, $stderr -Force -ErrorAction SilentlyContinue
  $process = Start-Process -FilePath powershell.exe -ArgumentList @(
    "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", $installer
  ) -PassThru -RedirectStandardOutput $stdout -RedirectStandardError $stderr
  # Start-Process -Wait also waits for descendants, including the installed
  # node-agent and welcome browser. Only the installer itself must exit here.
  if (-not $process.WaitForExit(120000)) {
    Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue
    $output = ((Get-Content -LiteralPath $stdout -Raw -ErrorAction SilentlyContinue) + (Get-Content -LiteralPath $stderr -Raw -ErrorAction SilentlyContinue))
    throw "installer did not exit within 120 seconds: $output"
  }
  [pscustomobject]@{
    ExitCode = $process.ExitCode
    Output = ((Get-Content -LiteralPath $stdout -Raw -ErrorAction SilentlyContinue) + (Get-Content -LiteralPath $stderr -Raw -ErrorAction SilentlyContinue))
  }
}

function Get-Records {
  if (-not (Test-Path -LiteralPath $log)) { return @() }
  return @(Get-Content -LiteralPath $log | Where-Object { $_ } | ForEach-Object { $_ | ConvertFrom-Json })
}

New-Item -ItemType Directory -Force -Path $serverRoot, $testUserProfile, $appData, $temp | Out-Null
Copy-Item -LiteralPath (Join-Path $repoRoot "node-agent-windows-amd64.exe") -Destination (Join-Path $serverRoot "node-agent-windows-amd64.exe")

$serverScript = Join-Path $PSScriptRoot "windows_install_test_server.ps1"
$serverProcess = Start-Process -FilePath powershell.exe -ArgumentList @(
  "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", $serverScript,
  "-Port", $port, "-Root", $serverRoot, "-Log", $log, "-FailFlag", $failFlag, "-Ready", $ready
) -PassThru -WindowStyle Hidden
try {
  for ($i = 0; $i -lt 100 -and -not (Test-Path -LiteralPath $ready); $i++) { Start-Sleep -Milliseconds 100 }
  Assert-True (Test-Path -LiteralPath $ready) "test HTTP server did not start"

  $winBin = Join-Path $serverRoot "node-agent-windows-amd64.exe"
  $winSha256 = (Get-FileHash -LiteralPath $winBin -Algorithm SHA256).Hash.ToLowerInvariant()
  $template = Get-Content -LiteralPath (Join-Path $repoRoot "install.ps1") -Raw
  $rendered = $template.Replace("{{SERVER}}", "127.0.0.1:$port").Replace("{{INVITE}}", $invite).Replace("{{SCHEME}}", "http").Replace("{{CERT_SHA256}}", "").Replace("{{TLS_PIN}}", "").Replace("{{SHA256_WINDOWS_AMD64}}", $winSha256).Replace("{{SHA256_WINDOWS_ARM64}}", "")
  # PowerShell 7's UTF8 output has no BOM. Windows PowerShell 5.1 needs
  # the BOM to parse the installer's non-ASCII text as UTF-8 rather than ANSI.
  [IO.File]::WriteAllText($installer, $rendered, [Text.UTF8Encoding]::new($true))
  New-Item -ItemType File -Path $failFlag | Out-Null

  $oldUserProfile = $env:USERPROFILE
  $oldAppData = $env:APPDATA
  $oldTemp = $env:TEMP
  $env:USERPROFILE = $testUserProfile
  $env:APPDATA = $appData
  $env:TEMP = $temp
  try {
    Write-Host "Checking bounded download retries during service failure..."
    $first = Invoke-Installer
    Assert-True ($first.ExitCode -ne 0) "installer unexpectedly succeeded while binary download failed"
    $firstBinaryRequests = @(Get-Records | Where-Object { $_.Path -like "/binary/*" }).Count
    Assert-True ($firstBinaryRequests -eq 3) "expected three PowerShell download attempts, got $firstBinaryRequests; installer output: $($first.Output)"

    Remove-Item -LiteralPath $failFlag -Force
    Write-Host "Checking successful installation after service recovery..."
    $second = Invoke-Installer
    Assert-True ($second.ExitCode -eq 0) "installer failed after service recovery: $($second.Output)"
  } finally {
    $env:USERPROFILE = $oldUserProfile
    $env:APPDATA = $oldAppData
    $env:TEMP = $oldTemp
  }

  Assert-True (Test-Path (Join-Path $testUserProfile ".local\bin\node-agent.exe")) "node-agent.exe was not installed"
  Assert-True (Test-Path (Join-Path $testUserProfile ".config\node-agent.token")) "node-agent token was not created"

  $records = Get-Records
  foreach ($record in $records) {
    Assert-True ($record.Invite -eq $invite) "request $($record.Path) did not carry X-Onboard-Invite"
  }
  $registration = $records | Where-Object { $_.Path -eq "/register" } | Select-Object -Last 1
  Assert-True $registration "registration request was not observed"
  $registrationBody = $registration.Body | ConvertFrom-Json
  Assert-True ($registrationBody.invite -eq $invite) "registration body invite mismatch"
  Write-Host "Windows onboarding integration passed: Header/body invite, retry, rerun, install and registration verified."
} finally {
  if ($serverProcess -and -not $serverProcess.HasExited) { Stop-Process -Id $serverProcess.Id -Force -ErrorAction SilentlyContinue }
  Get-Process -Name node-agent -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
  & schtasks.exe /Delete /TN node-agent /F 2>$null | Out-Null
  & schtasks.exe /Delete /TN node-agent-watchdog /F 2>$null | Out-Null
  Remove-Item -LiteralPath $tempRoot -Recurse -Force -ErrorAction SilentlyContinue
}
