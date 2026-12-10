#!/usr/bin/env node
/**
 * Reads the metadata file of `docker buildx bake --metadata-file` for ONE platform, plus the bake definition that
 * produced it (deploy/ci/list-images.mjs --publish), and writes the digest of every pushed image:
 *
 *   node deploy/ci/collect-digests.mjs --bake bake.json --metadata meta.json --platform linux/arm64 --out digests.json
 *
 * Output: { "platform": "linux/arm64", "images": { "<name>": { "repository": "ghcr.io/...", "digest": "sha256:..." } } }
 * The merge job (deploy/ci/merge-images.mjs) combines the files of all platforms into one multi-platform tag.
 * Fails (exit 1, a message naming the image) when a target of the default group has no digest, so a build that
 * pushed nothing can never be merged. Needs only node: no dependencies.
 */
import console from 'node:console';
import { readFileSync, writeFileSync } from 'node:fs';
import process from 'node:process';

const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const PLATFORM_RE = /^linux\/(amd64|arm64)$/;
const ARGV_START = 2; // node and the script path
const JSON_INDENT = 2;

function fail(message) {
  console.error(`collect-digests: ${message}`);
  process.exit(1);
}

/** Value of `--name VALUE` in argv, or fail. */
function option(argv, name) {
  const at = argv.indexOf(name);
  if (at < 0 || at + 1 >= argv.length) fail(`${name} is required`);
  return argv[at + 1];
}

/**
 * @param {{ group: { default: { targets: string[] } }, target: Record<string, { output: string[] }> }} bake
 * @param {Record<string, Record<string, unknown>>} metadata
 * @returns {Record<string, { repository: string, digest: string }>}
 */
export function collectDigests(bake, metadata) {
  const images = {};
  for (const name of bake.group.default.targets) {
    const repository = /(?:^|,)name=([^,]+)/.exec(bake.target[name]?.output?.[0] ?? '')?.[1];
    if (!repository) throw new Error(`${name}: the bake definition names no image repository`);
    const digest = metadata[name]?.['containerimage.digest'];
    if (typeof digest !== 'string' || !DIGEST_RE.test(digest)) {
      throw new Error(`${name}: the build recorded no image digest (nothing was pushed?)`);
    }
    images[name] = { repository, digest };
  }
  return images;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const argv = process.argv.slice(ARGV_START);
  const platform = option(argv, '--platform');
  if (!PLATFORM_RE.test(platform))
    fail(`--platform must be linux/amd64 or linux/arm64, not '${platform}'`);
  try {
    const bake = JSON.parse(readFileSync(option(argv, '--bake'), 'utf8'));
    const metadata = JSON.parse(readFileSync(option(argv, '--metadata'), 'utf8'));
    const images = collectDigests(bake, metadata);
    writeFileSync(
      option(argv, '--out'),
      `${JSON.stringify({ platform, images }, null, JSON_INDENT)}\n`,
    );
    console.log(`collect-digests: ${Object.keys(images).length} images for ${platform}`);
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
}
