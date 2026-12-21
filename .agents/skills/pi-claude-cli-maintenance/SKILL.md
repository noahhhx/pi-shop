---
name: pi-claude-cli-maintenance
description: Keep the in-repo pi-claude-cli provider working as Claude Code and pi change. Use after bumping nix-claude-code or pi, when the provider misbehaves (errors, missing models, prompt-cache misses, hung tool calls), or when asked to "maintain", "check", or "update" pi-claude-cli.
---

# pi-claude-cli maintenance

`pi-claude-cli/` drives the `claude` binary over its stream-json and in-band
MCP control protocol, an interface Claude Code does not keep stable. Since
the Effect rewrite (October 2026), most upstream fixes named the Claude Code
version that changed behavior: the model list moved between versions
(2.1.292/2.1.293, 2.1.326), held messages and session-context layout
changed (2.1.299, 2.1.312), Unicode escapes in tool records were decoded
differently (2.1.312), and a new "silent turn" reminder broke the prompt
cache (2.1.332). The rest followed pi releases (0.84, 1.x `refreshModels`,
1.2.0). Maintenance is finding such drift and adapting to it.

Read `pi-claude-cli/AGENTS.md` first. It holds the architecture,
invariants, commands, and the trace workflow this skill relies on.

## 1. Run the drift check

From the pi-shop root:

```sh
nix shell nixpkgs#nodejs nixpkgs#pnpm -c pi-claude-cli/scripts/drift-check.sh
```

It prints the installed `claude` and `pi` versions, the pi version the
devDependencies pin (with a warning when it differs from the installed one),
and the CLI version floors, then runs the offline gate (`vp run ready`), the no-token in-band MCP probe,
the four live scenarios (tiny haiku calls on the subscription) and
`trace cache` over the user's recent sessions. `--offline` stops after the
gate.

Read the output for:

- **Gate failures.** The stub (`tests/e2e/claude-stub.cjs`) imitates the CLI,
  so a failure here is a provider or pi change, not Claude Code drift. Rerun a
  failed stub scenario alone (`node scripts/scenarios.ts <name>`) before
  chasing it: `tool-abandoned` has flaked about 1 run in 6 since upstream.
- **The probe.** The server must report `status: connected`, and each
  `tools/list` after a `list_changed` must show the new tool set.
- **`pi drift`.** See the pi release notes in step 2.
- **Live scenario failures.** These are the real CLI and are the usual
  sign of drift.
- **`trace cache`.** Compare the read-from-cache share and the miss list with
  the baseline in the body of the last `pi-claude-cli:` maintenance commit
  (`git log --grep '^pi-claude-cli:' -1`). The first baseline, on 2.1.351, was
  94.7% over 797 requests, with 4 `within` misses where `changed` is `tools` and
  4 `across` misses where it is `system`. The `tools` misses come from pi
  changing its active tools mid-session, and are expected. A lower share, or new
  `system`/message misses on a new CLI version, means the CLI changed the request
  layout (see `src/relay-rewrite.ts`). Misses after the cache's one-hour
  lifetime appear only with `--expired`.

All green is the common case: report the versions and the cache share,
and stop.

## 2. Find what changed

Read the changelog entries between the version at the last maintenance commit
(or `MIN_SUPPORTED_CLI_VERSION`, the first time) and the installed one. The
changelog is newest first, so the newer version goes first in the range. Look for stream-json, `--input-format`,
control requests, MCP, `--system-prompt-file`, tool results, models, effort or
thinking flags:

```sh
gh api -H "Accept: application/vnd.github.raw" repos/anthropics/claude-code/contents/CHANGELOG.md \
  | sed -n '/^## 2\.1\.351$/,/^## 2\.1\.332$/p'   # installed, then last checked
```

Upstream found most drift on the wire, not in the changelog. The tools below
run in `pi-claude-cli/`, in a shell with its toolchain:

```sh
cd pi-claude-cli && nix shell nixpkgs#nodejs nixpkgs#pnpm -c bash
export PATH="$PWD/node_modules/.bin:$PATH"   # vp; after drift-check.sh installed it
```


- `node scripts/spikes/inband-mcp.ts <mode>`: plays the MCP server by hand
  against the real CLI. `--claude <path>` runs an older binary for an A/B:
  build one with `nix build github:ryoppippi/nix-claude-code/<rev> -o /tmp/old-claude`,
  where `<rev>` is the older `nix-claude-code` rev in the bump commit
(`git log -p -1 --grep nix-claude-code -- flake.lock`).
- `PI_CLAUDE_CLI_TRACE_WIRE=1` (or `=raw`, which records content; protocol
  debugging only) with `vp run trace -- run -- <command>` and
  `vp run trace -- tree --run`.
- `PI_CLAUDE_CLI_RELAY=shadow` and `vp run trace -- cache` for prompt-cache
  layout questions.

For a pi release (or a `pi drift` warning), read its changelog (`gh release view -R earendil-works/pi <tag>`)
for provider, auth-hook, model-registry and message-type changes. Then bump the
`@earendil-works/pi-ai` and `@earendil-works/pi-coding-agent` devDependencies
to the shipped version (`version` in `packages/pi.nix`) with
`pnpm add -D --save-exact` and rerun the gate. `vp check` surfaces type drift.

## 3. Fix it the way upstream did

- Reproduce in the stub first. Teach `claude-stub.cjs` the new CLI behavior and
  add or change a scenario in `scripts/scenarios.ts`, then fix the provider
  until it passes. Prefer a trace assertion over a new unit test (AGENTS.md,
  "Traces are the feedback loop").
- Stay compatible with the floors in `src/cli-requirements.ts`. Branch on the
  CLI version only where the behaviors truly differ, and raise a floor only
  when a fix needs a newer CLI, with a comment naming the version that
  introduced the behavior.
- Fail closed: anything a rewrite does not recognize goes through unchanged.
- Keep `AGENTS.md`, `README.md` and `docs/` true to the new behavior.
- Run `vp run ready` and the drift check again. Then build and load the
  packaged copy the way users get it. The gate's e2e ran the pinned pi; this
  runs the shipped one. The flake sees only files git tracks, so stage first:

  ```sh
  git add -A && nix build .#pi-packages -o /tmp/pp-result \
    && (cd /tmp && pi -ne -e /tmp/pp-result/node_modules/@saccolabs/pi-claude-cli \
         --model pi-claude-cli/claude-haiku-5-5 -nt -p "Reply with exactly: OK")
  rm -f /tmp/pp-result
  ```

- If `pi-claude-cli/package.json` dependencies changed, re-lock from the root
  with `nix run .#update -- @saccolabs/pi-claude-cli`.

## 4. Commit

Commit with the `pi-claude-cli:` prefix. As upstream did, name the Claude
Code (or pi) version and the evidence in the body, and end it with the new
baseline: the versions checked and the `trace cache` summary line. Commit
that even when no drift was found, as an empty commit
(`git commit --allow-empty`), so the next run has a baseline. For example: "Claude
Code 2.1.332 adds ... to every silent turn; read off the wire with
PI_CLAUDE_CLI_TRACE_WIRE=raw." Run `nix fmt -- --ci && nix flake check`
before committing. Don't push or rebuild NixOS unless asked.

## Report

The `claude` and `pi` versions checked, the gate, probe and live results, the
cache share, each drift found with its fix and evidence, and anything left
unfixed.
