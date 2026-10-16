#!/usr/bin/env node
/**
 * Prints the container images CI builds as a JSON array, derived from deploy/services.yaml
 * (services with deploy.kubernetes true) plus the migrator image from the chart values.
 * Each entry: { name, repository, dockerfile, buildArgs } where buildArgs is a newline-separated
 * list of KEY=VALUE pairs (args that interpolate ${...} are dropped; Docker uses their defaults).
 * Used by .github/workflows/infra.yml (smoke-kind) and deploy.yml (build matrix).
 * Run from the repo root after `pnpm install` (needs the yaml package).
 */
import console from 'node:console';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';

const manifest = parse(readFileSync('deploy/services.yaml', 'utf8'));
const values = parse(readFileSync('deploy/helm/magnet/values.yaml', 'utf8'));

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

console.log(JSON.stringify(images));
