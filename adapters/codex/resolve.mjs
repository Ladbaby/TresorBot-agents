/**
 * Locates the Codex SDK, the `codex` launcher, and the native binary.
 *
 * Three things are needed, not one, which is why this module exists at all:
 *
 *   - the **SDK package** (`@openai/codex-sdk`) — the JS API the adapter calls;
 *   - the **launcher** (`@openai/codex/bin/codex.js`) — useful for diagnostics
 *     and for `codex --version`;
 *   - the **native binary** (`@openai/codex-<platform>/vendor/<triple>/codex/codex`)
 *     — what the SDK actually spawns.
 *
 * The native binary is the subtle one. The SDK resolves it with `require.resolve`
 * from `@openai/codex`, which assumes the npm layout where optional dependencies
 * sit beside each other. An adapter installed with `npm --prefix` does not
 * necessarily reproduce that, and the failure mode is a throw from inside the
 * SDK with no hint about which path was wrong. Resolving it here and passing
 * `codexPathOverride` turns that into a diagnosable value.
 *
 * Structurally this mirrors `claude-code/resolve.mjs`: candidate gathering and
 * validation only, nothing imported, so the module stays cheap and testable.
 */

import { execSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

export const CODEX_SDK_PKG = "@openai/codex-sdk";
export const CODEX_CLI_PKG = "@openai/codex";

/** Target triples Codex publishes, keyed by platform and arch. */
const TARGET_TRIPLES = {
  linux: { x64: "x86_64-unknown-linux-musl", arm64: "aarch64-unknown-linux-musl" },
  android: { x64: "x86_64-unknown-linux-musl", arm64: "aarch64-unknown-linux-musl" },
  darwin: { x64: "x86_64-apple-darwin", arm64: "aarch64-apple-darwin" },
  win32: { x64: "x86_64-pc-windows-msvc", arm64: "aarch64-pc-windows-msvc" },
};

/** The platform package that ships the native binary for this machine. */
export function platformPackageName({ platform = process.platform, arch = process.arch } = {}) {
  const triple = TARGET_TRIPLES[platform]?.[arch];
  if (!triple) return null;
  const suffix = { linux: "linux", android: "linux", darwin: "darwin", win32: "windows" }[platform];
  const cpu = { x64: "x64", arm64: "arm64" }[arch];
  return { name: `@openai/codex-${suffix}-${cpu}`, triple };
}

/**
 * Directories the platform package has used for its binary, newest first.
 *
 * Codex 0.169 moved it from `vendor/<triple>/codex/codex` to
 * `vendor/<triple>/bin/codex`. Both are tried because the adapter has no say in
 * which version `requires` resolves to, and pairing an SDK with a binary from a
 * different major release fails in a way that looks like an auth error.
 */
const VENDOR_LAYOUTS = ["bin", "codex"];

/** True when `dir` is a complete codex-sdk package directory. */
export function looksLikeCodexSdkDir(dir) {
  if (typeof dir !== "string" || dir.length === 0) return false;
  try {
    return existsSync(join(dir, "dist", "index.js")) && existsSync(join(dir, "package.json"));
  } catch {
    return false;
  }
}

const WINDOWS_SHIM_EXTENSIONS = new Set([".cmd", ".bat", ".ps1"]);

/**
 * True for a Windows launcher shim. Node cannot spawn these directly without a
 * shell, and the SDK spawns without one, so they must never be handed over.
 */
export function isWindowsLauncherShim(filePath) {
  if (typeof filePath !== "string") return false;
  const lower = filePath.toLowerCase();
  for (const ext of WINDOWS_SHIM_EXTENSIONS) {
    if (lower.endsWith(ext)) return true;
  }
  return false;
}

/**
 * Reads a package root from a path by locating the nearest package.json whose
 * `name` matches. Accepts a file or a directory, so an explicit setting can name
 * the launcher, the package directory, or any file inside the package.
 */
export function packageRootFrom(fromPath, packageName) {
  if (typeof fromPath !== "string" || fromPath.length === 0) return null;
  let current;
  try {
    current = existsSync(fromPath) ? realpathSync(fromPath) : resolve(fromPath);
  } catch {
    return null;
  }
  let dir = existsSync(join(current, "package.json")) ? current : dirname(current);
  for (;;) {
    const manifest = join(dir, "package.json");
    if (existsSync(manifest)) {
      try {
        const parsed = JSON.parse(readFileSync(manifest, "utf8"));
        if (parsed.name === packageName) return dir;
      } catch {
        // A malformed package.json is not our package; keep walking.
      }
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * The `node_modules` directory that contains a package directory.
 *
 * Scoped packages sit at `node_modules/@scope/name`, so the parent of the
 * package is `@scope`, not `node_modules`. Walking up to the directory actually
 * named `node_modules` is what makes sibling packages findable.
 */
export function nodeModulesRootOf(packageDir) {
  if (typeof packageDir !== "string" || packageDir.length === 0) return null;
  let dir = packageDir;
  for (;;) {
    const parent = dirname(dir);
    if (parent === dir) return null;
    if (basename(parent) === "node_modules") return parent;
    dir = parent;
  }
}

/** Nearest `node_modules/<pkg>` walking up from `fromDir`. */
function walkUpForPkgDir(fromDir, packageName, validate) {
  let dir = fromDir;
  for (;;) {
    const candidate = join(dir, "node_modules", packageName);
    if (validate(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/** `npm root -g`, or null when npm is absent or slow. */
export function npmGlobalRoot() {
  try {
    const root = execSync("npm root -g", {
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
    })
      .toString()
      .trim();
    return root || null;
  } catch {
    return null;
  }
}

export function bunGlobalRoots(env) {
  const roots = [];
  if (env.BUN_INSTALL) roots.push(join(env.BUN_INSTALL, "install", "global", "node_modules"));
  roots.push(join(env.HOME ?? homedir(), ".bun", "install", "global", "node_modules"));
  return roots;
}

/**
 * Ordered candidate directories for the SDK package, unvalidated.
 *
 * `selfDir` is where a project-local search starts; it defaults to this module's
 * directory so a dev checkout resolves its own copy first.
 */
export function candidateCodexSdkDirs({ env = process.env, selfDir, includeNpmGlobal = true } = {}) {
  const startDir = selfDir ?? dirname(new URL(import.meta.url).pathname);
  const home = env.HOME ?? env.USERPROFILE ?? homedir();

  const dirs = [];
  const add = (dir) => {
    if (typeof dir === "string" && dir.length > 0 && !dirs.includes(dir)) dirs.push(dir);
  };

  // 1. An explicit override always wins.
  add(env.TRESORBOT_CODEX_DIR);

  // 2. A project-local install (the adapter's own node_modules, or a dev checkout).
  add(walkUpForPkgDir(startDir, CODEX_SDK_PKG, looksLikeCodexSdkDir));

  // 3. Bun global roots, where this machine installs the SDK.
  for (const root of bunGlobalRoots(env)) add(join(root, CODEX_SDK_PKG));

  // 4. Global npm root.
  if (includeNpmGlobal) add(join(npmGlobalRoot() ?? "", CODEX_SDK_PKG));

  // 5. Other layouts seen in the wild.
  add(join(home, ".codex", "node_modules", CODEX_SDK_PKG));
  add(join(home, ".local", "lib", "node_modules", CODEX_SDK_PKG));

  return dirs;
}

/**
 * Resolves the SDK package directory.
 *
 * `hint` is whatever the operator configured, if anything: it is tried first so
 * an explicit setting beats discovery. Returns `{ dir, source }` so a diagnostic
 * can say how the SDK was found, or `{ dir: null }` when nothing matched.
 */
export function resolveCodexSdkDir({ env = process.env, selfDir, hint, includeNpmGlobal = true } = {}) {
  if (hint) {
    const fromHint = packageRootFrom(hint, CODEX_SDK_PKG);
    if (fromHint) return { dir: fromHint, source: "configured" };
  }
  for (const dir of candidateCodexSdkDirs({ env, selfDir, includeNpmGlobal })) {
    if (looksLikeCodexSdkDir(dir)) return { dir, source: "discovered" };
  }
  return { dir: null, source: null };
}

/**
 * Locates the native `codex` binary the SDK spawns.
 *
 * `sdkDir` matters: an adapter installed with `npm --prefix` keeps its
 * dependencies beside itself, so the platform package is a sibling of the SDK
 * package, not a sibling of `@openai/codex`. Both layouts are tried.
 */
export function codexBinaryCandidates({ env = process.env, sdkDir } = {}) {
  const home = env.HOME ?? env.USERPROFILE ?? homedir();
  const platform = platformPackageName();
  const binaryName = process.platform === "win32" ? "codex.exe" : "codex";

  const dirs = [];
  const add = (p) => {
    if (typeof p === "string" && p.length > 0 && !dirs.includes(p)) dirs.push(p);
  };

  // 1. An explicit override always wins.
  add(env.TRESORBOT_CODEX_BIN);

  if (platform) {
    // 2. Beside the resolved SDK package: the `npm --prefix` layout. Both
    //    packages are scoped, so the platform package is a sibling inside the
    //    same node_modules root, not a child of the @openai directory.
    const root = nodeModulesRootOf(sdkDir);
    if (root) {
      for (const layout of VENDOR_LAYOUTS) {
        add(join(root, platform.name, "vendor", platform.triple, layout, binaryName));
      }
    }
    // 3. Global roots: the layout the SDK's own resolver assumes.
    for (const root of [npmGlobalRoot(), ...bunGlobalRoots(env)].filter(Boolean)) {
      for (const layout of VENDOR_LAYOUTS) {
        add(join(root, platform.name, "vendor", platform.triple, layout, binaryName));
      }
    }
    // 4. A copy vendored beside the adapter itself.
    for (const layout of VENDOR_LAYOUTS) {
      add(join(home, ".codex", "node_modules", platform.name, "vendor", platform.triple, layout, binaryName));
    }
  }

  // 5. Last: whatever `codex` is on PATH, if it is a real binary and not a shim.
  const pathExts = process.platform === "win32" ? [".exe", ""] : [""];
  for (const dir of (env.PATH ?? "").split(process.platform === "win32" ? ";" : ":")) {
    if (!dir) continue;
    for (const ext of pathExts) add(join(dir, "codex" + ext));
  }

  return dirs;
}

/**
 * Resolves the native binary, or `{ path: null }` to let the SDK resolve it.
 *
 * `hint` is the operator's `cli_path`, which is documented as accepting either a
 * command or a package directory. A directory is not spawnable, so it is used as
 * a search root rather than passed straight through — otherwise the child fails
 * with EACCES, which reads as a permissions problem rather than a wrong path.
 */
export function resolveCodexBinary({ env = process.env, sdkDir, hint } = {}) {
  const explicit = hint || env.TRESORBOT_CODEX_BIN;
  if (explicit) {
    // A directory hint: look for the binary relative to the package it names.
    if (existsSync(explicit) && !isWindowsLauncherShim(explicit)) {
      let isDir = false;
      try {
        isDir = statSync(explicit).isDirectory();
      } catch {
        isDir = false;
      }
      if (isDir) {
        const platform = platformPackageName();
        const binaryName = process.platform === "win32" ? "codex.exe" : "codex";
        const root = nodeModulesRootOf(explicit) ?? nodeModulesRootOf(dirname(explicit));
        if (root && platform) {
          for (const layout of VENDOR_LAYOUTS) {
            const candidate = join(root, platform.name, "vendor", platform.triple, layout, binaryName);
            if (existsSync(candidate)) return { path: candidate, source: "configured" };
          }
        }
      } else {
        return { path: explicit, source: "configured" };
      }
    }
  }
  for (const candidate of codexBinaryCandidates({ env, sdkDir })) {
    if (existsSync(candidate) && !isWindowsLauncherShim(candidate)) {
      return { path: candidate, source: "discovered" };
    }
  }
  return { path: null, source: null };
}

/** Locates the `@openai/codex` launcher package, for diagnostics and version. */
export function resolveCodexLauncher({ env = process.env, sdkDir, hint } = {}) {
  const explicit = hint || env.TRESORBOT_CODEX_CLI;
  if (explicit) {
    const root = packageRootFrom(explicit, CODEX_CLI_PKG);
    if (root) return { path: join(root, "bin", "codex.js"), source: "configured" };
    if (existsSync(explicit) && !isWindowsLauncherShim(explicit)) return { path: explicit, source: "configured" };
  }
  const roots = [];
  // Same scoped-sibling rule as codexBinaryCandidates.
  const siblingRoot = nodeModulesRootOf(sdkDir);
  if (siblingRoot) roots.push(join(siblingRoot, CODEX_CLI_PKG));
  for (const root of [npmGlobalRoot(), ...bunGlobalRoots(env)].filter(Boolean)) {
    roots.push(join(root, CODEX_CLI_PKG));
  }
  for (const root of roots) {
    const entry = join(root, "bin", "codex.js");
    if (existsSync(entry)) return { path: entry, source: "discovered" };
  }
  return { path: null, source: null };
}

/**
 * Reports whether a path looks like the Codex launcher rather than the SDK.
 *
 * Operators naturally paste the path to `codex`, so naming that in a diagnostic
 * is friendlier than a generic "not found".
 */
export function describesCodexCli(filePath) {
  if (typeof filePath !== "string" || filePath.length === 0) return false;
  return basename(filePath).toLowerCase().startsWith("codex");
}
