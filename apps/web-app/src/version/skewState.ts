import { compareBuilds, type BuildInfo, type Skew } from './skew';

const NO_BUILD: BuildInfo = { version: null, builtAt: null };

let webBuild: BuildInfo = NO_BUILD;
let skew: Skew = 'none';
const listeners = new Set<() => void>();

export function setWebBuild(build: BuildInfo): void {
  webBuild = build;
}

export function getWebBuild(): BuildInfo {
  return webBuild;
}

export function getSkew(): Skew {
  return skew;
}

export function setSkew(next: Skew): void {
  if (next === skew) return;
  skew = next;
  listeners.forEach((listener) => listener());
}

export function applyServerBuild(server: BuildInfo | undefined): void {
  setSkew(compareBuilds(webBuild, server));
}

export function resetSkew(): void {
  setSkew('none');
}

export function subscribeSkew(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function resetSkewState(): void {
  webBuild = NO_BUILD;
  skew = 'none';
  listeners.clear();
}
