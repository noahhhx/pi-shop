#!/usr/bin/env node
// Manage the third-party pi packages this repo bundles. They are npm
// dependencies of the root package.json, pinned in package-lock.json, and
// loaded through node_modules/ paths in its "pi" manifest (pi's documented
// way to bundle other pi packages); nix builds node_modules straight from
// the lockfile. This keeps all of that in sync:
//
//   nix run .#add -- <npm-spec>...   # e.g. @ff-labs/pi-fff
//   nix run .#add -- 'git+https://github.com/<owner>/<repo>.git#<commit>'
//   nix run .#update [-- <name>...]  # every package when none given
//   nix run .#remove -- <name>...
//
// (or `node scripts/pkg.mjs add|update|remove|sync ...` with node on PATH).
// Only package.json and package-lock.json change; nothing is installed.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const npm = (args, opts = {}) =>
  execFileSync("npm", args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], ...opts });
const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));

if (!existsSync("package.json") || readJson("package.json").name !== "pi-shop") {
  console.error("run this from the root of the pi-shop checkout");
  process.exit(1);
}

// "@scope/name@1.2.3" -> "@scope/name"
const nameOf = (spec) => spec.replace(/^(@?[^@]+).*$/, "$1");

// A dependency pinned to a git commit (lockfile "resolved" is a git URL)
// rather than a registry version. Its npm name can belong to an unrelated
// registry package, so it is never looked up or bumped by name.
const gitPin = (entry) => (entry.resolved?.startsWith("git+") ? entry.resolved : null);

// A package kept in this repo (lockfile "resolved" is file:<dir>, e.g.
// pi-claude-cli): its directory. Like a git pin, it is never bumped by name.
const localDir = (entry) => (entry.resolved?.startsWith("file:") ? entry.resolved.slice("file:".length) : null);

