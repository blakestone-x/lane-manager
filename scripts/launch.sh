#!/usr/bin/env bash
# Lane Manager launcher for macOS/Linux.
# No API key needed: lanes authenticate through your Claude Code login
# (or ANTHROPIC_API_KEY if that's how your Claude Code is set up).
set -e

# Build in the package, but resolve relative lane paths from the caller.
root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
if [ ! -f "$root/dist/index.js" ]; then
  (
    cd "$root"
    npm install --silent
    npm run build --silent
  )
fi

exec node "$root/dist/index.js" "$@"
