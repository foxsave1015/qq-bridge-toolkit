# Install the QQ gateway (LuckyLilliaBot Desktop) into vendor/llbot, verifying it against the digest
# GitHub reports for the release asset. This never starts anything.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/install-llbot.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/install-llbot.ps1 -Version v9.0.13
#
# Why curl: PowerShell's .NET stack fails the TLS handshake against objects.githubusercontent.com, the
# host release downloads redirect to, while api.github.com works. curl (Schannel) handles both.
#
# What the check does and does not prove: it proves the bytes match the asset GitHub serves for that
# release. It does NOT prove the author signed them - the Desktop binary ships without Authenticode.
param([string]$Version = '', [string]$AssetName = 'LuckyLillia-Desktop-win-x64.zip')

$ErrorActionPreference = 'stop'
$root = Split-Path -Parent $PSScriptRoot
$dest = Join-Path $root 'vendor\llbot'
$api = if ($Version) {
  "https://api.github.com/repos/LuckyLilliaDev/LuckyLilliaBot/releases/tags/$Version"
} else {
  'https://api.github.com/repos/LuckyLilliaDev/LuckyLilliaBot/releases/latest'
}

$release = Invoke-RestMethod $api -Headers @{ 'User-Agent' = 'qq-toolkit-installer'; 'Accept' = 'application/vnd.github+json' } -TimeoutSec 60
$asset = $release.assets | Where-Object { $_.name -eq $AssetName } | Select-Object -First 1
if (-not $asset) {
  "no asset named $AssetName in $($release.tag_name). Available:"
  $release.assets | ForEach-Object { '  ' + $_.name }
  exit 1
}

"release : $($release.tag_name)  published $($release.published_at)"
"asset   : $($asset.name)  {0:N0} bytes" -f $asset.size
"digest  : $($asset.digest)"

New-Item -ItemType Directory -Force -Path $dest | Out-Null
$zip = Join-Path $dest ($asset.name)
$curl = Join-Path ([Environment]::GetFolderPath('System')) 'curl.exe'

$sw = [System.Diagnostics.Stopwatch]::StartNew()
& $curl --fail --location --retry 3 --retry-delay 2 --max-time 900 -sS --output $zip $asset.browser_download_url
if ($LASTEXITCODE -ne 0) { "download failed (curl exit $LASTEXITCODE)"; exit 1 }
$sw.Stop()
"download: {0}s" -f [int]$sw.Elapsed.TotalSeconds

$got = (Get-FileHash $zip -Algorithm SHA256).Hash.ToLower()
$want = ($asset.digest -replace '^sha256:', '')
"local   : $got"
if ($got -ne $want) {
  Remove-Item $zip -Force
  "HASH MISMATCH - refusing to extract"
  exit 1
}
"hash matches the digest GitHub reports for this asset"

Expand-Archive -Path $zip -DestinationPath $dest -Force
Remove-Item $zip -Force
"extracted to $dest"

$exe = Join-Path $dest 'LuckyLillia.exe'
if (Test-Path $exe) {
  $sig = Get-AuthenticodeSignature $exe
  "shell   : LuckyLillia.exe Authenticode = $($sig.Status)   (upstream ships it unsigned)"
}
"next: see docs/qq-setup.md. Nothing was started, and no signing-service account was touched."
