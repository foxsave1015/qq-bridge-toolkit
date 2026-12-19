// Build the two release archives this project ships, into dist/:
//
//   node scripts/build-release.mjs
//
//   qq-bridge-toolkit-<version>-lite.zip  run-the-relay package: no test suites, no Harness bundles
//   qq-bridge-toolkit-<version>-full.zip  repository snapshot for people who want the source
//
// Pure Node, no dependencies. It writes the ZIP itself (deflate through node:zlib) so the same command
// works on Windows, Linux and in CI with nothing installed. Nothing is downloaded, nothing is started.
//
// The exclusions are the point of this script, not a detail: vendor/ and node_modules/ are third-party
// bytes that must never be redistributed from here (see CONTRIBUTING.md), and docs/handoff.md,
// qq-bot/relay.config.json, scripts/local.ps1 and any .env carry one machine's paths, endpoints and
// secrets. Every rule is asserted against the entry list, and the archive is read back and CRC-checked,
// so a stray file cannot quietly ride into a public release. A failed assertion exits non-zero and removes
// the archive it just wrote.
import { createHash } from 'node:crypto'
import { deflateRawSync, inflateRawSync } from 'node:zlib'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DIST = path.join(ROOT, 'dist')

// The archive prefix is the public repository name, not package.json's `name` field. The version comes
// from package.json so the file name and the changelog cannot drift apart.
const PREFIX = 'qq-bridge-toolkit'
const VERSION = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version

// Directories that never belong in any package, at any depth.
const SKIP_DIRS = new Set(['.git', 'node_modules', 'vendor', 'dist', 'sessions', '__pycache__', '.pytest_cache', 'QQNT'])

