/**
 * Workspace graphs for scripts/affected.mjs: the pnpm packages (from pnpm-workspace.yaml and each
 * package.json) and the cargo crates (from `cargo metadata --no-deps`), each as a list of
 * `{name, dir, deps}` where `deps` names only workspace-local dependencies.
 * Only node builtins: CI runs this before `pnpm install`.
 */
import path from 'node:path';

const WORKSPACE_PREFIX = 'workspace:';
const DEP_FIELDS = ['dependencies', 'devDependencies', 'peerDependencies'];
/** Suffix of a pnpm-workspace.yaml glob that names every direct child dir. */
const CHILDREN_GLOB = '/*';

/**
 * @typedef {{ name: string, dir: string, deps: string[] }} WorkspacePackage
 */

/**
 * The `packages:` globs of pnpm-workspace.yaml.
 * @param {string} yaml - file text.
 * @returns {string[]} globs, e.g. `services/*`, `infra`.
 */
export function parseWorkspaceGlobs(yaml) {
  const globs = [];
  let inPackages = false;
  for (const line of yaml.split('\n')) {
    if (/^\S/.test(line)) inPackages = line.trim() === 'packages:';
    const item = inPackages ? /^\s+-\s+['"]?([^'"#\s]+)['"]?/.exec(line) : null;
    if (item) globs.push(item[1]);
  }
  return globs;
}

/**
 * Workspace-local dependency names of a package.json.
 * @param {Record<string, any>} manifest - parsed package.json.
 * @returns {string[]} names whose version starts with `workspace:`.
 */
function workspaceDeps(manifest) {
  return DEP_FIELDS.flatMap((field) =>
    Object.entries(manifest[field] ?? {})
      .filter(([, version]) => String(version).startsWith(WORKSPACE_PREFIX))
      .map(([name]) => name),
  );
}

/**
 * Read one dir's package.json, if present.
 * @param {(file: string) => string} readFile - reads a repo-relative file; throws when missing.
 * @param {string} dir - repo-relative dir.
 * @returns {WorkspacePackage | undefined} the package, or undefined without a manifest.
 */
function readPnpmPackage(readFile, dir) {
  let text;
  try {
    text = readFile(`${dir}/package.json`);
  } catch {
    return undefined;
  }
  const manifest = JSON.parse(text);
  return { name: manifest.name, dir, deps: workspaceDeps(manifest) };
}

/**
 * Expand one workspace glob to repo-relative dirs.
 * @param {string} glob - `parent/*` or a plain dir.
 * @param {(dir: string) => string[]} listDirs - lists a dir's child directory names.
 * @returns {string[]} dirs.
 */
function expandGlob(glob, listDirs) {
  if (!glob.endsWith(CHILDREN_GLOB)) return [glob];
  const parent = glob.slice(0, -CHILDREN_GLOB.length);
  return listDirs(parent).map((child) => `${parent}/${child}`);
}

/**
 * Build the pnpm workspace graph.
 * @param {{ readFile: (file: string) => string, listDirs: (dir: string) => string[] }} io - fs.
 * @returns {WorkspacePackage[]} packages.
 */
export function readPnpmGraph({ readFile, listDirs }) {
  const globs = parseWorkspaceGlobs(readFile('pnpm-workspace.yaml'));
  const dirs = globs.flatMap((glob) => expandGlob(glob, listDirs));
  return dirs.map((dir) => readPnpmPackage(readFile, dir)).filter((p) => p?.name);
}

/**
 * Build the cargo workspace graph from `cargo metadata --no-deps` JSON.
 * @param {string} json - cargo metadata stdout.
 * @returns {WorkspacePackage[]} crates, deps limited to path dependencies.
 */
export function parseCargoGraph(json) {
  const meta = JSON.parse(json);
  const toDir = (manifest) =>
    path.posix.relative(meta.workspace_root, path.posix.dirname(manifest));
  return meta.packages.map((pkg) => ({
    name: pkg.name,
    dir: toDir(pkg.manifest_path),
    deps: pkg.dependencies.filter((d) => d.path).map((d) => d.name),
  }));
}
