#!/usr/bin/env node
import console from 'node:console';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';

const TAG_RE = /^(v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?|sha-[0-9a-f]{40})$/;
const REPO_RE = /^ghcr\.io\/[a-z0-9][a-z0-9-]*\/magnet-[a-z0-9-]+$/;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const PLATFORM_RE = /^linux\/(amd64|arm64)$/;
const ARGV_START = 2;

const RELEASE_RE = /^v[0-9]/;

const PUSHED_TAG_TRIES = 6;
const FIRST_WAIT_MS = 1000;

export function parseTags(list) {
  if (list.length === 0) throw new Error('no tags given (use --tag TAG, once per tag)');
  for (const tag of list) {
    if (!TAG_RE.test(tag)) {
      throw new Error(`tag '${tag}' is not a release tag (vX.Y.Z[-suffix]) or sha-<40 hex digits>`);
    }
  }
  const tags = [...new Set(list)];
  if (tags.filter((tag) => RELEASE_RE.test(tag)).length > 1) {
    throw new Error('more than one release tag given: one run publishes at most one release');
  }
  return tags;
}

function jsonFiles(dir) {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return jsonFiles(path);
    return path.endsWith('.json') ? [path] : [];
  });
}

function byPlatformOf(files, platforms) {
  const byPlatform = new Map();
  for (const file of files) {
    if (byPlatform.has(file.platform)) throw new Error(`two digest files for ${file.platform}`);
    byPlatform.set(file.platform, file.images);
  }
  for (const platform of platforms) {
    if (!byPlatform.has(platform)) throw new Error(`no digests for ${platform}`);
  }
  const extra = [...byPlatform.keys()].filter((p) => !platforms.includes(p));
  if (extra.length > 0) throw new Error(`digests for an unexpected platform: ${extra.join(', ')}`);
  return byPlatform;
}

function mergeOne(name, byPlatform, platforms) {
  let repository = '';
  const digests = [];
  for (const platform of platforms) {
    const entry = byPlatform.get(platform)?.[name];
    if (!entry) throw new Error(`${name}: no image for ${platform}`);
    if (!REPO_RE.test(entry.repository))
      throw new Error(`${name}: '${entry.repository}' is not a magnet image repository`);
    if (!DIGEST_RE.test(entry.digest)) throw new Error(`${name}: bad digest for ${platform}`);
    if (repository && repository !== entry.repository)
      throw new Error(`${name}: the platforms name different repositories`);
    repository = entry.repository;
    digests.push(entry.digest);
  }
  return { repository, digests };
}

export function plan(files, platforms) {
  const byPlatform = byPlatformOf(files, platforms);
  const names = Object.keys(byPlatform.get(platforms[0]));
  if (names.length === 0) throw new Error('the digest files list no images');
  const merged = new Map(names.map((name) => [name, mergeOne(name, byPlatform, platforms)]));
  for (const platform of platforms) {
    const have = Object.keys(byPlatform.get(platform));
    if (have.length !== names.length || have.some((n) => !merged.has(n))) {
      throw new Error(`${platform} and ${platforms[0]} built different sets of images`);
    }
  }
  return merged;
}

export function indexPlatforms(rawIndex) {
  const index = JSON.parse(rawIndex);
  return (index.manifests ?? [])
    .map((m) => (m.platform ? `${m.platform.os}/${m.platform.architecture}` : ''))
    .filter((p) => p && p !== 'unknown/unknown');
}

const docker = (...args) =>
  execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });

function option(argv, name, fallback) {
  const at = argv.indexOf(name);
  if (at < 0) return fallback;
  if (at + 1 >= argv.length) throw new Error(`${name} needs a value`);
  return argv[at + 1];
}

const manifestDigests = (rawIndex) =>
  new Set((JSON.parse(rawIndex).manifests ?? []).map((m) => m.digest));

export function sameManifests(rawIndex, otherRawIndex) {
  const digests = manifestDigests(rawIndex);
  const others = manifestDigests(otherRawIndex);
  return (
    digests.size > 0 &&
    digests.size === others.size &&
    [...digests].every((digest) => DIGEST_RE.test(digest) && others.has(digest))
  );
}

const sourcesOf = (repository, digests) => digests.map((digest) => `${repository}@${digest}`);

