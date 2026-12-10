#!/usr/bin/env node
/**
 * Merges the per-platform images of .github/workflows/publish-images.yml into one multi-platform tag per image.
 *
 *   node deploy/ci/merge-images.mjs --tag v1.2.3 --tag sha-<40 hex> --check-tags        only validate the tags
 *   node deploy/ci/merge-images.mjs --tag TAG [--tag TAG] --digests DIR [--platforms linux/amd64,linux/arm64] [--dry-run]
 *
 * DIR holds the files of deploy/ci/collect-digests.mjs, one per platform (found at any depth). For every image it
 * runs `docker buildx imagetools create --tag REPO:TAG REPO@DIGEST...` for every tag, then reads the pushed index
 * back (`imagetools inspect --raw`) and fails unless every platform is in it. Nothing is merged unless EVERY image
 * has a digest for EVERY platform: a half-built release is never tagged.
 *
 * Tags are only what the installer understands: a release tag (vX.Y.Z or vX.Y.Z-rc.1) or sha-<40 hex>. Never dev or
 * latest. Each --tag is checked as one whole value (never split on commas), and at most one release tag is allowed. Repositories must look like ghcr.io/<owner>/magnet-<name>. Commands run without a shell, so nothing from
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

const RELEASE_RE = /^v[0-9]/;

/**
 * Validates tags one by one, exactly as given (no splitting: a git tag name may contain commas, so a comma is never
 * a separator). At most one release tag per run: one git tag may not publish or overwrite several releases.
 * @param {string[]} list the --tag values @returns {string[]} the tags, or throws
 */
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

/** True when the index (`imagetools inspect --raw`) lists every one of the digests: the same build, tagged again. */
export function indexHasDigests(rawIndex, digests) {
  const listed = new Set((JSON.parse(rawIndex).manifests ?? []).map((m) => m.digest));
  return digests.every((digest) => listed.has(digest));
}

const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * True when the registry's own stderr says that exactly this reference does not exist: a line `[ERROR: ][...: ]REF: not
 * found`, or a `manifest unknown` answer (OCI code MANIFEST_UNKNOWN). Only stderr is read, never the command line,
 * and a bare "not found" (a missing executable, a credential helper) or "404" does not count.
 */
export function isAbsentAnswer(stderr, reference) {
  const missing = new RegExp(`^(ERROR: )?(.*: )?${escapeRe(reference)}: not found$`, 'i');
  return String(stderr ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .some((line) => missing.test(line) || /\bmanifest[ _]unknown\b/i.test(line));
}

/** The raw index of REPO:TAG, or null when the registry says it is absent; any other failure throws. */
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

/**
 * A release tag is never moved: when REPO:TAG already exists it must hold exactly these digests (a re-run of the
 * same build is fine), otherwise the run fails before anything is pushed. Only the registry's specific "not found" /
 * "manifest unknown" answer (see isAbsentAnswer) means free; any other inspect failure fails closed.
 */
function assertReleaseFree(repository, digests, tag) {
  const raw = inspectRelease(repository, tag);
  if (raw === null) return;
  if (!indexHasDigests(raw, digests)) {
    throw new Error(
      `${repository}:${tag} already exists with different images: a release tag is never overwritten`,
    );
  }
}

/** Every release check before the first push, so a refusal leaves no image half tagged. */
function assertReleasesFree(merged, tags) {
  for (const tag of tags.filter((t) => RELEASE_RE.test(t))) {
    for (const { repository, digests } of merged.values())
      assertReleaseFree(repository, digests, tag);
  }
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

/** Every value of a repeated option, in order. */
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
