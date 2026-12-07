param(
  [Parameter(Mandatory = $true)][int]$Port,
  [Parameter(Mandatory = $true)][string]$Root,
  [Parameter(Mandatory = $true)][string]$Log,
  [Parameter(Mandatory = $true)][string]$FailFlag,
  [Parameter(Mandatory = $true)][string]$Ready
)

$ErrorActionPreference = "Stop"
$listener = [System.Net.HttpListener]::new()
$listener.Prefixes.Add("http://127.0.0.1:$Port/")
$listener.Start()
Set-Content -LiteralPath $Ready -Value "ready" -NoNewline

function Write-Log($context, $body) {
  $record = [ordered]@{
    Path = $context.Request.Url.AbsolutePath
    Invite = $context.Request.Headers["X-Onboard-Invite"]
    Body = $body
  }
  Add-Content -LiteralPath $Log -Value ($record | ConvertTo-Json -Compress)
}

function Write-Bytes($context, [byte[]]$bytes, [int]$status = 200, [string]$contentType = "application/octet-stream") {
  $context.Response.StatusCode = $status
  $context.Response.ContentType = $contentType
  $context.Response.ContentLength64 = $bytes.Length
  $context.Response.OutputStream.Write($bytes, 0, $bytes.Length)
}

try {
  while ($listener.IsListening) {
    $context = $listener.GetContext()
    try {
      $reader = [System.IO.StreamReader]::new($context.Request.InputStream)
      $body = $reader.ReadToEnd()
      $reader.Dispose()
      Write-Log $context $body

      $path = $context.Request.Url.AbsolutePath
      if ($path.StartsWith("/binary/")) {
        if (Test-Path -LiteralPath $FailFlag) {
          Write-Bytes $context ([Text.Encoding]::UTF8.GetBytes("temporary failure")) 503 "text/plain"
        } else {
          Write-Bytes $context ([IO.File]::ReadAllBytes((Join-Path $Root "node-agent-windows-amd64.exe")))
        }
      } elseif ($path -eq "/register") {
        Write-Bytes $context ([Text.Encoding]::UTF8.GetBytes('{"ok":true,"verified":true}')) 200 "application/json"
      } elseif ($path -eq "/welcome") {
        Write-Bytes $context ([Text.Encoding]::UTF8.GetBytes("<h1>welcome</h1>")) 200 "text/html"
      } else {
        Write-Bytes $context ([Text.Encoding]::UTF8.GetBytes("not found")) 404 "text/plain"
      }
    } catch {
      try {
        Write-Bytes $context ([Text.Encoding]::UTF8.GetBytes($_.Exception.Message)) 500 "text/plain"
      } catch { }
    } finally {
      $context.Response.Close()
    }
  }
} finally {
  $listener.Stop()
  $listener.Close()
}