// The "pi" manifest of a git pin, read from its package.json at the pinned
// commit. Only GitHub is supported.
async function gitManifest(resolved) {
  const m = resolved.match(/^git\+(?:https|ssh):\/\/(?:git@)?github\.com\/([^/]+)\/(.+?)(?:\.git)?#([0-9a-f]{40})$/);
  if (!m) throw new Error(`unsupported git dependency: ${resolved}`);
  const [, owner, repo, rev] = m;
  const res = await fetch(`https://raw.githubusercontent.com/${owner}/${repo}/${rev}/package.json`);
  if (!res.ok) throw new Error(`${resolved}: package.json: HTTP ${res.status}`);
  return (await res.json()).pi ?? null;
}

// The node_modules/ paths pi should load from an installed package: its own
// "pi" manifest when it has one, otherwise pi's convention directories.
async function resources(name, entry) {
  const base = `node_modules/${name}`;
  const pin = gitPin(entry);
  const dir = localDir(entry);
  let manifest;
  if (dir) {
    manifest = readJson(`${dir}/package.json`).pi;
    if (!manifest) throw new Error(`${name}: local packages need a "pi" manifest`);
  } else if (pin) {
    manifest = await gitManifest(pin);
    if (!manifest) throw new Error(`${name}: git dependencies need a "pi" manifest`);
  } else {
    const view = npm(["view", `${name}@${entry.version}`, "pi", "--json"]).trim();
    manifest = view ? JSON.parse(view) : null;
  }
  const res = { extensions: [], skills: [] };

  if (manifest) {
    // pi resolves the package's own extension list from its package.json.
    if (manifest.extensions?.length) res.extensions.push(base);
    for (const p of manifest.skills ?? []) {
      res.skills.push(`${base}/${p.replace(/^\.\//, "").replace(/\/$/, "")}`);
    }
    for (const type of ["prompts", "themes"]) {
      if (manifest[type]?.length) console.warn(`${name}: ${type} are not wired up by pi-shop yet`);
    }
  } else {
    const [{ files }] = JSON.parse(npm(["pack", `${name}@${entry.version}`, "--dry-run", "--json"]));
    const paths = files.map((f) => f.path);
    if (paths.includes("index.ts") || paths.includes("index.js")) res.extensions.push(base);
    else if (paths.some((p) => p.startsWith("extensions/"))) res.extensions.push(`${base}/extensions`);
    if (paths.some((p) => p.startsWith("skills/"))) res.skills.push(`${base}/skills`);
  }

  if (!res.extensions.length && !res.skills.length) {
    console.warn(`${name}: no pi extensions or skills found`);
  }
  return res;
}

// Rebuild the node_modules/ entries of the pi manifest and the
// bundleDependencies list from the dependencies npm resolved; first-party
// entries (extensions, skills) stay first and untouched.
async function sync() {
  const pkg = readJson("package.json");
  const lock = readJson("package-lock.json");
  const deps = Object.keys(pkg.dependencies ?? {}).sort();

  // npm records GitHub pins as git+ssh, which nix (importNpmLock's fetchGit)
  // can only fetch with SSH keys; https fetches the same commit anonymously.
  for (const entry of Object.values(lock.packages)) {
    entry.resolved &&= entry.resolved.replace(/^git\+ssh:\/\/git@github\.com\//, "git+https://github.com/");
  }
  writeFileSync("package-lock.json", `${JSON.stringify(lock, null, 2)}\n`);

  pkg.pi ??= {};
  for (const type of ["extensions", "skills"]) {
    pkg.pi[type] = (pkg.pi[type] ?? []).filter((e) => !e.startsWith("node_modules/"));
  }
  for (const name of deps) {
    const entry = lock.packages[`node_modules/${name}`];
    const res = await resources(name, entry);
    for (const type of ["extensions", "skills"]) pkg.pi[type].push(...res[type]);
    console.log(`${name}@${gitPin(entry) ?? (localDir(entry) ? entry.resolved : entry.version)}: ${[...res.extensions, ...res.skills].join(", ") || "-"}`);
  }
  if (deps.length) pkg.bundleDependencies = deps;
  else delete pkg.bundleDependencies;
  delete pkg.bundledDependencies; // npm's alias; keep one spelling

  writeFileSync("package.json", `${JSON.stringify(pkg, null, 2)}\n`);
}

const lockOnly = ["--package-lock-only", "--save-exact", "--ignore-scripts"];
const [command, ...args] = process.argv.slice(2);
const inherit = { stdio: "inherit" };

switch (command) {
  case "add":
    if (!args.length) throw new Error("usage: add <npm-spec>...");
    npm(["install", ...lockOnly, ...args], inherit);
    break;
  case "update": {
    const lock = readJson("package-lock.json");
    const locals = [];
    const names = (args.length ? args.map(nameOf) : Object.keys(readJson("package.json").dependencies ?? {})).filter(
      (n) => {
        const entry = lock.packages[`node_modules/${n}`] ?? {};
        const pin = gitPin(entry);
        const dir = localDir(entry);
        if (pin) console.warn(`${n}: pinned to ${pin}; bump it with add <git-url>#<commit>`);
        // npm only re-reads a local package's dependencies when it is
        // installed by path; the dependency stays file:<dir>.
        if (dir) locals.push(`./${dir}`);
        return !pin && !dir;
      },
    );
    if (names.length || locals.length) {
      npm(["install", ...lockOnly, ...names.map((n) => `${n}@latest`), ...locals], inherit);
    }
    // Also refresh transitive dependencies within their declared ranges.
    // (Not when every named package was skipped: no names updates everything.)
    if (!args.length || names.length) npm(["update", ...lockOnly, ...names], inherit);
    break;
  }
  case "remove":
    if (!args.length) throw new Error("usage: remove <name>...");
    npm(["uninstall", ...lockOnly, ...args.map(nameOf)], inherit);
    break;
  case "sync":
    break;
  default:
    console.error("usage: pkg.mjs add <npm-spec>... | update [name...] | remove <name>... | sync");
    process.exit(1);
}
await sync();