const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function isAbsentAnswer(stderr, reference) {
  const missing = new RegExp(`^(ERROR: )?(.*: )?${escapeRe(reference)}: not found$`, 'i');
  return String(stderr ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .some((line) => missing.test(line) || /\bmanifest[ _]unknown\b/i.test(line));
}

function inspectRelease(repository, tag) {
  const reference = `${repository}:${tag}`;
  try {
    return execFileSync('docker', ['buildx', 'imagetools', 'inspect', reference, '--raw'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    const stderr = String(error.stderr ?? '');
    if (isAbsentAnswer(stderr, reference)) return null;
    throw new Error(`cannot tell whether ${reference} exists: ${stderr.trim() || error.message}`, {
      cause: error,
    });
  }
}

function assertReleaseFree(repository, digests, tag) {
  const raw = inspectRelease(repository, tag);
  if (raw === null) return;
  const merged = docker(
    'buildx',
    'imagetools',
    'create',
    '--dry-run',
    ...sourcesOf(repository, digests),
  );
  if (!sameManifests(raw, merged)) {
    throw new Error(
      `${repository}:${tag} already exists with different images: a release tag is never overwritten`,
    );
  }
}

function assertReleasesFree(merged, tags) {
  for (const tag of tags.filter((t) => RELEASE_RE.test(t))) {
    for (const { repository, digests } of merged.values())
      assertReleaseFree(repository, digests, tag);
  }
}

const inspectRaw = (reference) =>
  execFileSync('docker', ['buildx', 'imagetools', 'inspect', reference, '--raw'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export function readPushedTag(reference, inspect = inspectRaw, wait = sleep) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return inspect(reference);
    } catch (error) {
      const stderr = String(error.stderr ?? '').trim();
      if (!isAbsentAnswer(stderr, reference)) {
        throw new Error(`cannot read ${reference} after the push: ${stderr || error.message}`, {
          cause: error,
        });
      }
      if (attempt === PUSHED_TAG_TRIES) {
        throw new Error(`${reference} is still not found after ${attempt} tries`, { cause: error });
      }
    }
    const ms = FIRST_WAIT_MS * 2 ** (attempt - 1);
    console.log(`merge-images: ${reference} is not visible yet, next try in ${ms} ms`);
    wait(ms);
  }
}

function mergeImage(repository, digests, tags, platforms) {
  const tagArgs = tags.flatMap((tag) => ['--tag', `${repository}:${tag}`]);
  docker('buildx', 'imagetools', 'create', ...tagArgs, ...sourcesOf(repository, digests));
  for (const tag of tags) {
    const have = indexPlatforms(readPushedTag(`${repository}:${tag}`));
    const missing = platforms.filter((p) => !have.includes(p));
    if (missing.length > 0)
      throw new Error(`${repository}:${tag} lacks ${missing.join(', ')} after the merge`);
  }
}

function options(argv, name) {
  const values = [];
  for (let at = 0; at < argv.length; at += 1) {
    if (argv[at] !== name) continue;
    if (at + 1 >= argv.length) throw new Error(`${name} needs a value`);
    values.push(argv[at + 1]);
    at += 1;
  }
  return values;
}

function platformsOf(argv) {
  const platforms = option(argv, '--platforms', 'linux/amd64,linux/arm64').split(',');
  for (const platform of platforms) {
    if (!PLATFORM_RE.test(platform)) throw new Error(`unsupported platform '${platform}'`);
  }
  return platforms;
}

function tagsOf(argv) {
  if (argv.includes('--tags')) throw new Error('--tags is gone: pass --tag TAG once per tag');
  return parseTags(options(argv, '--tag'));
}

function main(argv) {
  const tags = tagsOf(argv);
  if (argv.includes('--check-tags')) {
    console.log(`merge-images: tags ok: ${tags.join(' ')}`);
    return;
  }
  const dir = option(argv, '--digests', '');
  if (!dir) throw new Error('--digests DIR is required');
  const platforms = platformsOf(argv);
  const files = jsonFiles(dir).map((path) => JSON.parse(readFileSync(path, 'utf8')));
  const merged = plan(files, platforms);
  const dryRun = argv.includes('--dry-run');
  if (!dryRun) assertReleasesFree(merged, tags);
  for (const [name, { repository, digests }] of merged) {
    console.log(`merge-images: ${name}: ${tags.join(', ')} <- ${platforms.join(' + ')}`);
    if (!dryRun) mergeImage(repository, digests, tags, platforms);
  }
  console.log(
    `merge-images: ${merged.size} images, ${tags.length} tag(s) each${dryRun ? ' (dry run: nothing pushed)' : ''}`,
  );
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    main(process.argv.slice(ARGV_START));
  } catch (error) {
    console.error(`merge-images: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
