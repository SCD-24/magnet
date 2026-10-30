import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { createLogger, loadConfig } from '@magnet/service-kit';
import { configSchema } from '../config.js';
import type { Config } from '../config.js';
import { spireEntriesFromConfig } from '../spire-entries.js';
import type { SpireEntries } from '../spire-entries.js';

const SERVICE_NAME = 'agent-runtime';

/** What to do with one agent's SPIRE entry. */
export interface RegisterArgs {
  agentId: string;
  /** True: remove the entry; false: register it. */
  remove: boolean;
}

/**
 * Parse dev CLI argv: `--agent <ulid> [--remove]`.
 * @param argv - arguments after the script name.
 * @returns the parsed request.
 * @throws Error naming the missing flag.
 */
export function parseRegisterArgs(argv: string[]): RegisterArgs {
  const { values } = parseArgs({
    args: argv,
    options: { agent: { type: 'string' }, remove: { type: 'boolean' } },
  });
  if (values.agent === undefined || values.agent === '') {
    throw new Error('Missing required flag --agent');
  }
  return { agentId: values.agent, remove: values.remove === true };
}

/** Register or remove the agent's SPIRE entry. */
export async function registerEntry(args: RegisterArgs, spire: SpireEntries): Promise<void> {
  if (args.remove) await spire.removeAgentEntry(args.agentId);
  else await spire.ensureAgentEntry(args.agentId);
}

/** argv entries before the CLI flags: node binary and script path. */
const ARGV_PREFIX = 2;

/**
 * Register (or with --remove, remove) one agent's SPIRE entry through the runtime's own
 * SPIRE_SERVER_ADDRESS client, as agent-runtime does for each agent.
 * @param argv - CLI flags.
 * @param config - holds SPIRE_SERVER_ADDRESS and LOG_LEVEL.
 * @throws Error when SPIRE_SERVER_ADDRESS is unset (the client would silently do nothing).
 */
export async function main(
  argv: string[] = process.argv.slice(ARGV_PREFIX),
  config: Pick<Config, 'SPIRE_SERVER_ADDRESS' | 'LOG_LEVEL'> = loadConfig(configSchema),
): Promise<void> {
  const args = parseRegisterArgs(argv);
  if (config.SPIRE_SERVER_ADDRESS === undefined) throw new Error('SPIRE_SERVER_ADDRESS is unset');
  const logger = createLogger(SERVICE_NAME, config.LOG_LEVEL);
  await registerEntry(args, spireEntriesFromConfig(config, logger));
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  await main();
}
