import path from 'node:path';

const WORKSPACE_PREFIX = 'workspace:';
const DEP_FIELDS = ['dependencies', 'devDependencies', 'peerDependencies'];
const CHILDREN_GLOB = '/*';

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

function workspaceDeps(manifest) {
  return DEP_FIELDS.flatMap((field) =>
    Object.entries(manifest[field] ?? {})
      .filter(([, version]) => String(version).startsWith(WORKSPACE_PREFIX))
      .map(([name]) => name),
  );
}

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

function expandGlob(glob, listDirs) {
  if (!glob.endsWith(CHILDREN_GLOB)) return [glob];
  const parent = glob.slice(0, -CHILDREN_GLOB.length);
  return listDirs(parent).map((child) => `${parent}/${child}`);
}

export function readPnpmGraph({ readFile, listDirs }) {
  const globs = parseWorkspaceGlobs(readFile('pnpm-workspace.yaml'));
  const dirs = globs.flatMap((glob) => expandGlob(glob, listDirs));
  return dirs.map((dir) => readPnpmPackage(readFile, dir)).filter((p) => p?.name);
}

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
