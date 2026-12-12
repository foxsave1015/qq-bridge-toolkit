# Start / stop / inspect the QQ stack: the LuckyLilliaBot gateway (headless) and the DSH-free relay.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/qq-stack.ps1 start | stop | status | logs
#   (on PowerShell 7 use `pwsh -File ...`; a bare `& file.ps1` is usually blocked by the execution policy)
#
# Paths are derived from this file's location, so the repo can live anywhere. The Node binary is taken
# from $env:NODE_BIN, then from PATH.
#
# Safety: processes are matched by command line, never by image name. On a box that also runs a large
# local model in a process called something else, killing by name would take the model down.
#
# Calling 'start' pipes nothing: the launched processes inherit the redirected stdout handle, so piping
# this script's output (| Out-String, | Select-Object) blocks until they exit. Run it in a terminal, or
# redirect to a file: powershell -File scripts/qq-stack.ps1 start > stack.log 2>&1
param([Parameter(Position = 0)][ValidateSet('start', 'stop', 'status', 'logs')][string]$Action = 'status')

# Machine-specific overrides (NODE_BIN, non-default ports) go in scripts/local.ps1, which is gitignored.
# Copy scripts/local.example.ps1 to scripts/local.ps1 and edit it. Nothing here hard-codes one box.
$localScript = Join-Path $PSScriptRoot 'local.ps1'
if (Test-Path $localScript) { . $localScript }

$root  = Split-Path -Parent $PSScriptRoot
$llbot = Join-Path $root 'vendor\llbot'
$relay = Join-Path $root 'qq-bot'

function Resolve-Node {
  if ($env:NODE_BIN) {
    if (Test-Path $env:NODE_BIN) { return (Resolve-Path $env:NODE_BIN).Path }
    throw ("NODE_BIN points nowhere: '$($env:NODE_BIN)'. If the path contains non-ASCII characters, " +
      'scripts/local.ps1 must be saved as UTF-8 with BOM — Windows PowerShell 5.1 otherwise reads it as ANSI and mangles it.')
  }
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  throw 'node not found. Put node on PATH or set NODE_BIN (needs Node >= 22.13).'
}

function Find-Stack {
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object {
    $_.CommandLine -match 'llbot(-core)?\.js' -or $_.CommandLine -match 'qq_relay\.mjs'
  } | ForEach-Object {
    $ws = (Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue).WorkingSet64 / 1GB
    [pscustomobject]@{
      Pid   = $_.ProcessId
      GB    = [math]::Round($ws, 2)
      What  = if ($_.CommandLine -match 'qq_relay') { 'relay' } else { 'llbot' }
    }
  }
}

function Port-State([int]$port) {
  if (Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue) { 'LISTEN' } else { 'closed' }
}

switch ($Action) {
  'start' {
    if (-not (Test-Path (Join-Path $llbot 'bin\llbot\llbot.js'))) {
      throw "LLBot is not installed under $llbot. Run scripts/install-llbot.ps1 first (see docs/qq-setup.md)."
    }
    $node = Resolve-Node
    if (-not (Find-Stack | Where-Object What -eq 'llbot')) {
      Start-Process -FilePath $node -ArgumentList 'llbot.js', '--no-manager' `
        -WorkingDirectory (Join-Path $llbot 'bin\llbot') -WindowStyle Hidden `
        -RedirectStandardOutput (Join-Path $llbot 'run.out') -RedirectStandardError (Join-Path $llbot 'run.err') | Out-Null
      'llbot started'
    } else { 'llbot already running' }
    if (-not (Find-Stack | Where-Object What -eq 'relay')) {
      Start-Process -FilePath $node -ArgumentList (Join-Path $relay 'qq_relay.mjs') `
        -WorkingDirectory $relay -WindowStyle Hidden `
        -RedirectStandardOutput (Join-Path $relay 'relay.out') -RedirectStandardError (Join-Path $relay 'relay.err') | Out-Null
      'relay started'
    } else { 'relay already running' }
    Start-Sleep -Seconds 12
  }
  'stop' {
    $found = Find-Stack
    if (-not $found) { 'nothing to stop' } else {
      $found | ForEach-Object { "stopping {0} pid={1}" -f $_.What, $_.Pid; Stop-Process -Id $_.Pid -Force -ErrorAction SilentlyContinue }
    }
    Start-Sleep -Seconds 2
  }
  'logs' {
    '--- relay ---';       Get-Content (Join-Path $relay 'relay.out'), (Join-Path $relay 'relay.err') -Tail 25 -ErrorAction SilentlyContinue
    '--- llbot ---';       Get-Content (Join-Path $llbot 'run.out'), (Join-Path $llbot 'run.err') -Tail 25 -ErrorAction SilentlyContinue
  }
  'status' { }
}

'--- processes ---'
$stack = Find-Stack
if ($stack) { $stack | ForEach-Object { '{0,-6} pid={1,-7} {2} GB' -f $_.What, $_.Pid, $_.GB } } else { 'none running' }
'--- ports ---'
"webui  3080 : $(Port-State 3080)"
"relay  3200 : $(Port-State 3200)   (LLBot posts events here)"
"onebot 3000 : $(Port-State 3000)   (stays closed until a QQ account is logged in)"
"model  8080 : $(Port-State 8080)"
'--- memory guard ---'
$os = Get-CimInstance Win32_OperatingSystem
"free = {0:N2} GB" -f ($os.FreePhysicalMemory / 1MB)
$transcripts = Get-ChildItem (Join-Path $relay 'sessions') -Filter *.json -ErrorAction SilentlyContinue
"transcripts: $(if ($transcripts) { $transcripts.Count } else { 0 })"
