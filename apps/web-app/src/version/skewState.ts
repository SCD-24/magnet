import { compareBuilds, type BuildInfo, type Skew } from './skew';

const NO_BUILD: BuildInfo = { version: null, builtAt: null };

let webBuild: BuildInfo = NO_BUILD;
let skew: Skew = 'none';
const listeners = new Set<() => void>();

/**
 * Records this web app's build; main.tsx calls it once at startup. Until then the web build has
 * no version, so the skew stays 'none'.
 * @param build - version and build time from the build-time env.
 */
export function setWebBuild(build: BuildInfo): void {
  webBuild = build;
}

/** @returns the web build recorded by setWebBuild, or one with no version. */
export function getWebBuild(): BuildInfo {
  return webBuild;
}

/** @returns the current session's skew; synchronous, for the API error mapper. */
export function getSkew(): Skew {
  return skew;
}

/**
 * Replaces the current skew and notifies subscribers when it changed.
 * @param next - the new skew.
 */
export function setSkew(next: Skew): void {
  if (next === skew) return;
  skew = next;
  listeners.forEach((listener) => listener());
}

/**
 * Sets the skew from the server build a session load returned, against the recorded web build.
 * @param server - Me.server, or undefined when the server sent none.
 */
export function applyServerBuild(server: BuildInfo | undefined): void {
  setSkew(compareBuilds(webBuild, server));
}

/** Sets the skew back to 'none' (on sign-out); keeps the web build. */
export function resetSkew(): void {
  setSkew('none');
}

/**
 * Subscribes to skew changes; usable with React's useSyncExternalStore(subscribeSkew, getSkew).
 * @param listener - called after each change.
 * @returns a function that unsubscribes.
 */
export function subscribeSkew(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Test helper: clears the web build, the skew and every subscriber. */
export function resetSkewState(): void {
  webBuild = NO_BUILD;
  skew = 'none';
  listeners.clear();
}
