#requires -Version 7.0
<#
Refresh the Doubao desktop session cookie used by the Doubao ACP quota card.

Run this in an elevated PowerShell window (VSS + DPAPI need it). It creates a
temporary volume shadow copy of the drive that holds the Doubao profile, reads
the Chromium cookie database from the snapshot, decrypts the v10 cookies, and
writes one Cookie header line to:
  %LOCALAPPDATA%\doubao-acp\doubao-cookie.txt

The cookie is a bearer credential. Keep the file private; do not commit it.
#>
[CmdletBinding()]
param(
  [string]$Output = "$env:LOCALAPPDATA\doubao-acp\doubao-cookie.txt"
)

$ErrorActionPreference = 'Stop'
$principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw 'Run this script from an elevated PowerShell window (Run as Administrator).'
}

$userData = Join-Path $env:LOCALAPPDATA 'Doubao\User Data'
if (-not (Test-Path -LiteralPath $userData)) {
  throw "Doubao profile not found: $userData"
}
$target = (Get-Item -LiteralPath $userData).Target
if ($target) {
  $targetPath = @($target)[0]
} else {
  $targetPath = $userData
}
if (-not (Test-Path -LiteralPath $targetPath)) {
  throw "Doubao profile target not found: $targetPath"
}

$drive = [IO.Path]::GetPathRoot($targetPath).TrimEnd('\')
$relative = $targetPath.Substring($drive.Length).TrimStart('\')
$dump = Join-Path $PSScriptRoot 'dump-cookies.py'
if (-not (Test-Path -LiteralPath $dump)) {
  throw "Missing helper: $dump"
}

$temp = Join-Path $env:TEMP ("doubao-cookie-" + [guid]::NewGuid().ToString('N'))
$shadowId = $null
try {
  New-Item -ItemType Directory -Force -Path $temp | Out-Null

  $create = Invoke-CimMethod -ClassName Win32_ShadowCopy -MethodName Create -Arguments @{
    Volume = "$drive\"
    Context = 'ClientAccessible'
  }
  if ($create.ReturnValue -ne 0) {
    throw "Win32_ShadowCopy.Create failed with $($create.ReturnValue)"
  }
  $shadowId = $create.ShadowID
  $shadow = Get-CimInstance Win32_ShadowCopy | Where-Object { $_.ID -eq $shadowId } | Select-Object -First 1
  if (-not $shadow) { throw "Shadow copy $shadowId not found" }

  $snapshot = "$($shadow.DeviceObject)\$relative"
  $cookieDb = Join-Path $snapshot 'Default\Network\Cookies'
  $localState = Join-Path $snapshot 'Local State'
  if (-not (Test-Path -LiteralPath $cookieDb)) { throw "Cookie DB not found in snapshot: $cookieDb" }
  if (-not (Test-Path -LiteralPath $localState)) { throw "Local State not found in snapshot: $localState" }

  Copy-Item -LiteralPath $cookieDb -Destination (Join-Path $temp 'Cookies') -Force
  foreach ($suffix in @('-wal', '-shm')) {
    $side = "$cookieDb$suffix"
    if (Test-Path -LiteralPath $side) {
      Copy-Item -LiteralPath $side -Destination (Join-Path $temp "Cookies$suffix") -Force
    }
  }
  Copy-Item -LiteralPath $localState -Destination (Join-Path $temp 'Local State') -Force

  $py = Get-Command py -ErrorAction SilentlyContinue
  if ($py) {
    $json = (& py -3 $dump (Join-Path $temp 'Cookies')) | Out-String
  } else {
    $json = (& python $dump (Join-Path $temp 'Cookies')) | Out-String
  }
  $cookies = $json | ConvertFrom-Json
  if (-not $cookies -or $cookies.Count -eq 0) { throw 'No Doubao cookies found in the snapshot.' }

  $ls = Get-Content -LiteralPath (Join-Path $temp 'Local State') -Raw | ConvertFrom-Json
  $rawKey = [Convert]::FromBase64String($ls.os_crypt.encrypted_key)
  $encKey = [byte[]]$rawKey[5..($rawKey.Length - 1)]
  $key = [System.Security.Cryptography.ProtectedData]::Unprotect(
    $encKey,
    $null,
    [System.Security.Cryptography.DataProtectionScope]::CurrentUser
  )
  if ($key.Length -ne 32) { throw "Unexpected AES key length: $($key.Length)" }

  function Decrypt-Cookie([string]$b64) {
    $b = [Convert]::FromBase64String($b64)
    if ($b.Length -lt 20) { return '' }
    $prefix = [Text.Encoding]::ASCII.GetString($b, 0, 3)
    if ($prefix -ne 'v10' -and $prefix -ne 'v20') { return '' }
    $nonce = [byte[]]$b[3..14]
    $tag = [byte[]]$b[($b.Length - 16)..($b.Length - 1)]
    $cipher = [byte[]]$b[15..($b.Length - 17)]
    if ($cipher.Length -eq 0) { return '' }
    $plain = New-Object byte[] $cipher.Length
    $aes = [System.Security.Cryptography.AesGcm]::new([byte[]]$key)
    try {
      $aes.Decrypt($nonce, $cipher, $tag, $plain)
    } finally {
      $aes.Dispose()
    }
    if ($plain.Length -eq 32) { return '' }
    if ($plain.Length -gt 32) { $plain = [byte[]]$plain[32..($plain.Length - 1)] }
    return [Text.Encoding]::UTF8.GetString($plain)
  }

  $pairs = @()
  foreach ($c in $cookies) {
    if (-not $c.name) { continue }
    $value = Decrypt-Cookie $c.enc
    if ($value) { $pairs += "$($c.name)=$value" }
  }
  if ($pairs.Count -eq 0) { throw 'Cookie decryption produced no values.' }

  $header = $pairs -join '; '
  $parent = Split-Path -Parent $Output
  if ($parent) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }
  [IO.File]::WriteAllText($Output, $header, [Text.UTF8Encoding]::new($false))
  Write-Output "Wrote $Output ($($pairs.Count) cookies, $($header.Length) chars)."
} finally {
  if ($shadowId) {
    Get-CimInstance Win32_ShadowCopy |
      Where-Object { $_.ID -eq $shadowId } |
      Remove-CimInstance -ErrorAction SilentlyContinue
  }
  if (Test-Path -LiteralPath $temp) {
    Remove-Item -LiteralPath $temp -Recurse -Force -ErrorAction SilentlyContinue
  }
}
