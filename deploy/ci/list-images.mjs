#!/usr/bin/env node
import console from 'node:console';
import { readFileSync } from 'node:fs';
import process from 'node:process';
import { parse } from 'yaml';

const RUST_DOCKERFILE = 'deploy/docker/rust-service.Dockerfile';
const RUST_BINS_TARGET = 'rust-bins';
const BIN_CONTEXT = 'rust-bins-ext';
const RUST_CACHE_SCOPE = 'magnet-rust';
const NODE_DOCKERFILE = 'deploy/docker/node-service.Dockerfile';
const NODE_WORKSPACE_TARGET = 'node-workspace';
const NODE_CONTEXT = 'node-workspace-ext';
const NODE_CACHE_SCOPE = 'magnet-node';

const readYaml = (path) => parse(readFileSync(path, 'utf8'));
const manifest = readYaml('deploy/services.yaml');
const values = readYaml('deploy/helm/magnet/values.yaml');
const kindValues = readYaml('deploy/helm/magnet/ci/kind-values.yaml');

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

function isEnabled(chartEntry, overlayEntry) {
  return (overlayEntry?.enabled ?? chartEntry?.enabled) !== false;
}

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
    'cache-to': [`type=gha,mode=${shared ? 'min' : 'max'},scope=${scope},ignore-error=true`],
    output: ['type=docker'],
  };
}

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

const MIGRATOR_NAME = 'migrator';

function composeImages() {
  const list = manifest.services
    .filter((service) => service.deploy?.compose)
    .map((service) => ({
      name: service.name,
      repository: service.image.repository,
      dockerfile: service.build.dockerfile,
      target: service.compose?.target,
      args: parseArgs(
        Object.entries(service.build.args ?? {})
          .filter(([, value]) => !String(value).includes('${'))
          .map(([key, value]) => `${key}=${value}`)
          .join('\n'),
      ),
    }));
  list.push({
    name: MIGRATOR_NAME,
    repository: values.migrations.image.repository,
    dockerfile: 'deploy/docker/migrator.Dockerfile',
    target: undefined,
    args: {},
  });
  return list;
}

function sharedStageTargets(list) {
  const target = {};
  for (const [dockerfile, name] of [
    [RUST_DOCKERFILE, RUST_BINS_TARGET],
    [NODE_DOCKERFILE, NODE_WORKSPACE_TARGET],
  ]) {
    if (list.some((image) => image.dockerfile === dockerfile)) {
      target[name] = { context: '.', dockerfile, target: name, output: ['type=cacheonly'] };
    }
  }
  return target;
}

function toPublishBake(list) {
  const stamp = {
    GIT_SHA: process.env.GIT_SHA || 'unknown',
    BUILT_AT: process.env.BUILT_AT || '',
  };
  const target = {};
  for (const image of list) {
    const shared = sharedStage(image.dockerfile);
    target[image.name] = {
      context: '.',
      dockerfile: image.dockerfile,
      ...(image.target ? { target: image.target } : {}),
      args: { ...image.args, ...stamp, ...(shared ? { [shared.arg]: shared.context } : {}) },
      ...(shared ? { contexts: { [shared.context]: `target:${shared.from}` } } : {}),
      output: [
        `type=image,name=${image.repository},push-by-digest=true,name-canonical=true,push=true`,
      ],
    };
  }
  Object.assign(target, sharedStageTargets(list));
  return { group: { default: { targets: list.map((image) => image.name) } }, target };
}

if (process.argv.includes('--publish')) {
  console.log(JSON.stringify(toPublishBake(composeImages())));
} else {
  console.log(JSON.stringify(process.argv.includes('--bake') ? toBake(images) : images));
}
