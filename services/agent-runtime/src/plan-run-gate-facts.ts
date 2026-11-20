import type { RepoFacts } from './plan-run-client.js';
import type { GateFacts } from './plan-run-store.js';
import { cleanHead } from './plan-run-text.js';

/** Most entries of a path list the gate passes on. */
export const GATE_LIST_MAX = 50;
/** Most characters of one entry of a path list. */
export const GATE_ENTRY_MAX = 300;
/** Skip markers `devflow changes` lists at most; a list this long may have been cut. */
export const GATE_SKIP_MARKERS_CUT = 200;

const SHA1 = /^[0-9a-f]{40}$/;
const CONTROL = /[\p{Cc}\u2028\u2029]/gu;

/**
 * Facts that prove nothing: every clause the VM decides fails.
 */
export const UNPROVEN_FACTS: GateFacts = {
  ...{ base_is_ancestor: false, remote_base_sha: '', changes_base_sha: '' },
  ...{ base_on_remote_base: false, check_files: [], skip_markers: [], changes_truncated: true },
  ...{ secrets_clean: false, secrets_count: 0 },
};

type Doc = Record<string, unknown>;

/**
 * One path of a VM document as the gate keeps it: control characters, NUL and lone surrogates
 * removed, cut to GATE_ENTRY_MAX characters.
 * @param text - the VM's text.
 * @returns the cleaned entry.
 */
export function cleanEntry(text: string): string {
  return cleanHead(text.replace(CONTROL, ''), GATE_ENTRY_MAX);
}

function isDoc(value: unknown): value is Doc {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The `--machine` document's data when the document parses and says exit 0; else undefined. */
function machineData(json: string, exit: number): Doc | undefined {
  const doc = parsed(json);
  const data = doc?.['data'];
  return exit === 0 && doc?.['exit'] === 0 && isDoc(data) ? data : undefined;
}

function parsed(json: string): Doc | undefined {
  try {
    const value: unknown = JSON.parse(json);
    return isDoc(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function texts(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.every((v) => typeof v === 'string') ? (value as string[]) : undefined;
}

const cut = (list: string[]) => list.slice(0, GATE_LIST_MAX).map(cleanEntry);

/**
 * The change facts out of `devflow changes --machine`: its check files and skip markers, each
 * list cleaned and cut. A document that is empty, does not parse, has the wrong shape or did not
 * exit 0 gives no lists and a cut change list; so does a list the tool says it cut, or a skip
 * marker list as long as the tool's own cap.
 * @param json - the document the VM sent.
 * @param exit - the exit the VM reported.
 * @returns check_files, skip_markers and changes_truncated.
 */
export function changeFacts(
  json: string,
  exit: number,
): Pick<GateFacts, 'check_files' | 'skip_markers' | 'changes_truncated'> {
  const data = machineData(json, exit);
  const files = texts(data?.['checkFiles']);
  const marks = texts(data?.['skipMarkers']);
  const truncated = data?.['truncated'];
  if (files === undefined || marks === undefined || typeof truncated !== 'boolean') {
    return { check_files: [], skip_markers: [], changes_truncated: true };
  }
  const cutHere = truncated || marks.length >= GATE_SKIP_MARKERS_CUT;
  return { check_files: cut(files), skip_markers: cut(marks), changes_truncated: cutHere };
}

/**
 * The secret facts out of `devflow secrets --machine`: clean only when the VM and the document
 * both say exit 0 and the findings are an empty list; the count is the findings listed.
 * @param json - the document the VM sent.
 * @param exit - the exit the VM reported (-1 when it could not compute the document).
 * @returns secrets_clean and secrets_count.
 */
export function secretFacts(
  json: string,
  exit: number,
): Pick<GateFacts, 'secrets_clean' | 'secrets_count'> {
  const doc = parsed(json);
  const data = doc?.['data'];
  const findings = isDoc(data) && Array.isArray(data['findings']) ? data['findings'] : undefined;
  const clean = exit === 0 && doc?.['exit'] === 0 && findings?.length === 0;
  return { secrets_clean: clean, secrets_count: findings?.length ?? 0 };
}

const sha = (value: unknown) => (typeof value === 'string' && SHA1.test(value) ? value : '');

/**
 * The facts a gate run sends to the store, out of the VM's answer. A malformed value only makes
 * the gate stricter: a sha that is not 40 hex digits is unknown, and the base is never an
 * ancestor of a plan without a base sha.
 * @param facts - the VM's answer.
 * @param hasBase - whether the plan has a base sha.
 * @returns the facts.
 */
export function gateFacts(facts: RepoFacts, hasBase: boolean): GateFacts {
  return {
    ...{ base_is_ancestor: hasBase && facts.baseIsAncestor === true },
    ...{ remote_base_sha: sha(facts.remoteBaseSha), changes_base_sha: sha(facts.changesBaseSha) },
    ...{ base_on_remote_base: facts.baseOnRemoteBase === true },
    ...changeFacts(facts.changesJson, facts.changesExit),
    ...secretFacts(facts.secretsJson, facts.secretsExit),
  };
}
