# Push this repository to GitHub over SSH.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/push-github.ps1 -Owner <your-github-login>
#   ... -Repo qq-bridge-toolkit -Tag v1.3.0
#
# Why SSH and not HTTPS: on the machine this was set up on, HTTPS to github.com is reset by the network
# (curl gets "Connection was reset" after ~20 s, from several different IPs) while ssh.github.com:443 and
# api.github.com work. ~/.ssh/config routes Host github.com -> ssh.github.com:443, so a normal
# git@github.com:owner/repo.git remote silently uses the working path.
#
# GitHub refuses to create a repository over SSH, so the empty repo has to exist first: create it in the
# web UI (no README, no license, so the first push cannot conflict).
param(
  [Parameter(Mandatory = $true)][string]$Owner,
  [string]$Repo = 'qq-bridge-toolkit',
  [string]$Tag = '',
  [switch]$DryRun
)

$ErrorActionPreference = 'stop'
$localScript = Join-Path $PSScriptRoot 'local.ps1'
if (Test-Path $localScript) { . $localScript }
$root = Split-Path -Parent $PSScriptRoot
$git = if ($env:GIT_BIN -and (Test-Path $env:GIT_BIN)) { (Resolve-Path $env:GIT_BIN).Path } else { (Get-Command git -ErrorAction SilentlyContinue).Source }
if (-not $git) { throw 'git not found. Put git on PATH or set GIT_BIN in scripts/local.ps1' }
$sshExe = if ($env:SSH_BIN -and (Test-Path $env:SSH_BIN)) { (Resolve-Path $env:SSH_BIN).Path } else { (Get-Command ssh -ErrorAction SilentlyContinue).Source }
if (-not $sshExe) { throw 'ssh not found. Windows ships OpenSSH at C:\Windows\System32\OpenSSH\ssh.exe; set SSH_BIN if it is not on PATH.' }
Set-Location $root

function Invoke-External {
  # git and ssh write progress and diagnostics to stderr; with ErrorActionPreference=stop PowerShell turns
  # that into a terminating error and the friendly branches below never run. Run them as plain commands.
  param([string]$Exe, [string[]]$Arguments)
  $previous = $ErrorActionPreference
  $ErrorActionPreference = 'continue'
  try { & $Exe @Arguments 2>&1 } finally { $ErrorActionPreference = $previous }
}

'--- ssh identity check ---'
$probe = Invoke-External $sshExe @('-T', 'git@github.com', '-o', 'ConnectTimeout=20', '-o', 'BatchMode=yes')
$probe | ForEach-Object { "  $_" }
if ("$probe" -match 'Permission denied') {
  throw @'
the SSH tunnel works but this machine key is not on your GitHub account.
Add the public key (type: cat ~/.ssh/qq_toolkit_ed25519.pub) at https://github.com/settings/keys, then re-run.
'@
}

$remote = "git@github.com:$Owner/$Repo.git"
"`n--- remote $remote ---"
$existing = Invoke-External $git @('remote', 'get-url', 'origin')
if ("$existing" -match [regex]::Escape($Repo)) { Invoke-External $git @('remote', 'set-url', 'origin', $remote) | Out-Null; 'origin updated' } else { Invoke-External $git @('remote', 'add', 'origin', $remote) | Out-Null; 'origin added' }

Invoke-External $git @('branch', '--show-current') | ForEach-Object { "branch: $_" }
Invoke-External $git @('log', '--oneline', '-1') | ForEach-Object { "head:   $_" }

if ($DryRun) {
  '--- dry run: what would be pushed ---'
  Invoke-External $git @('push', '--dry-run', '-u', 'origin', 'HEAD') | ForEach-Object { "  $_" }
  if ($Tag) { Invoke-External $git @('push', '--dry-run', 'origin', "refs/tags/$Tag") | ForEach-Object { "  $_" } }
  return
}

if ($Tag -and -not (Invoke-External $git @('tag', '--list', $Tag))) { Invoke-External $git @('tag', '-a', $Tag, '-m', "$Tag") | Out-Null; "tagged $Tag" }

'--- push ---'
Invoke-External $git @('push', '-u', 'origin', 'HEAD') | ForEach-Object { "  $_" }
if ($LASTEXITCODE -ne 0) {
  throw @'
push failed. Most likely the repository does not exist yet: create an empty one (no README, no license)
at https://github.com/new for owner "'$Owner'" named "'$Repo'", make it public, then re-run.
'@
}
if ($Tag) { Invoke-External $git @('push', 'origin', "refs/tags/$Tag") | ForEach-Object { "  tag: $_" } }

"`nhttps://github.com/$Owner/$Repo"
