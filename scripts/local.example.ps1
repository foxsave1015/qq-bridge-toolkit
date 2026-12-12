# Copy this file to scripts/local.ps1 (same directory) and adjust. local.ps1 is gitignored, so per-machine
# paths never enter the repository. Anything set here is inherited by every script in this folder.

# Where Node.js >= 22.13 lives on this machine. Only needed when node is not on PATH.
$env:NODE_BIN = 'C:\Program Files\nodejs\node.exe'

# Optional: where the Harness profile keeps its .env, if it is not ~/.dsh
# $env:DSH_HOME = 'C:\Users\you\.dsh'
