import type { AllowEntry, Bundle, GateApi, OutboundTool } from '../gateApi';

/** What a pre-flight card shows for one agent in one run. */
export interface PreflightEntry {
  taskId: string;
  agentId: string;
  handle: string;
  tools: OutboundTool[];
  entries: AllowEntry[];
  bundles: Bundle[];
}

/** One thing the user can pre-approve; each host becomes one run grant. */
export interface PreflightOption {
  key: string;
  label: string;
  /** Where it reaches, by bundle name where one names it. */
  detail: string;
  hosts: string[];
}

/**
 * Hosts as the user named them: a bundle's name where one holds the host, else the host.
 * @param hosts - exact hosts.
 * @param bundles - the user's bundles.
 * @returns the distinct names.
 */
export function siteNames(hosts: string[], bundles: Bundle[]): string[] {
  const named = hosts.map((host) => bundles.find((b) => b.hosts.includes(host))?.name ?? host);
  return [...new Set(named)];
}

const coversAgent = (entry: AllowEntry, agentId: string): boolean =>
  entry.agentId === null || entry.agentId === agentId;

/**
 * What the entry's allowlist already covers: no grant is needed for these.
 * @param entry - the card's data.
 * @returns the names.
 */
export function alreadyAllowed({ entries, bundles, agentId }: PreflightEntry): string[] {
  const hosts = entries.filter((e) => coversAgent(e, agentId)).map((e) => e.host);
  return siteNames(hosts, bundles);
}

/**
 * The tools, bundles and allowlist entries that a run grant would add something to. A tool with no
 * named site has nothing to grant: each new site asks. Nothing here predicts a host.
 * @param entry - the card's data.
 * @returns the options.
 */
export function preflightOptions(entry: PreflightEntry): PreflightOption[] {
  const { tools, entries, bundles, agentId } = entry;
  const fromTools = tools
    .filter((tool) => tool.hosts.length > 0)
    .map((tool) => ({
      key: `tool:${tool.toolId}`,
      label: tool.name,
      detail: siteNames(tool.hosts, bundles).join(', '),
      hosts: tool.hosts,
    }));
  const fromBundles = bundles
    .filter((bundle) => !bundle.allowed)
    .map((b) => ({ key: `bundle:${b.id}`, label: b.name, detail: '', hosts: b.hosts }));
  const fromEntries = entries
    .filter((e) => !coversAgent(e, agentId))
    .map((e) => ({ key: `allow:${e.id}`, label: e.host, detail: '', hosts: [e.host] }));
  return [...fromTools, ...fromBundles, ...fromEntries];
}

/** Everything a card needs, or null for a task that shows none. Each run and agent shows once. */
export async function loadPreflight(
  gate: GateApi,
  taskId: string,
  agentId: string,
  seenRuns: Set<string>,
): Promise<PreflightEntry | null> {
  const run = await gate.taskRun(taskId);
  if (!run.open || !run.runId) return null;
  const key = `${run.runId}:${agentId}`;
  if (seenRuns.has(key)) return null;
  seenRuns.add(key);
  const [out, allow, listed] = await Promise.all([
    gate.outbound(),
    gate.listAllow(),
    gate.listBundles(),
  ]);
  const agent = out.agents.find((candidate) => candidate.agentId === agentId);
  if (!agent) return null;
  const { handle, tools } = agent;
  return { taskId, agentId, handle, tools, entries: allow.entries, bundles: listed.bundles };
}
