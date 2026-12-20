import type { AllowEntry, Bundle, GateApi, OutboundTool } from '../gateApi';

export interface PreflightEntry {
  taskId: string;
  agentId: string;
  handle: string;
  tools: OutboundTool[];
  entries: AllowEntry[];
  bundles: Bundle[];
}

export interface PreflightOption {
  key: string;
  label: string;
  detail: string;
  hosts: string[];
}

export function siteNames(hosts: string[], bundles: Bundle[]): string[] {
  const named = hosts.map((host) => bundles.find((b) => b.hosts.includes(host))?.name ?? host);
  return [...new Set(named)];
}

const coversAgent = (entry: AllowEntry, agentId: string): boolean =>
  entry.agentId === null || entry.agentId === agentId;

export function alreadyAllowed({ entries, bundles, agentId }: PreflightEntry): string[] {
  const hosts = entries.filter((e) => coversAgent(e, agentId)).map((e) => e.host);
  return siteNames(hosts, bundles);
}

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
