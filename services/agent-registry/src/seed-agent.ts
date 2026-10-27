import { pathToFileURL } from 'node:url';
import {
  DEFAULT_INSTRUCTIONS,
  DEFAULT_MODEL,
  buildDefaultAgentSpec,
} from '@magnet/api-contract/agent-defaults';
import { withUserContext } from '@magnet/db';
import { ulid } from 'ulid';
import pg from 'pg';
import { syncFirstPartyGrants } from './first-party-grants.js';
import { validateSpec } from './spec/validate.js';
import type { AgentSpec } from './spec/validate.js';

export { DEFAULT_INSTRUCTIONS };

const USERNAME_PATTERN = /^[a-z0-9-]+$/;
const SUFFIX_PATTERN = /^[a-z0-9-]+$/;
const USAGE =
  'usage: seed:agent --username <u> --suffix <s> [--instructions <text>] [--model provider:model]';
/** Model used when --model is not given (`provider:model`; shared with the automatic first agent). */
export const DEFAULT_MODEL_ARG = `${DEFAULT_MODEL.provider}:${DEFAULT_MODEL.id}`;
const SEED_FLAGS = ['--username', '--suffix', '--instructions', '--model'];

/** Parsed seed arguments. */
export interface SeedArgs {
  username: string;
  suffix: string;
  instructions: string;
  model: { provider: string; id: string };
}

/**
 * Split `provider:model` on the first ':'.
 * @param value - model argument.
 * @returns provider and model id.
 * @throws Error when either side is empty.
 */
export function parseModelArg(value: string): { provider: string; id: string } {
  const at = value.indexOf(':');
  const provider = at < 0 ? '' : value.slice(0, at);
  const id = at < 0 ? '' : value.slice(at + 1);
  if (provider === '' || id === '') throw new Error(`--model must be provider:model; ${USAGE}`);
  return { provider, id };
}

/**
 * Build the schema-valid agent definition spec for a seeded agent.
 * @param handle - agent handle (used as name).
 * @param args - validated seed arguments.
 * @returns the validated spec.
 * @throws ConnectError InvalidArgument when the spec violates the schema.
 */
export function buildSeedSpec(handle: string, args: SeedArgs): AgentSpec {
  return validateSpec(
    buildDefaultAgentSpec({ name: handle, instructions: args.instructions, model: args.model }),
  );
}

/** Each flag is followed by exactly one value. */
const ARG_STRIDE = 2;
const FLAG_PREFIX = '--';
/** argv[0] is node, argv[1] the script; user arguments follow. */
const ARGV_USER_START = 2;

/**
 * Parse and validate seed-agent CLI arguments.
 * @param argv - arguments after the script name.
 * @returns validated arguments.
 * @throws Error on missing, unknown or malformed arguments.
 */
export function parseSeedArgs(argv: string[]): SeedArgs {
  const values = new Map<string, string>();
  for (let i = 0; i < argv.length; i += ARG_STRIDE) {
    const key = argv[i] ?? '';
    const value = argv[i + 1];
    if (!SEED_FLAGS.includes(key) || value === undefined) {
      throw new Error(`invalid argument ${key}; ${USAGE}`);
    }
    values.set(key.slice(FLAG_PREFIX.length), value);
  }
  const username = values.get('username') ?? '';
  const suffix = values.get('suffix') ?? '';
  if (!USERNAME_PATTERN.test(username))
    throw new Error(`--username required ([a-z0-9-]); ${USAGE}`);
  if (!SUFFIX_PATTERN.test(suffix)) throw new Error(`--suffix required ([a-z0-9-]); ${USAGE}`);
  const instructions = values.get('instructions') ?? DEFAULT_INSTRUCTIONS;
  if (instructions.trim() === '') throw new Error('--instructions must not be empty');
  const model = parseModelArg(values.get('model') ?? DEFAULT_MODEL_ARG);
  return { username, suffix, instructions, model };
}

/**
 * Look up a user id by username. registry."user" is FORCE RLS keyed on app.user_id;
 * the only username-agnostic path is the registry_owner identity_link policy, so the
 * lookup runs under SET LOCAL ROLE registry_owner (the connecting role must be
 * allowed to SET ROLE, e.g. the migrator).
 */
async function findUserId(pool: pg.Pool, username: string): Promise<string> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE registry_owner');
    const res = await client.query<{ id: string }>(
      'SELECT id FROM registry."user" WHERE username = $1',
      [username],
    );
    await client.query('COMMIT');
    const row = res.rows[0];
    if (row === undefined) throw new Error(`user ${username} not found; log in once first`);
    return row.id;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Seed one active coordinator agent for an existing user in a single transaction.
 * @param pool - pg pool (role must be able to SET ROLE registry_owner).
 * @param args - validated arguments.
 * @returns the new agent id and handle.
 */
export async function seedAgent(
  pool: pg.Pool,
  args: SeedArgs,
): Promise<{ agentId: string; handle: string }> {
  const userId = await findUserId(pool, args.username);
  const agentId = ulid();
  const handle = `${args.username}-${args.suffix}`;
  const spec = buildSeedSpec(handle, args);
  await withUserContext(pool, userId, async (c) => {
    await c.query(
      'INSERT INTO registry.agent (id, owner_id, handle, status, active_definition_version) VALUES ($1, $2, $3, $4, 1)',
      [agentId, userId, handle, 'active'],
    );
    await c.query(
      'INSERT INTO registry.agent_definition (agent_id, version, spec, created_at, created_by) VALUES ($1, 1, $2, now(), $3)',
      [agentId, JSON.stringify(spec), 'seed-agent'],
    );
    await syncFirstPartyGrants(c, agentId, userId, 1, null);
    await c.query(
      'UPDATE registry."user" SET default_agent_id = $1 WHERE id = $2 AND default_agent_id IS NULL',
      [agentId, userId],
    );
  });
  return { agentId, handle };
}

async function main(): Promise<void> {
  const args = parseSeedArgs(process.argv.slice(ARGV_USER_START));
  const url = process.env.DATABASE_URL;
  if (url === undefined || url === '') throw new Error('DATABASE_URL is required');
  const pool = new pg.Pool({ connectionString: url });
  try {
    const out = await seedAgent(pool, args);
    process.stdout.write(`${JSON.stringify(out)}\n`);
  } finally {
    await pool.end();
  }
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  await main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
