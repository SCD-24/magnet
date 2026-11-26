#!/usr/bin/env node
/**
 * Prints the container images CI builds as a JSON array, derived from deploy/services.yaml
 * (services with deploy.kubernetes true) plus the migrator image from the chart values.
 * Each entry: { name, repository, dockerfile, buildArgs, sharedCacheScope } where buildArgs is a newline-separated
 * list of KEY=VALUE pairs (args that interpolate ${...} are dropped; Docker uses their defaults).
 * With --bake, prints instead a `docker buildx bake` JSON definition for the Kind smoke install:
 * one target per image the smoke install deploys (chart values merged with the kind overlay; all in
 * the default group, per-image gha cache scope, output type=docker, tag <repository>:ci) plus one
 * `rust-bins` target that compiles the Rust workspace once and is handed to every Rust image as a
 * named context (see deploy/docker/rust-service.Dockerfile), and one `node-workspace` target that
 * installs and builds the Node workspace once, handed to every Node service image the same way
 * (see deploy/docker/node-service.Dockerfile). Both are kept out of the default group.
 * Default output entries also carry sharedCacheScope (magnet-rust / magnet-node / '') for deploy.yml.
 * Used by .github/workflows/infra.yml (smoke-kind, --bake) and deploy.yml (build matrix, default).
 * Run from the repo root after `pnpm install` (needs the yaml package).
 */
import console from 'node:console';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';

const RUST_DOCKERFILE = 'deploy/docker/rust-service.Dockerfile';
const RUST_BINS_TARGET = 'rust-bins';
/** Named bake context the Rust images read their binaries from (Dockerfile ARG RUST_BINS). */
const BIN_CONTEXT = 'rust-bins-ext';
const RUST_CACHE_SCOPE = 'magnet-rust';
const NODE_DOCKERFILE = 'deploy/docker/node-service.Dockerfile';
const NODE_WORKSPACE_TARGET = 'node-workspace';
/** Named bake context the Node service images read the built workspace from (ARG NODE_WORKSPACE). */
const NODE_CONTEXT = 'node-workspace-ext';
const NODE_CACHE_SCOPE = 'magnet-node';

const readYaml = (path) => parse(readFileSync(path, 'utf8'));
const manifest = readYaml('deploy/services.yaml');
const values = readYaml('deploy/helm/magnet/values.yaml');
const kindValues = readYaml('deploy/helm/magnet/ci/kind-values.yaml');

/** Gha cache scope shared by every image of a Dockerfile family ('' when the image has none). */
function sharedCacheScope(dockerfile) {
  if (dockerfile === RUST_DOCKERFILE) return RUST_CACHE_SCOPE;
  return dockerfile === NODE_DOCKERFILE ? NODE_CACHE_SCOPE : '';
}

const images = manifest.services
  .filter((service) => service.deploy?.kubernetes)
  .map((service) => ({
    name: service.name,
    repository: service.image.repository,
    dockerfile: service.build.dockerfile,
    buildArgs: Object.entries(service.build.args ?? {})
      .filter(([, value]) => !String(value).includes('${'))
      .map(([key, value]) => `${key}=${value}`)
      .join('\n'),
    sharedCacheScope: sharedCacheScope(service.build.dockerfile),
  }));

images.push({
  name: 'migrator',
  repository: values.migrations.image.repository,
  dockerfile: 'deploy/docker/migrator.Dockerfile',
  buildArgs: '',
  sharedCacheScope: '',
});

// The Temporal server image with the Magnet authorizer (#946): not a service of deploy/services.yaml. It is
// built whenever the chart runs the in-cluster Temporal; the repository is the one the overlays pass to the
// subchart (temporal.server.image), so it cannot drift from what the chart pulls.
const TEMPORAL_SERVER_NAME = 'temporal-server';
const temporalImage = {
  ...values.temporal?.server?.image,
  ...kindValues.temporal?.server?.image,
};
if (temporalImage.repository) {
  images.push({
    name: TEMPORAL_SERVER_NAME,
    repository: temporalImage.repository,
    dockerfile: 'deploy/docker/temporal-server.Dockerfile',
    buildArgs: '',
    sharedCacheScope: '',
  });
}

