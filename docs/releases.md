# Release packages

`node scripts/build-release.mjs` produces two archives in `dist/`, from the working tree, with no
dependencies and no network access:

```
qq-bridge-toolkit-<version>-lite.zip
qq-bridge-toolkit-<version>-full.zip
SHA256SUMS.txt
```

`<version>` comes from `package.json`; the archive prefix is the public repository name. Bump the version
in `package.json` and `CHANGELOG.md` together, then rebuild - the script refuses to produce a package whose
required files are missing, so a half-renamed tree fails loudly.

## The difference between the two

| | lite | full |
|---|---|---|
| Audience | someone who just wants QQ <-> their model endpoint running | someone reading or changing the source |
| `qq-bot/` relay (`qq_relay.mjs`, `llm.mjs`, `outbound.mjs`, `relay.config.example.json`) | yes | yes |
| `scripts/` gateway install, stack control, token wiring, gateway probe | yes | yes |
| `scripts/build-release.mjs`, `scripts/push-github.ps1` (maintainer-only) | no | yes |
| `docs/qq-setup.md`, `docs/findings.md`, `docs/releases.md` | yes | yes |
| `README.md`, `README.zh-CN.md`, `LICENSE`, `CHANGELOG.md` | yes | yes |
| `SETUP.md`, `setup.ps1`, `setup.sh`, `scripts/setup-config.mjs`, `.env.example` | yes (generated) | no |
| `tests/`, `.bridge-test/` (harnesses) | no | yes |
| `dsh-onebot-bridge/`, `dsh-bilibili-toolkit/`, `dsh-code-toolkit/` (Harness bundles) | no | yes |
| `.github/` CI, `Dockerfile`, `docker-compose.example.yml`, `package.json` | no | yes |
| `qq-bot/qq_simulator.mjs` | no - it belongs to the Harness bridge route | yes |

The generated files exist only inside the lite archive; they are not committed, so they cannot drift from
this script. If the repository itself already carries one of those names (`.env.example` today), that copy
wins and the generated text is skipped - the build prints which. `setup.ps1` is written with CRLF to match
`.gitattributes`.

`setup.ps1` (Windows) and `setup.sh` (Linux/macOS) check Node >= 22.13, create
`qq-bot/relay.config.json` from the example through `scripts/setup-config.mjs`, install the gateway on
Windows, and start the relay in the foreground. Both run interactively with no arguments - Enter accepts the
default shown in brackets - and both accept `--yes` plus `--model`, `--base-url`, `--port`, `--onebot-url`
for an unattended run. The gateway step in `setup.sh` prints guidance instead of running
`scripts/install-llbot.ps1`: that installer is PowerShell and has only ever been executed on Windows.

## What never goes into a package

The same table both filters the file list and asserts against the result, so a rule that stops matching
fails the build instead of quietly leaking:

- `vendor/` - the downloaded gateway, ~77 MB of third-party GPL-2.0 bytes. Redistribution from this
  repository is not our call to make; `scripts/install-llbot.ps1` re-downloads it and checks the digest
  GitHub reports for that asset.
- `node_modules/` at any depth, and `.git/`.
- `dist/` itself, so a rebuild cannot nest.
- `qq-bot/relay.config.json` - the live config (endpoint, `allowFrom`). Only
  `relay.config.example.json` ships.
- any `.env` file, including the `$DSH_HOME/.env` copy path; `.env.example` is the shipped template.
- `qq-bot/sessions/` - the chat transcripts, one file per conversation.
- `docs/handoff.md` - the operator log for one specific machine, full of local paths, ports and usernames.
- `scripts/local.ps1` - a machine's `NODE_BIN`; `scripts/local.example.ps1` ships instead.
- captured output (`*.out`, `*.err`, `*.log`), backups (`*.bak*`), editor scratch, OS junk, and
  `qq-bot-workspace/` contents (its `.gitkeep` stays).

After writing, each archive is read back: the central directory count, every local header signature, and a
CRC check on the actual bytes. Then the required-file list is checked. A missing required file or a surviving
forbidden name removes the archive and exits non-zero.

## Verifying a download

`dist/SHA256SUMS.txt` holds one `<sha256>  <filename>` line per archive. GitHub's API also reports a SHA-256
`digest` for every release asset - the same field `scripts/install-llbot.ps1` checks - so you can compare all
three.

ZIP entries carry a timestamp, so two builds of one tree hash differently unless the stamp is pinned. For a
release, build with `SOURCE_DATE_EPOCH` (or `--stamp <ISO date>`) so anyone can rebuild the archive and get
the published digest byte for byte:

```sh
SOURCE_DATE_EPOCH=$(date -u -d 2026-12-12T00:00:00Z +%s) node scripts/build-release.mjs   # Linux
node scripts/build-release.mjs --stamp 2026-12-12T00:00:00Z                              # any shell
```

```sh
# Linux
sha256sum -c SHA256SUMS.txt
# macOS
shasum -a 256 -c SHA256SUMS.txt
# Windows PowerShell
Get-FileHash .\qq-bridge-toolkit-1.2.1-lite.zip -Algorithm SHA256
# Windows, any shell
certutil -hashfile qq-bridge-toolkit-1.2.1-lite.zip SHA256
```

If a checksum does not match, do not "try the other zip": delete it and re-fetch from the release page. The
same integrity question applies to the gateway binary, and that one is answered by
`scripts/install-llbot.ps1` against GitHub's reported digest - which proves the bytes match what GitHub
serves, not that the author signed them.

## Upgrading

1. Read `CHANGELOG.md` for the version you are moving to; behaviour changes that matter to an operator are
   listed under `Fixed` / `Changed`.
2. Extract the new archive into a **new** directory. Keep your old one until you have confirmed the relay
   answers.
3. Copy forward only your local state: `qq-bot/relay.config.json`, `qq-bot/sessions/`, and any
   `qq-bot/stickers/`, `qq-bot/media/` library. The packages deliberately contain none of them.
4. `node qq-bot/qq_relay.mjs --check` in the new directory: it prints the resolved config with secrets
   masked, no network calls. Compare the endpoint, `allowFrom` and port with the old run.
5. Re-point the gateway only if the relay's `listenPort` or `inboundPath` changed:
   `node scripts/set-ob11-token.mjs --show` (masked preview), then without `--show`, then restart the
   gateway.
6. `node tests/relay_test.mjs` if you installed the full package - it is offline by default and proves the
   guards and the round-trip wiring against a scripted model server.
7. Delete or stop the old relay before starting the new one on the same port; two relays on 3200 means one
   of them is silently failing to bind.

Lite users: the lite package has no test suites, so step 6 does not apply; use `--check` and
`node tests/relay_handshake.mjs` equivalents from the full package only if you switch to source.

## Publishing (maintainer note)

Tag first, build from the tagged tree, then attach both archives plus `SHA256SUMS.txt` to the GitHub
release. The CI workflow runs `node scripts/build-release.mjs` and unpacks both archives on Ubuntu and
Windows, so an archive that no tool can read fails there rather than on a user's machine. The workflow does
not upload anything; publishing stays a human step with a tag you can roll back.
