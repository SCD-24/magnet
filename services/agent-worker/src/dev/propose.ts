import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { loadConfig } from '@magnet/service-kit';
import { Outcome } from '@magnet/guard-proto';
import type { ActionOutcome } from '@magnet/guard-proto';
import { ulid } from 'ulid';
import { configSchema } from '../config.js';
import type { Config } from '../config.js';
import { createGuardClient } from '../guard/client.js';
import type { ProposeInput } from '../guard/client.js';

/** Flags that must be supplied, mapped to their ProposeInput field. */
const REQUIRED_FLAGS = {
  task: 'taskId',
  agent: 'agentId',
  'definition-version': 'definitionVersion',
  'tool-ref': 'toolRef',
  destination: 'destination',
  credential: 'credentialHandle',
  args: 'arguments',
} as const;

/** Parse the --args JSON value, naming the flag on failure. */
function parseJsonArgs(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error('Invalid JSON for --args');
  }
}

/** Parse argv into string flags, enforcing the required ones. */
function readFlags(argv: string[]): Record<string, string | undefined> {
  const names = [...Object.keys(REQUIRED_FLAGS), 'request-id'];
  const options = Object.fromEntries(names.map((n) => [n, { type: 'string' as const }]));
  const { values } = parseArgs({ args: argv, options });
  for (const flag of Object.keys(REQUIRED_FLAGS)) {
    if (typeof values[flag] !== 'string' || values[flag] === '') {
      throw new Error(`Missing required flag --${flag}`);
    }
  }
  return values as Record<string, string | undefined>;
}

/**
 * Parse dev CLI argv into a Guard proposal.
 * @param argv - arguments after the script name.
 * @param newId - request id generator used when --request-id is absent.
 * @returns the parsed proposal.
 * @throws Error naming the missing or invalid flag.
 */
export function parseProposeArgs(argv: string[], newId: () => string = ulid): ProposeInput {
  const values = readFlags(argv);
  const str = (flag: string): string => values[flag] as string;
  return {
    requestId: typeof values['request-id'] === 'string' ? values['request-id'] : newId(),
    taskId: str('task'),
    agentId: str('agent'),
    definitionVersion: str('definition-version'),
    toolRef: str('tool-ref'),
    arguments: parseJsonArgs(str('args')),
    destination: str('destination'),
    credentialHandle: str('credential'),
  };
}

/** Build the Guard client options from config, reading TLS files. */
function clientOptions(config: Config): {
  url: string;
  tls: { cert: Buffer; key: Buffer; ca: Buffer };
} {
  const { GUARD_URL, GUARD_TLS_CERT, GUARD_TLS_KEY, GUARD_TLS_CA } = config;
  if (!GUARD_URL || !GUARD_TLS_CERT || !GUARD_TLS_KEY || !GUARD_TLS_CA) {
    throw new Error('GUARD_URL, GUARD_TLS_CERT, GUARD_TLS_KEY and GUARD_TLS_CA are required');
  }
  return {
    url: GUARD_URL,
    tls: {
      cert: readFileSync(GUARD_TLS_CERT),
      key: readFileSync(GUARD_TLS_KEY),
      ca: readFileSync(GUARD_TLS_CA),
    },
  };
}

/** Format an outcome for display; the result is labelled untrusted. */
export function formatOutcome(out: ActionOutcome): string {
  return [
    `outcome: ${Outcome[out.outcome] ?? out.outcome}`,
    `stage: ${out.stage}`,
    `reason: ${out.reason}`,
    `approval_id: ${out.approvalId}`,
    `result (UNTRUSTED): ${new TextDecoder().decode(out.result)}`,
  ].join('\n');
}

/** argv entries before the CLI flags: node binary and script path. */
const ARGV_PREFIX = 2;

/** Propose one action to the Guard and print the outcome. */
export async function main(argv: string[] = process.argv.slice(ARGV_PREFIX)): Promise<void> {
  const input = parseProposeArgs(argv);
  const client = createGuardClient(clientOptions(loadConfig(configSchema)));
  console.log(formatOutcome(await client.proposeAction(input)));
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  await main();
}