/** Effective `enabled` flag: the kind overlay wins over the chart default; unset means enabled. */
function isEnabled(chartEntry, overlayEntry) {
  return (overlayEntry?.enabled ?? chartEntry?.enabled) !== false;
}

/** Images the smoke install deploys: enabled services plus the migrator (hooks + init container). */
function deployedImages(list) {
  return list.filter((image) =>
    image.name === 'migrator'
      ? isEnabled(values.migrations, kindValues.migrations)
      : image.name === TEMPORAL_SERVER_NAME
        ? isEnabled(values.temporal, kindValues.temporal)
        : isEnabled(values.services?.[image.name], kindValues.services?.[image.name]),
  );
}

function parseArgs(buildArgs) {
  return Object.fromEntries(
    buildArgs
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
  );
}

/** Shared-stage wiring (build arg + named context) for Rust and Node service images. */
function sharedStage(dockerfile) {
  if (dockerfile === RUST_DOCKERFILE) {
    return { arg: 'RUST_BINS', context: BIN_CONTEXT, from: RUST_BINS_TARGET };
  }
  if (dockerfile === NODE_DOCKERFILE) {
    return { arg: 'NODE_WORKSPACE', context: NODE_CONTEXT, from: NODE_WORKSPACE_TARGET };
  }
  return undefined;
}

function imageTarget(image) {
  const scope = `magnet-${image.name}`;
  const shared = sharedStage(image.dockerfile);
  return {
    context: '.',
    dockerfile: image.dockerfile,
    tags: [`${image.repository}:ci`],
    args: { ...parseArgs(image.buildArgs), ...(shared ? { [shared.arg]: shared.context } : {}) },
    ...(shared ? { contexts: { [shared.context]: `target:${shared.from}` } } : {}),
    'cache-from': [`type=gha,scope=${scope}`],
    // Shared-stage images only copy build output; the heavy layers are cached under the shared scope.
    'cache-to': [`type=gha,mode=${shared ? 'min' : 'max'},scope=${scope},ignore-error=true`],
    output: ['type=docker'],
  };
}

/** Compiles the whole Rust workspace once; consumed by the Rust image targets, not in the group. */
function rustBinsTarget() {
  return {
    context: '.',
    dockerfile: RUST_DOCKERFILE,
    target: RUST_BINS_TARGET,
    'cache-from': [`type=gha,scope=${RUST_CACHE_SCOPE}`],
    'cache-to': [`type=gha,mode=max,scope=${RUST_CACHE_SCOPE},ignore-error=true`],
    output: ['type=cacheonly'],
  };
}

/** Installs and builds the whole Node workspace once; consumed by the Node image targets, not in the group. */
function nodeWorkspaceTarget() {
  return {
    context: '.',
    dockerfile: NODE_DOCKERFILE,
    target: NODE_WORKSPACE_TARGET,
    'cache-from': [`type=gha,scope=${NODE_CACHE_SCOPE}`],
    'cache-to': [`type=gha,mode=max,scope=${NODE_CACHE_SCOPE},ignore-error=true`],
    output: ['type=cacheonly'],
  };
}

/** Builds a `docker buildx bake` definition: every deployed image is a target in the default group. */
function toBake(list) {
  const deployed = deployedImages(list);
  const target = Object.fromEntries(deployed.map((image) => [image.name, imageTarget(image)]));
  if (deployed.some((image) => image.dockerfile === RUST_DOCKERFILE)) {
    target[RUST_BINS_TARGET] = rustBinsTarget();
  }
  if (deployed.some((image) => image.dockerfile === NODE_DOCKERFILE)) {
    target[NODE_WORKSPACE_TARGET] = nodeWorkspaceTarget();
  }
  return { group: { default: { targets: deployed.map((image) => image.name) } }, target };
}

console.log(JSON.stringify(process.argv.includes('--bake') ? toBake(images) : images));
