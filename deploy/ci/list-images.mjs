#!/usr/bin/env node
/**
 * Prints the container images CI builds as a JSON array, derived from deploy/services.yaml
 * (services with deploy.kubernetes true) plus the migrator image from the chart values.
 * Each entry: { name, repository, dockerfile, buildArgs } where buildArgs is a newline-separated
 * list of KEY=VALUE pairs (args that interpolate ${...} are dropped; Docker uses their defaults).
 * With --bake, prints instead a `docker buildx bake` JSON definition for the Kind smoke install:
 * one target per image the smoke install deploys (chart values merged with the kind overlay; all in
 * the default group, per-image gha cache scope, output type=docker, tag <repository>:ci) plus one
 * `rust-bins` target that compiles the Rust workspace once and is handed to every Rust image as a
 * named context (see deploy/docker/rust-service.Dockerfile).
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

const readYaml = (path) => parse(readFileSync(path, 'utf8'));
const manifest = readYaml('deploy/services.yaml');
const values = readYaml('deploy/helm/magnet/values.yaml');
const kindValues = readYaml('deploy/helm/magnet/ci/kind-values.yaml');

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
  }));

images.push({
  name: 'migrator',
  repository: values.migrations.image.repository,
  dockerfile: 'deploy/docker/migrator.Dockerfile',
  buildArgs: '',
});

/** Effective `enabled` flag: the kind overlay wins over the chart default; unset means enabled. */
function isEnabled(chartEntry, overlayEntry) {
  return (overlayEntry?.enabled ?? chartEntry?.enabled) !== false;
}

/** Images the smoke install deploys: enabled services plus the migrator (hooks + init container). */
function deployedImages(list) {
  return list.filter((image) =>
    image.name === 'migrator'
      ? isEnabled(values.migrations, kindValues.migrations)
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

function imageTarget(image) {
  const scope = `magnet-${image.name}`;
  const isRust = image.dockerfile === RUST_DOCKERFILE;
  return {
    context: '.',
    dockerfile: image.dockerfile,
    tags: [`${image.repository}:ci`],
    args: { ...parseArgs(image.buildArgs), ...(isRust ? { RUST_BINS: BIN_CONTEXT } : {}) },
    ...(isRust ? { contexts: { [BIN_CONTEXT]: `target:${RUST_BINS_TARGET}` } } : {}),
    'cache-from': [`type=gha,scope=${scope}`],
    // Rust images only copy binaries; the heavy compile layers are cached under magnet-rust.
    'cache-to': [`type=gha,mode=${isRust ? 'min' : 'max'},scope=${scope},ignore-error=true`],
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

/** Builds a `docker buildx bake` definition: every deployed image is a target in the default group. */
function toBake(list) {
  const deployed = deployedImages(list);
  const target = Object.fromEntries(deployed.map((image) => [image.name, imageTarget(image)]));
  if (deployed.some((image) => image.dockerfile === RUST_DOCKERFILE)) {
    target[RUST_BINS_TARGET] = rustBinsTarget();
  }
  return { group: { default: { targets: deployed.map((image) => image.name) } }, target };
}

console.log(JSON.stringify(process.argv.includes('--bake') ? toBake(images) : images));
