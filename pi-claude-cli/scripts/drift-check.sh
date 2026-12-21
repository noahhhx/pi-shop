#!/usr/bin/env bash
# Check this provider against the installed Claude Code and pi: the offline
# gate (`vp run ready`), the CLI's in-band MCP protocol (no tokens), the live
# scenarios (a few tiny haiku calls on the subscription), and prompt-cache
# use over the user's recent real sessions. Needs node and pnpm on PATH:
#
#   nix shell nixpkgs#nodejs nixpkgs#pnpm -c pi-claude-cli/scripts/drift-check.sh [--offline]
set -euo pipefail
cd "$(dirname "$0")/.."

# Before node_modules/.bin joins PATH: that pi is the devDependency.
shipped=$(pi --version | head -1)
pinned=$(node -p 'require("./package.json").devDependencies["@earendil-works/pi-coding-agent"]')
echo "== claude $(claude --version | head -1); pi $shipped (devDependencies pin $pinned)"
[ "$shipped" = "$pinned" ] || echo "   pi drift: bump the pi devDependencies to $shipped"
grep -h '^export const MIN_[A-Z_]*_VERSION' src/cli-requirements.ts
export PATH="$PWD/node_modules/.bin:$PATH"

echo "== offline gate"
pnpm install --frozen-lockfile --silent
vp run ready

[ "${1-}" = --offline ] && exit 0

echo "== in-band MCP probe: expect status connected, and each tools/list after list_changed to show the new tools"
node scripts/spikes/inband-mcp.ts probe

echo "== live scenarios"
node scripts/scenarios.ts --live live live-structured-import live-parallel-tools live-tools-change

echo "== prompt cache over recent sessions"
node scripts/trace.ts cache
