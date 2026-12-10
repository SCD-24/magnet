#!/usr/bin/env node
/**
 * Merges the per-platform images of .github/workflows/publish-images.yml into one multi-platform tag per image.
 *
 *   node deploy/ci/merge-images.mjs --tags v1.2.3,sha-<40 hex> --check-tags              only validate the tags
 *   node deploy/ci/merge-images.mjs --tags TAGS --digests DIR [--platforms linux/amd64,linux/arm64] [--dry-run]
 *
 * DIR holds the files of deploy/ci/collect-digests.mjs, one per platform (found at any depth). For every image it
 * runs `docker buildx imagetools create --tag REPO:TAG REPO@DIGEST...` for every tag, then reads the pushed index
 * back (`imagetools inspect --raw`) and fails unless every platform is in it. Nothing is merged unless EVERY image
 * has a digest for EVERY platform: a half-built release is never tagged.
 *
 * Tags are only what the installer understands: a release tag (vX.Y.Z or vX.Y.Z-rc.1) or sha-<40 hex>. Never dev or
 * latest. Repositories must look like ghcr.io/<owner>/magnet-<name>. Commands run without a shell, so nothing from
 * the digest files reaches a shell line. The registry login comes from the caller (docker/login-action).
 * Needs only node and docker (buildx).
 */
import console from 'node:console';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';

const TAG_RE = /^(v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?|sha-[0-9a-f]{40})$/;
const REPO_RE = /^ghcr\.io\/[a-z0-9][a-z0-9-]*\/magnet-[a-z0-9-]+$/;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const PLATFORM_RE = /^linux\/(amd64|arm64)$/;
const ARGV_START = 2; // node and the script path

/** @param {string} list comma separated tags @returns {string[]} the tags, or throws */
export function parseTags(list) {
  const tags = list
    .split(',')
    .map((tag) => tag.trim())
    .filter(Boolean);
  if (tags.length === 0) throw new Error('no tags given');
  for (const tag of tags) {
    if (!TAG_RE.test(tag)) {
      throw new Error(`tag '${tag}' is not a release tag (vX.Y.Z[-suffix]) or sha-<40 hex digits>`);
    }
  }
  return [...new Set(tags)];
}

/** Paths of every .json file under dir. */
function jsonFiles(dir) {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return jsonFiles(path);
    return path.endsWith('.json') ? [path] : [];
  });
}

/** Index the digest files by platform and check that exactly the wanted platforms are there. */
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

/** One image across all platforms: { repository, digests } in platform order, or throws. */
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

/**
 * @param {{ platform: string, images: Record<string, { repository: string, digest: string }> }[]} files
 * @param {string[]} platforms
 * @returns {Map<string, { repository: string, digests: string[] }>} image name -> sources, in platform order
 */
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

/** The platforms an `imagetools inspect --raw` index lists, as os/arch strings. */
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

/** Push every tag of one image from its per-platform digests, then read the index back. */
function mergeImage(repository, digests, tags, platforms) {
  const sources = digests.map((digest) => `${repository}@${digest}`);
  const tagArgs = tags.flatMap((tag) => ['--tag', `${repository}:${tag}`]);
  docker('buildx', 'imagetools', 'create', ...tagArgs, ...sources);
  for (const tag of tags) {
    const have = indexPlatforms(
      docker('buildx', 'imagetools', 'inspect', `${repository}:${tag}`, '--raw'),
    );
    const missing = platforms.filter((p) => !have.includes(p));
    if (missing.length > 0)
      throw new Error(`${repository}:${tag} lacks ${missing.join(', ')} after the merge`);
  }
}

function platformsOf(argv) {
  const platforms = option(argv, '--platforms', 'linux/amd64,linux/arm64').split(',');
  for (const platform of platforms) {
    if (!PLATFORM_RE.test(platform)) throw new Error(`unsupported platform '${platform}'`);
  }
  return platforms;
}

function main(argv) {
  const tags = parseTags(option(argv, '--tags', ''));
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
