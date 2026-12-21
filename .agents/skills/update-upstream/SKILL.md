---
name: update-upstream
description: Bump pi itself (packages/pi.nix), the third-party pi packages (package.json / package-lock.json, incl. GitHub-pinned ones), and the nix-claude-code flake input (Claude Code) in pi-shop to their latest upstream releases, then verify and commit. Use when asked to "update pi", "update extensions", "bump upstream packages", or similar in this repo.
---

# Update upstream pi + third-party packages + Claude Code

Work from the pi-shop checkout root. `npm` and `jq` are not on PATH; use
`nix shell nixpkgs#nodejs` / `nix shell nixpkgs#jq`. Nix only sees
git-tracked files, so `git add -A` before every `nix build`/`nix flake check`.

## 1. Survey what's outdated

```sh
nix shell nixpkgs#nodejs -c sh -c 'for p in $(node -p "Object.keys(require(\"./package.json\").dependencies).join(\" \")") @earendil-works/pi-coding-agent; do echo "$p: $(npm view $p version)"; done'
gh release list -R earendil-works/pi -L 5
```

Compare with `package.json` and `version` in `packages/pi.nix`. The
`npm view` result for a git-pinned dependency (a `github:` spec in
`package.json`) belongs to an unrelated registry package — ignore it; check
the repo's commits instead: `gh api repos/<owner>/<repo>/commits?per_page=5
--jq '.[] | .sha+" "+.commit.committer.date+" "+(.commit.message|split("\n")[0])'`.
A `file:` dependency (`file:pi-claude-cli`) is maintained in this repo and
has no upstream to bump; `update` only re-locks its dependencies.

## 2. Registry packages

```sh
nix run .#update            # all registry deps to latest (git pins untouched)
```

## 3. Git-pinned packages

`update` skips them. Re-add each at the new commit (full 40-char SHA):

```sh
nix run .#add -- 'git+https://github.com/<owner>/<repo>.git#<sha>'
```

## 4. Build the packages and recheck the patches

```sh
git add -A && nix build .#pi-packages --no-link -L
```

`packages/pi-packages.nix` `postInstall` patches upstream files with
`substituteInPlace --replace-fail` (e.g. pi-herdr-agents' `/bin/bash` and
`terminal.keep` fixes). A failure there means upstream changed those lines:
read the new code, decide whether the fix is still needed (upstream may have
fixed it) and re-target or drop it. Even when the build passes, confirm the
patched file is still the one that runs — read the package's CHANGELOG for
the bumped range and grep for importers of the patched file (e.g.
pi-herdr-agents 3.12 moved its engine to `@nubl/maestro`, yet the extension
still imports the in-package Herdr Core provider). Also skim the CHANGELOG
for breaking API changes that `pstack/ADAPTATIONS.md` relies on
(pi-herdr-agents' `subagent` tool shape, the
`pi-herdr-subagents:roles:discover:v1` event).

## 5. Bump pi (`packages/pi.nix`)

1. Set `version`.
2. Prefetch the two fixed hashes:
   ```sh
   v=X.Y.Z
   nix hash convert --hash-algo sha256 --to sri $(nix-prefetch-url --unpack https://github.com/earendil-works/pi/archive/refs/tags/v$v.tar.gz)   # src.hash
   nix hash convert --hash-algo sha256 --to sri $(nix-prefetch-url https://registry.npmjs.org/@earendil-works/pi-ai/-/pi-ai-$v.tgz)               # modelData.hash
   ```
3. Set `npmDepsHash` to `sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=`,
   `git add -A && nix build .#pi --no-link`, and copy the `got:` hash in.
4. Check the recipe still matches upstream's layout at the new tag:
   - workspace list: `gh api 'repos/earendil-works/pi/contents/packages?ref=v$v' --jq '.[].name'`
     vs. the `for ws in ...` loop in `postInstall` (runtime packages only;
     `coding-agent`, `evals` are not copied).
   - `build:offline` still exists in the root `package.json`.
   - the pi-ai tarball still ships `package/dist/providers/data/`
     (`--strip-components=4` in `preConfigure`).
5. Build to a link and smoke-test:
   ```sh
   git add -A && nix build .#pi -o /tmp/pi-result
   /tmp/pi-result/bin/pi --version
   HOME=$(mktemp -d) /tmp/pi-result/bin/pi --help >/dev/null && echo ok
   ```
   `postInstall` deletes dangling links silently, so verify every
   `@earendil-works/*` runtime dependency still resolves:
   ```sh
   cd /tmp/pi-result/lib/node_modules/pi-monorepo && nix shell nixpkgs#jq -c sh -c \
     'for f in package.json node_modules/@earendil-works/*/package.json; do jq -r "(.dependencies // {}) | keys[]" $f; done' \
     | grep earendil | sort -u | while read p; do [ -e node_modules/$p ] || echo "MISSING $p"; done
   ```
   A missing one is a new workspace package: add it to the `for ws` loop.
   Remove `/tmp/pi-result` afterwards.

## 6. Bump Claude Code (`nix-claude-code` flake input)

The pi-claude-cli provider drives the `claude` binary from this input.

```sh
old=$(nix eval --raw --inputs-from . 'nix-claude-code#default.version')
nix flake update nix-claude-code
git add -A
new=$(nix eval --raw --inputs-from . 'nix-claude-code#default.version')
echo "$old -> $new"
nix build --inputs-from . 'nix-claude-code#default' -o /tmp/cc-result && /tmp/cc-result/bin/claude --version; rm -f /tmp/cc-result
```

Skip the commit if the lock didn't change.

When Claude Code or pi changed version, run the `pi-claude-cli-maintenance`
skill: new versions of either are what break the provider.

## 7. Verify and commit

```sh
git add -A && nix fmt -- --ci && nix flake check
```

Fix anything that fails. Commit pi, the packages, and Claude Code separately, e.g.
`pi: 1.5.2 -> 1.9.0`, `pi packages: pi-herdr-agents 3.12.1, pi-web-access
0.48.0`, and
`nix-claude-code: bump to c0539e7 (claude-code 2.1.322 -> 2.1.351)`. Update version mentions in `README.md` only
where they describe current behavior.

## Report

A before/after table per package (including Claude Code), anything not on
its latest version and why, and any patch or adaptation you changed. Don't push or rebuild NixOS unless asked;
consumers pick the change up by updating their pi-shop flake input.
