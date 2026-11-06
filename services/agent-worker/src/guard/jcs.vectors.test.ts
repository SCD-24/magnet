import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { canonicalize } from './jcs.js';

/*
 * Shared vectors: crates/action-hash/tests/vectors.rs reads the same file, so the TypeScript
 * canonicalizer (from @magnet/runtime-contracts: Policy Guard and Computer Runtime requests,
 * platform-api's routine action re-check) and the Rust one (Guard and Computer Runtime hash
 * recomputation) are pinned to identical bytes, hashes and rejections.
 */
interface Vectors {
  envelope: Record<string, string>;
  cases: {
    name: string;
    tool_ref: string;
    input: string;
    canonical: string;
    canonical_sha256: string;
    action_hash: string;
  }[];
  reject: { name: string; input: string }[];
}

const FILE = new URL('../../../../crates/action-hash/testdata/vectors.json', import.meta.url);
const vectors = JSON.parse(readFileSync(FILE, 'utf8')) as Vectors;

const text = (v: unknown): string => new TextDecoder().decode(canonicalize(v));
const sha256 = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');

/** The check the Rust side makes: the bytes must parse and already be canonical. */
function acceptsAsArguments(raw: string): boolean {
  try {
    return text(JSON.parse(raw)) === raw;
  } catch {
    return false;
  }
}

describe('shared canonicalization vectors', () => {
  it('has the vectors', () => {
    expect(vectors.cases.length).toBeGreaterThan(30);
    expect(vectors.reject.length).toBeGreaterThan(10);
  });

  it.each(vectors.cases.map((c) => [c.name, c] as const))('%s', (_name, c) => {
    const parsed: unknown = JSON.parse(c.input);
    expect(text(parsed)).toBe(c.canonical);
    expect(sha256(c.canonical)).toBe(c.canonical_sha256);
    expect(acceptsAsArguments(c.canonical)).toBe(true);
    const envelope = { ...vectors.envelope, tool_ref: c.tool_ref, arguments: parsed };
    expect(sha256(text(envelope))).toBe(c.action_hash);
  });

  it.each(vectors.reject.map((r) => [r.name, r] as const))('rejects %s', (_name, r) => {
    expect(acceptsAsArguments(r.input)).toBe(false);
  });
});