// Names that must not appear in an archive, each with the reason a reviewer would care.
const FORBIDDEN = [
  [/(^|\/)vendor\//, 'third-party gateway bytes'],
  [/(^|\/)QQNT\//, 'the gateway downloaded a full QQ client next to the repo; it is not ours to redistribute'],
  [/(^|\/)node_modules\//, 'installed dependencies'],
  [/(^|\/)\.git(\/|$)/, 'git metadata'],
  [/(^|\/)dist\//, 'nested build output'],
  [/(^|\/)sessions\//, 'chat transcripts'],
  [/(^|\/)relay\.config\.json$/, 'live relay config (endpoint, allowFrom)'],
  [/(^|\/)[^/]*\.env$/, 'local environment file'],
  [/(^|\/)handoff\.md$/, 'operator log with machine-specific paths'],
  [/(^|\/)local\.ps1$/, 'machine-specific NODE_BIN'],
  [/(^|\/)(run|relay)\.(out|err)$/, 'captured process output'],
  [/\.(log|bak)$/, 'logs and backups'],
  [/\.(pyc|pyo)$/, 'compiled Python bytecode (it embeds local paths)'],
  [/\.(tmp|swp)$/, 'editor scratch'],
  // No native payloads, ever: this project distributes source and checksums, not anyone's client binary.
  [/\.(exe|dll|so|dylib|node|jar|apk|msi)$/, 'executable or native module'],
  [/(^|\/)(\.DS_Store|Thumbs\.db)$/, 'OS noise'],
  [/^qq-bot-workspace\/(?!\.gitkeep$)/, 'agent scratch contents'],
  [/^\.bridge-test\/ws\//, 'harness scratch'],
]

// The same table drives both halves of the rule, and that is deliberate: these names are filtered out of
// the file list, and then asserted absent from what is left. If the two ever disagree - a rename, a new
// secret-shaped file - the assertion fires instead of a package quietly shipping it.
const isExcluded = rel => FORBIDDEN.some(([pattern]) => pattern.test(rel))

// What each package must contain. A missing entry is a build failure: it means a rule above, or a rename,
// took something users need.
const REQUIRED_FULL = [
  'package.json', 'README.md', 'README.zh-CN.md', 'CONTRIBUTING.md', 'CHANGELOG.md', 'LICENSE', '.gitignore', '.editorconfig',
  'Dockerfile', 'docker-compose.example.yml', 'docs/releases.md', 'docs/qq-setup.md', 'docs/findings.md',
  'qq-bot/qq_relay.mjs', 'qq-bot/llm.mjs', 'qq-bot/outbound.mjs', 'qq-bot/relay.config.example.json',
  'scripts/install-llbot.ps1', 'scripts/qq-stack.ps1', 'scripts/set-ob11-token.mjs', 'scripts/build-release.mjs',
  'tests/relay_test.mjs', '.bridge-test/harness.mjs', 'dsh-onebot-bridge/index.js',
]
const REQUIRED_LITE = [
  'SETUP.md', 'setup.ps1', 'setup.sh', '.env.example', 'README.md', 'README.zh-CN.md', 'LICENSE', 'CHANGELOG.md',
  // The packaged SETUP.md and README banner both point the user at the disclaimer. Shipping the pointer
  // without the file is the exact defect this entry now prevents.
  'DISCLAIMER.md', 'SUPPORT.md',
  'docs/qq-setup.md', 'docs/findings.md', 'docs/releases.md',
  'qq-bot/qq_relay.mjs', 'qq-bot/llm.mjs', 'qq-bot/outbound.mjs', 'qq-bot/relay.config.example.json',
  'scripts/install-llbot.ps1', 'scripts/qq-stack.ps1', 'scripts/set-ob11-token.mjs', 'scripts/probe-gateway-actions.mjs',
  'scripts/setup-config.mjs',
]

const byName = (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
const under = (entry, dir) => entry === dir || entry.startsWith(dir + '/')

/** Collect repository-relative, slash-separated file paths, minus the skipped directories. */
function walk (dir = ROOT, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name)
    const rel = path.relative(ROOT, abs).split(path.sep).join('/')
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue
      walk(abs, out)
    } else if (entry.isFile()) out.push(rel)
  }
  return out.sort()
}

/**
 * Prefer the git index over walking the directory. The maintainer tree accumulates operational
 * directories (_ops, _diag, scratch clones) that are deliberately untracked; walking the working
 * copy pulls them into the full package and the size assertions correctly refuse to ship them.
 * The index is exactly what CI's checkout contains, so local and CI build the same archive.
 * Falls back to walking when git is unavailable (source-only distro, no .git).
 */
function trackedFiles () {
  const git = spawnSync('git', ['-C', ROOT, 'ls-files', '-z'], { encoding: 'utf8' })
  if (git.status !== 0) return null
  const list = git.stdout.split('\0').filter(Boolean).sort()
  return list.length ? list : null
}

/**
 * The lite package: everything needed to run the relay and nothing else. `qq-bot/qq_simulator.mjs` is left
 * out on purpose — it belongs to the Harness bridge route, not to this process.
 */
function liteFiles (files) {
  // Two maintainer-only scripts stay out of the lite package: build-release.mjs asserts against the full
  // tree and would fail confusingly for a lite user, and push-github.ps1 is the publishing step.
  const maintainerOnly = ['scripts/build-release.mjs', 'scripts/push-github.ps1']
  return files.filter(rel =>
    ((under(rel, 'qq-bot') && !under(rel, 'qq-bot/media') && !under(rel, 'qq-bot/stickers')) ||
      under(rel, 'scripts') ||
      under(rel, 'docs') ||
      ['README.md', 'README.zh-CN.md', 'LICENSE', 'CHANGELOG.md',
        // the packaged SETUP.md and README banner send the reader to DISCLAIMER.md, so the pointer and
        // the file must travel together. REQUIRED_LITE and REQUIRED_EASY assert the file is inside.
        'DISCLAIMER.md', 'SUPPORT.md'].includes(rel) ||
      GENERATED_NAMES.includes(rel)) &&
    rel !== 'qq-bot/qq_simulator.mjs' &&
    !maintainerOnly.includes(rel),
  )
}

// ---------------------------------------------------------------------------
// files generated into the archive; they never exist in the repository
// ---------------------------------------------------------------------------

const ENV_EXAMPLE = [
  '# Copy to .env beside the relay, or add these lines to $DSH_HOME/.env (default ~/.dsh/.env).',
  '# The relay reads ONEBOT_TOKEN from the process environment first, then from that file. Without it the',
  '# inbound route answers 503 on purpose. Never commit the real value, and never put it on a command',
  "# line: the gateway echoes its own argv into its log.",
  '',
  '# Shared secret: the bearer value the relay sends to the gateway, and the HMAC-SHA1 key the gateway',
  "# signs webhook bodies with. Generate one with: node -e \"console.log(require('node:crypto').randomBytes(24).toString('hex'))\"",
  'ONEBOT_TOKEN=',
  '',
  '# Only needed when llm.apiKeyEnv in relay.config.json names a variable instead of llm.apiKey holding it.',
  '# OPENAI_API_KEY=',
  '',
  '# Only needed when the Harness profile directory is not ~/.dsh.',
  '# DSH_HOME=',
  '',
].join('\n')

const SETUP_CONFIG_MJS = [
  '// Create or patch qq-bot/relay.config.json from qq-bot/relay.config.example.json.',
  '//',
  '//   node scripts/setup-config.mjs                # ask for each value, Enter keeps the default',
  '//   node scripts/setup-config.mjs --yes          # keep every default, ask nothing',
  '//   node scripts/setup-config.mjs --model my-model --base-url http://127.0.0.1:8080/v1 --port 3200',
  '//',
  '// It touches only the model endpoint, the listen port and the gateway URL. It never writes a token:',
  '// the shared secret lives in the environment or $DSH_HOME/.env, so the config file stays harmless.',
  "import { existsSync, readFileSync, writeFileSync } from 'node:fs'",
  "import { createInterface } from 'node:readline'",
  "import path from 'node:path'",
  "import { fileURLToPath } from 'node:url'",
  '',
  "const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')",
  "const EXAMPLE = path.join(ROOT, 'qq-bot', 'relay.config.example.json')",
  "const TARGET = path.join(ROOT, 'qq-bot', 'relay.config.json')",
  '',
  'const argv = process.argv.slice(2)',
  'const named = flag => {',
  '  const i = argv.indexOf(flag)',
  '  return i >= 0 ? argv[i + 1] : undefined',
  '}',
  "const yes = argv.includes('--yes')",
  'const interactive = Boolean(process.stdin.isTTY) && !yes',
  '',
  'function readJson (file) {',
  '  if (!existsSync(file)) return null',
  "  try { return JSON.parse(readFileSync(file, 'utf8')) } catch (error) {",
  "    console.error('could not parse ' + file + ': ' + error.message)",
  '    process.exit(1)',
  '  }',
  '}',
  '',
  'const example = readJson(EXAMPLE)',
  'if (!example) {',
  "  console.error('missing ' + EXAMPLE + '; this package looks incomplete. Re-extract it.')",
  '  process.exit(1)',
  '}',
  'const config = readJson(TARGET) || JSON.parse(JSON.stringify(example))',
  'config.llm = { ...example.llm, ...(config.llm || {}) }',
  '',
  'async function ask (label, value) {',
  '  if (!interactive) return value',
  '  const rl = createInterface({ input: process.stdin, output: process.stdout })',
  "  const answer = (await new Promise(resolve => rl.question(label + ' [' + value + ']: '))).trim()",
  '  rl.close()',
  '  return answer || value',
  '}',
  '',
  "const baseURL = await ask('OpenAI-compatible base URL (local llama.cpp/Ollama/vLLM or a hosted provider)', named('--base-url') || config.llm.baseURL)",
  "const model = await ask('model id', named('--model') || config.llm.model)",
  "const port = Number(await ask('relay listen port', named('--port') || config.listenPort))",
  "const onebotUrl = await ask('gateway OneBot 11 HTTP server (send_msg goes here)', named('--onebot-url') || config.onebotUrl)",
  '',
  'if (!Number.isInteger(port) || port < 1 || port > 65535) {',
  "  console.error('port must be a number between 1 and 65535, got: ' + port)",
  '  process.exit(1)',
  '}',
  '',
  'config.listenPort = port',
  'config.onebotUrl = onebotUrl',
  'config.llm.baseURL = baseURL',
  'config.llm.model = model',
  '',
  "if (String(baseURL).startsWith('https://')) {",
  '  // A hosted endpoint means the chat text leaves this machine; say so instead of assuming it is wanted.',
  "  console.log('note: llm.baseURL is https - the message text goes to that provider and that provider decides')",
  "  console.log('      what it keeps. systemPrompt is still the entire personality on the way out.')",
  '}',
  '',
  "writeFileSync(TARGET, JSON.stringify(config, null, 2) + '\\n', 'utf8')",
  "console.log('\\nwrote ' + TARGET)",
  "console.log('  model      ' + model)",
  "console.log('  base URL   ' + baseURL)",
  "console.log('  relay on   http://' + config.listenHost + ':' + port + (config.inboundPath || '/onebot'))",
  "console.log('  send_msg -> ' + onebotUrl)",
  '',
  "if (model === 'REPLACE-WITH-YOUR-MODEL-ID') {",
  "  console.log('\\n  llm.model is still the example placeholder: the relay warns at start and every reply fails.')",
  "  console.log('  Re-run with --model <id>, or edit qq-bot/relay.config.json.')",
  '}',
  'if (!config.allowFrom.length) {',
  '  console.log(\'\\n  allowFrom is empty, so every sender is ignored (fail-closed). Send yourself one message,\')',
  '  console.log(\'  read the "ignored message from private:<id>" line in the relay log, and put that id in allowFrom.\')',
  '}',
  'if (!process.env.ONEBOT_TOKEN) {',
  "  console.log('\\n  ONEBOT_TOKEN is not in this environment, so the relay answers 503. See .env.example and')",
  "  console.log('  step 3 of docs/qq-setup.md; scripts/set-ob11-token.mjs gives the gateway the same value.')",
  '}',
  '',
].join('\n')

const SETUP_PS1 = [
  '# One-command setup for the lite package on Windows.',
  '#',
  '#   powershell -NoProfile -ExecutionPolicy Bypass -File setup.ps1',
  '#   pwsh -File setup.ps1 --yes --model my-model --base-url http://127.0.0.1:8080/v1',
  '#',
  '# Checks Node, writes qq-bot/relay.config.json, installs the gateway into vendor/llbot, then runs the',
  '# relay in this terminal (Ctrl+C stops it). -SkipGateway leaves the download out; -NoStart stops after',
  '# configuring.',
  'param(',
  '  [switch]$Yes,',
  "  [string]$Model = '',",
  "  [string]$BaseUrl = '',",
  "  [string]$OnebotUrl = '',",
  '  [int]$Port = 0,',
  '  [switch]$SkipGateway,',
  '  [switch]$NoStart',
  ')',
  '',
  "$ErrorActionPreference = 'stop'",
  '$root = $PSScriptRoot',
  '',
  'function Resolve-Node {',
  '  if ($env:NODE_BIN -and (Test-Path $env:NODE_BIN)) { return (Resolve-Path $env:NODE_BIN).Path }',
  '  $cmd = Get-Command node -ErrorAction SilentlyContinue',
  '  if ($cmd) { return $cmd.Source }',
  "  throw 'node not found on PATH. Install Node.js 22.13 or newer, or set NODE_BIN to node.exe.'",
  '}',
  '',
  '$node = Resolve-Node',
  "$version = (& $node -p 'process.versions.node')",
  'if (-not (& $node -e \'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=13)?0:1)\')) {',
  '  throw "Node $version is too old: the relay needs 22.13 or newer."',
  '}',
  '"node    : $version  ($node)"',
  '',
  "$setupArgs = @((Join-Path $root 'scripts/setup-config.mjs'))",
  "if ($Yes) { $setupArgs += '--yes' }",
  "if ($Model) { $setupArgs += @('--model', $Model) }",
  "if ($BaseUrl) { $setupArgs += @('--base-url', $BaseUrl) }",
  "if ($OnebotUrl) { $setupArgs += @('--onebot-url', $OnebotUrl) }",
  "if ($Port) { $setupArgs += @('--port', $Port) }",
  '& $node @setupArgs',
  "if ($LASTEXITCODE -ne 0) { throw 'configuration step failed' }",
  '',
  'if (-not $SkipGateway) {',
  '  # The gateway installer is a Windows script: it downloads LuckyLilliaBot and compares the local',
  '  # SHA-256 with the digest GitHub reports for that asset. It starts nothing. Until a QQ account is',
  '  # logged in, the gateway keeps port 3000 closed, so send_msg has nowhere to go.',
  '  ""',
  "  'gateway : running scripts/install-llbot.ps1 (needs network; -SkipGateway to leave it out)'",
  "  & (Join-Path $root 'scripts/install-llbot.ps1')",
  '}',
  '',
  '# Token presence only: report whether one exists, never its value.',
  "$envFile = Join-Path ($(if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $HOME '.dsh' })) '.env'",
  '$haveToken = [bool]$env:ONEBOT_TOKEN',
  'if (-not $haveToken -and (Test-Path $envFile)) {',
  "  $haveToken = [bool]((Get-Content $envFile -ErrorAction SilentlyContinue) -match '^ONEBOT_TOKEN=.+')",
  '}',
  '""',
  "if ($haveToken) { 'token   : present (value not printed)' } else {",
  "  'token   : not in the environment and not in $envFile - the relay answers 503 until ONEBOT_TOKEN is set.'",
  '}',
  '',
  '""',
  "echo 'relay   : starting in this terminal (Ctrl+C to stop). Troubleshooting: docs/qq-setup.md'",
  "$env:NODE_BIN = $node",
  "& $node (Join-Path $root 'qq-bot/qq_relay.mjs') --check",
  "if (-not $NoStart) { & $node (Join-Path $root 'qq-bot/qq_relay.mjs') }",
  '',
].join('\n')

const SETUP_SH = [
  '#!/bin/sh',
  '# One-command setup for the lite package on Linux and macOS.',
  '#',
  '#   sh setup.sh',
  '#   sh setup.sh --yes --model my-model --base-url http://127.0.0.1:8080/v1',
  '#',
  '# Checks Node, writes qq-bot/relay.config.json, then runs the relay in this terminal (Ctrl+C stops it).',
  '# The gateway installer in this package is scripts/install-llbot.ps1 - a PowerShell script that has only',
  '# ever been run on Windows - so on Linux the gateway step prints guidance instead of guessing. The relay',
  '# itself, the tests and the Docker route are platform-neutral.',
  'set -e',
  'root=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)',
  '',
  'if command -v node >/dev/null 2>&1; then NODE=node',
  'elif [ -n "$NODE_BIN" ] && [ -x "$NODE_BIN" ]; then NODE="$NODE_BIN"',
  'else',
  "  echo 'node not found on PATH. Install Node.js 22.13 or newer, or set NODE_BIN.' >&2",
  '  exit 1',
  'fi',
  '',
  'if ! "$NODE" -e \'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=13)?0:1)\'; then',
  '  echo "Node $("$NODE" -p process.versions.node) is too old: the relay needs 22.13 or newer." >&2',
  '  exit 1',
  'fi',
  'echo "node    : $("$NODE" -p process.versions.node)  ($NODE)"',
  '',
  '"$NODE" "$root/scripts/setup-config.mjs" "$@"',
  '',
  'if [ -n "$ONEBOT_TOKEN" ]; then',
  "  echo; echo 'token   : present in the environment (value not printed)'",
  'else',
  '  env_file=${DSH_HOME:-$HOME/.dsh}/.env',
  "  if [ -f \"$env_file\" ] && grep -q '^ONEBOT_TOKEN=.+' \"$env_file\"; then",
  "    echo; echo \"token   : found in $env_file (value not printed)\"",
  '  else',
  '    echo; echo "token   : not in the environment and not in $env_file - the relay answers 503 until ONEBOT_TOKEN is set."',
  "    echo '          See .env.example and step 3 of docs/qq-setup.md.'",
  '  fi',
  'fi',
  '',
  "echo; echo 'gateway : this package installs it with scripts/install-llbot.ps1 (PowerShell, only tested on'",
  "echo '          Windows). On Linux run any OneBot 11 gateway you trust and point onebotUrl at it, or use'",
  "echo '          docker-compose.example.yml. Do not download gateway binaries from search mirrors:'",
  "echo '          docs/findings.md explains why every SnowLuma copy on GitHub is a third-party mirror.'",
  '',
  "echo; echo 'relay   : starting in this terminal (Ctrl+C to stop). Troubleshooting: docs/qq-setup.md'",
  '"$NODE" "$root/qq-bot/qq_relay.mjs" --check',
  'exec "$NODE" "$root/qq-bot/qq_relay.mjs"',
  '',
].join('\n')

const SETUP_MD = [
  '# Getting the relay running',
  '',
  'This archive is the **lite** package: the relay, the scripts that wire it to a gateway, and the docs.',
  'No test suites and no Harness plugin bundles - those are in the full package and in the repository.',
  'Both packages are described in `docs/releases.md`, including how to verify the SHA-256 of what you downloaded.',
  '',
  '```',
  'QQ account  <->  any OneBot 11 gateway  <->  qq-bot/qq_relay.mjs  <->  any OpenAI-compatible endpoint',
  '```',
  '',
  'The model side is yours: a local llama.cpp / Ollama / vLLM / LM Studio server, or a hosted provider. The',
  'QQ side is yours too - this repository ships no QQ client, no protocol implementation, no signing service.',
  '',
  '## 1. Requirements',
  '',
  '- **Node.js 22.13 or newer** (the relay uses only built-in `fetch`, `node:crypto`, `node:http`).',
  '- A OneBot 11 gateway. As of 2026-12 the only one still shipping releases is **LuckyLilliaBot** (ex-',
  '  LLOneBot); `docs/findings.md` records what happened to NapCat, SnowLuma and SnowCat.',
  '- Logging a personal QQ number into any supported gateway requires a **signing-service Auth Token** issued',
  '  by the gateway side, for both `direct` and `native` mode. Nothing in this package can substitute for it.',
  '  That is an account-level precondition, not a bug in the relay.',
  '',
  '## 2. One command',
  '',
  '```sh',
  '# Windows',
  'powershell -NoProfile -ExecutionPolicy Bypass -File setup.ps1',
  '',
  '# Linux / macOS',
  'sh setup.sh',
  '```',
  '',
  'Non-interactive, keeping the shown defaults:',
  '',
  '```sh',
  'sh setup.sh --yes --model <model-id> --base-url http://127.0.0.1:8080/v1',
  '```',
  '',
  '`setup.ps1` / `setup.sh` check the Node version, write `qq-bot/relay.config.json` from the example, then',
  'install the gateway (Windows only in this package) and start the relay in your terminal. In the interactive',
  'run, Enter accepts the default shown in brackets. Ctrl+C stops the relay.',
  '',
  '## 3. What still needs a human',
  '',
  '| Step | Where |',
  '|---|---|',
  '| Model id and base URL | `llm.model`, `llm.baseURL` in `qq-bot/relay.config.json` |',
  '| One shared secret | `ONEBOT_TOKEN` in the environment or `$DSH_HOME/.env` - see `.env.example` |',
  '| Log a QQ account into the gateway | the gateway WebUI; needs the Auth Token above |',
  '| Allow your own QQ id | `allowFrom`; an empty list ignores everyone and the log names the id to add |',
  '| Point the gateway at the relay | `scripts/set-ob11-token.mjs` writes both sides from one value |',
  '',
  '`docs/qq-setup.md` walks through all five and its checklist maps every symptom (503, 401, 200 with no',
  'reply) to a cause. `node qq-bot/qq_relay.mjs --check` prints the resolved config with secrets masked - run',
  'it before blaming the model.',
  '',
  '## 4. What this does not do',
  '',
  '- It does not open a port: the relay binds `127.0.0.1:3200` by default. In Docker you set `0.0.0.0`.',
  '- The relay has no tool execution. A QQ message can only produce a chat reply; that is deliberate.',
  '- It cannot post to QQ Zone / QQ 空间: the gateway OneBot 11 action surface has no such actions, and',
  '  `scripts/probe-gateway-actions.mjs` reads an installed gateway to show what it does have.',
  '- QQ automation through third-party clients is against Tencent terms. Run a throwaway account.',
  '',
].join('\n')

/** The 懒人包: same payload as lite, but the first thing a user reads is Chinese. */
const EASY_SETUP_MD = [
  '# 懒人包 · 上手向导',
  '',
  '这个压缩包是**最容易上手**的版本:里面是 relay 本体、连网关用的脚本和中文说明。',
  '不含测试套件和 Harness 插件包(那些在 full 包和仓库里)。',
  '',
  '> ⚠️ 先看清风险:用第三方方式自动化**个人 QQ 号**违反腾讯用户协议,账号可能被限制或永久封禁。',
  '> 请只用**小号**。本工具不内置、不打包、也不分发任何 QQ 客户端或签名服务。',
  '> 完整声明见仓库里的 DISCLAIMER.md。',
  '',
  '## 你需要准备',
  '',
  '1. **Node.js 22.13 以上**(relay 只用 Node 自带能力,无需 npm install)。',
  '2. **一个 QQ 小号**,以及它的登录方式:',
  '   - 用 LuckyLilliaBot(原 LLOneBot,目前还在发版的网关)登录个人号**需要签名服务 Auth Token**;',
  '   - 拿不到 Token 就只能走 QQ 官方机器人(需要开放平台 AppID,能力受限,协议是 Satori)。',
  '3. **一个模型端点**:本机跑的(如 llama.cpp / Ollama / LM Studio)或云端 API(OpenAI 兼容即可)。',
  '',
  '## 三步跑起来',
  '',
  '### Windows',
  '```powershell',
  'powershell -NoProfile -ExecutionPolicy Bypass -File setup.ps1',
  '# 或者直接指定,不交互:',
  'powershell -NoProfile -ExecutionPolicy Bypass -File setup.ps1 --yes --model 你的模型名 --base-url http://127.0.0.1:8080/v1',
  '```',
  '',
  '### Linux / macOS',
  '```sh',
  'sh setup.sh',
  'sh setup.sh --yes --model 你的模型名 --base-url http://127.0.0.1:8080/v1',
  '```',
  '',
  '向导会:检查 Node 版本 → 从模板生成 `qq-bot/relay.config.json` → 告诉你下一步做什么。',
  '',
  '### 先不连 QQ,60 秒看看它能不能跑',
  '```sh',
  'node scripts/demo.mjs --mock',
  '```',
  '这条不需要账号、不需要网关、也不需要模型:它用假模型和假网关把整条链路走一遍,',
  '包括入站签名校验、唤醒判定、拆条、表情段和命令。**这一步通过就说明本包本身没问题**,',
  '剩下的故障只可能出在网关、凭据或模型端点上。',
  '',
  '## 连上 QQ',
  '',
  '1. 装网关(校验下载哈希,别用搜索到的镜像):',
  '   ```powershell',
  '   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/install-llbot.ps1',
  '   ```',
  '2. 起 relay:',
  '   ```sh',
  '   node qq-bot/qq_relay.mjs --watch   # --watch 会把每一步实时打在控制台',
  '   ```',
  '3. 把网关和 relay 用同一个 token 连起来:',
  '   ```sh',
  '   node scripts/set-ob11-token.mjs   # token 只从环境变量或 .env 读,任何输出里都不会打印它',
  '   ```',
  '4. 打开网关控制台 `http://127.0.0.1:3080`,装并信任 NTQQ 协议,填 Auth Token,扫码登录小号。',
  '5. 看状态:',
  '   ```powershell',
  '   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/qq-stack.ps1 status',
  '   ```',
  '   **登录之前 `onebot 3000: closed` 是正常现象** —— 网关在没有账号时不对外提供事件服务。',
  '',
  '## 白名单(默认谁都不理)',
  '',
  '默认 `allowFrom` 是空的,任何消息都会被忽略并在日志里打印出发送者 ID:',
  '把日志里的 `private:你的QQ号` 抄进 `qq-bot/relay.config.json` 的 `allowFrom` 即可。',
  '也可以让主人用 `/pair` 生成一次性配对码,陌生人在自己会话里 `/pair 码` 自助加入白名单。',
  '',
  '## 出问题先看这几条',
  '',
  '| 现象 | 原因 |',
  '| --- | --- |',
  '| `503` | token 没进环境:设 `ONEBOT_TOKEN`,或写进 `$DSH_HOME/.env` |',
  '| `401` | 两边 token 不一致 |',
  '| `405` | 网关用错了方法,必须是 POST |',
  '| 回 `200 {}` 但没反应,日志说 ignored | 发送者不在 `allowFrom`(这是安全默认,不是 bug) |',
  '| 日志出现 `send_msg ... failed (model already answered)` | 模型答了,发不出去:网关没登录或 3000 没监听 |',
  '| 模型返回空正文 | 推理把 token 烧光了:设 `llm.reasoningEffort = "none"` |',
  '| 完全不回,也没日志 | 消息段是 `data.text` 而不是 `text`(见 docs/findings.md) |',
  '',
  '更多排查:`docs/qq-setup.md`;实测事实与出处:`docs/findings.md`、`docs/quality.md`。',
  '',
  '## 这个包里有什么',
  '',
  '- `qq-bot/` — relay 本体:适配器(OneBot 11 / Satori / Telegram)、唤醒策略、限流去重、人格、路由、记忆、定时、表情、图片理解、语音',
  '- `scripts/` — 网关安装(带哈希校验)、token 接线、进程管理、自检演示',
  '- `docs/` — 上手、隐私、质量度量、实测发现',
  '',
  '## 还做不到的事(不是 bug)',
  '',
  '- **发 QQ 空间动态**:网关对外没有这个能力(已在 docs/findings.md 用扫描结果证明),除非改网关本身。',
  '- **改已发出的消息、打字提示**:OneBot 11 没有这两个动作,所以长回复是拆成多条发,而不是编辑。',
  '- **语音转写、图片理解**:是能力接口,要你自备并配置服务,没配就等于不启用。',
].join('\n')

const REQUIRED_EASY = ['SETUP.md', 'README.zh-CN.md', 'DISCLAIMER.md', 'SUPPORT.md', 'setup.ps1', 'setup.sh', '.env.example', 'qq-bot/qq_relay.mjs', 'scripts/install-llbot.ps1', 'docs/qq-setup.md']

/** Entries the lite package adds on top of the copied files. If the repository already carries one of these
 *  names, its copy wins and the generated text is skipped - two sources of truth for .env.example is how
 *  documentation drifts. */
const GENERATED_LITE = [
  ['.env.example', ENV_EXAMPLE, 0o644],
  ['SETUP.md', SETUP_MD, 0o644],
  ['setup.ps1', SETUP_PS1, 0o644],
  ['setup.sh', SETUP_SH, 0o755],
  ['scripts/setup-config.mjs', SETUP_CONFIG_MJS, 0o644],
]
const GENERATED_NAMES = GENERATED_LITE.map(([name]) => name)

// ---------------------------------------------------------------------------
// zip writer
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i += 1) {
    let c = i
    for (let bit = 0; bit < 8; bit += 1) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1
    table[i] = c >>> 0
  }
  return table
})()

function crc32 (buffer) {
  let c = 0xFFFFFFFF
  for (const byte of buffer) c = ((c >>> 8) ^ CRC_TABLE[(c ^ byte) & 0xFF]) >>> 0
  return (c ^ 0xFFFFFFFF) >>> 0
}

function dosDateTime (date) {
  const year = Math.min(Math.max(date.getFullYear(), 1980), 2107)
  return {
    time: ((date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2)) & 0xFFFF,
    date: (((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate()) & 0xFFFF,
  }
}

// Write a ZIP with no extra fields and no comment: deflate unless storing is smaller. The stamp is the
// DOS date/time every entry gets, and it is what makes two builds of the same tree differ: pin it with
// SOURCE_DATE_EPOCH (or --stamp) for a byte-reproducible archive, so a published SHA-256 can be re-checked
// by anyone from the same tree.
function writeZip (file, entries, stamp) {
  const parts = []
  const central = []
  let offset = 0
  const { time, date } = dosDateTime(stamp)

  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8')
    const raw = entry.data
    const deflated = deflateRawSync(raw, { level: 9 })
    const stored = deflated.length >= raw.length
    const body = stored ? raw : deflated
    const crc = crc32(raw)

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6) // UTF-8 names: the docs contain non-ASCII text
    local.writeUInt16LE(stored ? 0 : 8, 8)
    local.writeUInt16LE(time, 10)
    local.writeUInt16LE(date, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(body.length, 18)
    local.writeUInt32LE(raw.length, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)
    parts.push(local, name, body)

    const record = Buffer.alloc(46)
    record.writeUInt32LE(0x02014b50, 0)
    record.writeUInt16LE((3 << 8) | 20, 4) // made by unix, format 2.0
    record.writeUInt16LE(20, 6)            // version needed to extract
    record.writeUInt16LE(0x0800, 8)        // flags: UTF-8 names
    record.writeUInt16LE(stored ? 0 : 8, 10)
    record.writeUInt16LE(time, 12)
    record.writeUInt16LE(date, 14)
    record.writeUInt32LE(crc, 16)
    record.writeUInt32LE(body.length, 20)
    record.writeUInt32LE(raw.length, 24)
    record.writeUInt16LE(name.length, 28)
    record.writeUInt16LE(0, 30)
    record.writeUInt16LE(0, 32)
    record.writeUInt16LE(0, 34)
    record.writeUInt16LE(0, 36)
    record.writeUInt32LE((entry.mode & 0xFFF) << 16, 38)
    record.writeUInt32LE(offset, 42)
    central.push(record, name)

    offset += local.length + name.length + body.length
  }

  if (entries.length > 0xFFFF) throw new Error('too many entries for a zip32 archive: ' + entries.length)
  const centralBuf = Buffer.concat(central)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)

  writeFileSync(file, Buffer.concat([...parts, centralBuf, eocd]))
}

/**
 * Read the archive back: central directory count, local-header magic, sizes, and the CRC of the real bytes.
 * That is how the build can call the zip valid without depending on an unzip binary being installed.
 */
function verifyZip (file, entries) {
  const buffer = readFileSync(file)
  const eocdOffset = buffer.length - 22
  if (buffer.readUInt32LE(eocdOffset) !== 0x06054b50) throw new Error('no end-of-central-directory record')
  const count = buffer.readUInt16LE(eocdOffset + 10)
  if (count !== entries.length) throw new Error(`central directory holds ${count} entries, expected ${entries.length}`)

  let cursor = buffer.readUInt32LE(eocdOffset + 16)
  for (let i = 0; i < count; i += 1) {
    if (buffer.readUInt32LE(cursor) !== 0x02014b50) throw new Error(`central entry ${i} has a bad signature`)
    const method = buffer.readUInt16LE(cursor + 10)
    const crc = buffer.readUInt32LE(cursor + 16)
    const compressedSize = buffer.readUInt32LE(cursor + 20)
    const uncompressedSize = buffer.readUInt32LE(cursor + 24)
    const nameLen = buffer.readUInt16LE(cursor + 28)
    const localOffset = buffer.readUInt32LE(cursor + 42)
    const name = buffer.toString('utf8', cursor + 46, cursor + 46 + nameLen)
    cursor += 46 + nameLen

    if (buffer.readUInt32LE(localOffset) !== 0x04034b50) throw new Error(`${name}: local header missing`)
    const dataStart = localOffset + 30 + buffer.readUInt16LE(localOffset + 26) + buffer.readUInt16LE(localOffset + 28)
    if (dataStart + compressedSize > buffer.length) throw new Error(`${name}: data runs past the end of the archive`)
    const stored = buffer.subarray(dataStart, dataStart + compressedSize)
    // inflateRaw, not inflate: the entries hold raw deflate streams with no zlib header.
    let raw
    try {
      raw = method === 0 ? stored : inflateRawSync(stored)
    } catch (error) {
      throw new Error(`${name}: decode failed (${error.code}, method=${method}, compressed=${compressedSize}, uncompressed=${uncompressedSize})`)
    }
    if (raw.length !== uncompressedSize) throw new Error(`${name}: size mismatch ${raw.length} != ${uncompressedSize}`)
    if (crc32(raw) !== crc) throw new Error(`${name}: CRC mismatch`)
  }
}

const digestSums = []

// Reproducible-build stamp: SOURCE_DATE_EPOCH is the conventional knob, --stamp <ISO or epoch> the local one.
const stampFlag = process.argv.indexOf('--stamp')
const stampGiven = stampFlag >= 0 ? process.argv[stampFlag + 1] : undefined
const stampEpoch = stampGiven ?? process.env.SOURCE_DATE_EPOCH
const BUILD_STAMP = stampEpoch ? new Date(/^\d+$/.test(String(stampEpoch)) ? Number(stampEpoch) * 1000 : stampEpoch) : new Date()
if (Number.isNaN(BUILD_STAMP.getTime())) {
  console.error('--stamp / SOURCE_DATE_EPOCH is not a readable date: ' + stampEpoch)
  process.exit(1)
}

function buildPackage ({ file, entries, required, forbiddenExtra = [], maxBytes = 4 * 1024 * 1024, maxFiles = 400 }) {
  const names = entries.map(entry => entry.name)
  const problems = []

  for (const [pattern, reason] of [...FORBIDDEN, ...forbiddenExtra]) {
    const hits = names.filter(name => pattern.test(name))
    if (hits.length) problems.push(`forbidden (${reason}): ${hits.slice(0, 8).join(', ')}${hits.length > 8 ? ` +${hits.length - 8} more` : ''}`)
  }
  for (const need of required) if (!names.includes(need)) problems.push(`missing required entry: ${need}`)

  // Size is a symptom, so check it directly: a package that suddenly weighs megabytes means a runtime
  // directory (a QQ client, a gateway install, a model file) got swept into a release. The name filters are
  // a list and lists go stale; this one does not.
  const totalPayload = entries.reduce((sum, entry) => sum + entry.data.length, 0)
  if (entries.length > maxFiles) problems.push(`too many files: ${entries.length} > ${maxFiles} - a runtime directory is being packaged`)
  if (totalPayload > maxBytes) problems.push(`too much payload: ${totalPayload} bytes > ${maxBytes} - this project ships source and checksums, not binaries`)

  if (problems.length) {
    rmSync(file, { force: true })
    for (const problem of problems) console.error('ASSERT FAIL ' + problem)
    console.error(`refusing to publish ${path.basename(file)}: ${problems.length} assertion(s) failed`)
    process.exitCode = 1
    return
  }

  writeZip(file, entries, BUILD_STAMP)
  verifyZip(file, entries)

  const bytes = statSync(file).size
  const payload = entries.reduce((sum, entry) => sum + entry.data.length, 0)
  const digest = createHash('sha256').update(readFileSync(file)).digest('hex')
  console.log(`${path.basename(file)}  ${entries.length} files  ${bytes} bytes  (uncompressed ${payload})`)
  console.log(`  sha256 ${digest}`)
  console.log(`  path   ${file}`)
  digestSums.push(`${digest}  ${path.basename(file)}`)
}

// ---------------------------------------------------------------------------
// build
// ---------------------------------------------------------------------------

const files = trackedFiles() ?? walk()
const kept = files.filter(rel => !isExcluded(rel))
const dropped = files.filter(rel => !kept.includes(rel))
const read = rel => ({ name: rel, data: readFileSync(path.join(ROOT, rel)), mode: 0o644 })

const liteGenerated = GENERATED_LITE
  .filter(([name]) => !kept.includes(name))
  // .gitattributes pins PowerShell scripts to CRLF; match that for the generated installer too.
  .map(([name, text, mode]) => ({ name, mode, data: Buffer.from(name.endsWith('.ps1') ? text.replace(/\r?\n/g, '\r\n') : text, 'utf8') }))
const liteEntries = [...liteFiles(kept).map(read), ...liteGenerated].sort(byName)
const fullEntries = kept.map(read).sort(byName)

if (!existsSync(DIST)) mkdirSync(DIST, { recursive: true })
console.log(`qq-bridge-toolkit ${VERSION}`)
console.log(`entry timestamps ${BUILD_STAMP.toISOString()}${stampEpoch ? ' (pinned)' : ' (now; set SOURCE_DATE_EPOCH or --stamp for a reproducible hash)'}`)
console.log(`scanned ${files.length} files under ${path.relative(process.cwd(), ROOT) || '.'}, kept ${kept.length}`)
if (dropped.length) console.log(`excluded: ${dropped.join(', ')}`)
const shadowed = GENERATED_NAMES.filter(name => kept.includes(name))
if (shadowed.length) console.log(`lite takes these from the tree instead of generating them: ${shadowed.join(', ')}`)

buildPackage({
  file: path.join(DIST, `${PREFIX}-${VERSION}-lite.zip`),
  entries: liteEntries,
  required: REQUIRED_LITE,
  // The lite package is for someone who wants to run the relay: the Harness bundles, the test harnesses
  // and the bridge-route simulator would only mislead them about what is installed.
  forbiddenExtra: [
    [/(^|\/)(tests|\.bridge-test|dsh-onebot-bridge|dsh-bilibili-toolkit|dsh-code-toolkit)\//, 'source-route content in the lite package'],
    [/qq_simulator\.mjs$/, 'bridge-route simulator in the lite package'],
    [/^qq-bot\/(media|stickers)\//, 'private image library in the lite package'],
    [/^scripts\/(build-release|push-github)\.\w+$/, 'maintainer-only script in the lite package'],
  ],
})

const easyGenerated = GENERATED_LITE
  .filter(([name]) => !kept.includes(name))
  .map(([name, text, mode]) => ({ name, mode, data: Buffer.from(name.endsWith('.ps1') ? text.replace(/\r?\n/g, '\r\n') : text, 'utf8') }))
  // The 懒人包 swaps the English first-read document for a Chinese one. Everything else is byte-identical to
  // lite, so the two packages cannot drift apart in behaviour.
  .map(entry => entry.name === 'SETUP.md' ? { ...entry, data: Buffer.from(EASY_SETUP_MD, 'utf8') } : entry)

buildPackage({
  file: path.join(DIST, `${PREFIX}-${VERSION}-easy.zip`),
  entries: [...liteFiles(kept).map(read), ...easyGenerated].sort(byName),
  required: REQUIRED_EASY,
  forbiddenExtra: [
    [/(^|\/)(tests|\.bridge-test|dsh-onebot-bridge|dsh-bilibili-toolkit|dsh-code-toolkit)\//, 'source-route content in the easy package'],
    [/qq_simulator\.mjs$/, 'bridge-route simulator in the easy package'],
    [/^qq-bot\/(media|stickers)\//, 'private image library in the easy package'],
    [/^scripts\/(build-release|push-github)\.\w+$/, 'maintainer-only script in the easy package'],
  ],
})

buildPackage({
  file: path.join(DIST, `${PREFIX}-${VERSION}-full.zip`),
  entries: fullEntries,
  required: REQUIRED_FULL,
})

if (process.exitCode) process.exit(1)
writeFileSync(path.join(DIST, 'SHA256SUMS.txt'), digestSums.join('\n') + '\n', 'utf8')
console.log(`\nwrote ${path.join(DIST, 'SHA256SUMS.txt')} for ${digestSums.length} archive(s)`)
