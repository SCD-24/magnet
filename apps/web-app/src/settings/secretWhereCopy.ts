import type { SecretSummary } from '@magnet/api-contract/secrets';
import type { Agent } from '../api';
import { secretAgentName } from '../chat/secretRequests';
import type { SecretWhere, WhereComputer } from '../secretWhere';

export const WINDOW_MINUTES = 10;

export type ChipIcon = 'shield' | 'check' | 'warning' | 'clock' | 'dash' | 'slash' | 'question';
export type ChipTone = 'positive' | 'warning' | 'accent' | 'muted';

export interface StateView {
  chip: string;
  icon: ChipIcon;
  tone: ChipTone;
  short: string;
  shortWarns?: boolean;
  warning?: string;
  body?: string;
  last?: string;
  details?: string;
}

export interface LineView extends StateView {
  title: string;
  agentIds: string[];
  canGiveOwn: boolean;
  canCheckAll: boolean;
}

export const CANT_TELL: StateView = {
  chip: "Can't tell",
  icon: 'question',
  tone: 'muted',
  short: "Magnet couldn't check this just now.",
};

const NOT_USED: StateView = { ...CANT_TELL, chip: 'Not in use', icon: 'dash' };

export const NO_AGENTS_VIEW: StateView = {
  chip: 'No agents',
  icon: 'slash',
  tone: 'muted',
  short: 'No agent can use this secret.',
  details: 'No agent can use this secret until you check agents. Check them in "Edit routing".',
};

export function statusText(row: SecretSummary): string | null {
  if (row.status === 'pending') return 'Nothing to attach until you set a value.';
  if (row.status === 'revoked') return 'Revoked. No agent can use it.';
  return null;
}

export function namesOf(agents: Agent[], ids: string[]): string {
  const names = ids.map((id) => secretAgentName(agents, id));
  const last = names.pop();
  if (last === undefined) return '';
  return names.length === 0 ? last : `${names.join(', ')} and ${last}`;
}

function ownView(row: SecretSummary, line: WhereComputer, agents: Agent[]): StateView {
  const who = namesOf(agents, line.agentIds);
  const only =
    line.agentIds.length === 1 ? `${who} is the only agent` : `${who} are the only agents`;
  const everything = row.pathPrefixes.length === 0;
  return {
    chip: 'Attached',
    icon: 'shield',
    tone: 'positive',
    short: everything
      ? `Used on every request to ${row.host}.`
      : `Used on requests to ${row.host} under the paths you set.`,
    details: `${only} on this computer, so no other agent can reach this secret.`,
  };
}

function rootUnknown(line: WhereComputer): boolean {
  return line.rootNow === 'unknown' || line.rootBefore === 'unknown';
}

const MAX_NAMED_IN_BODY = 3;

function cappedNames(agents: Agent[], ids: string[]): string {
  if (ids.length <= MAX_NAMED_IN_BODY) return namesOf(agents, ids);
  const shown = ids.slice(0, MAX_NAMED_IN_BODY).map((id) => secretAgentName(agents, id));
  return `${shown.join(', ')} and ${String(ids.length - shown.length)} more`;
}

function sharedAttached(row: SecretSummary): StateView {
  if (row.agentIds.length === 0) return CANT_TELL;
  return {
    chip: 'Attached',
    icon: 'check',
    tone: 'positive',
    short: `Used on requests to ${row.host} from this computer.`,
    details:
      'Every checked agent here gets it automatically. This stops if any agent on this computer gets root. An agent with its own computer keeps it.',
  };
}

function withheldLast(line: WhereComputer): string | undefined {
  if (line.rootBefore === true) return 'Turning root off does not bring it back.';
  if (line.rootNow === true && line.rootBefore === false) {
    return 'If you turn root off for every agent here, it comes back.';
  }
  if (rootUnknown(line)) return 'Turning root off may not bring it back.';
  return undefined;
}

function withheldShort(line: WhereComputer): string {
  if (line.rootBefore === true) return 'Root was used on this computer.';
  if (line.rootNow === true && line.rootBefore === false) {
    return 'An agent on this computer has root turned on.';
  }
  if (rootUnknown(line)) return 'Root may be on or may have been used on this computer.';
  return 'Not sent from this computer.';
}

function withheldView(row: SecretSummary, line: WhereComputer, agents: Agent[]): StateView {
  const who = cappedNames(agents, line.agentIds);
  return {
    ...{ chip: 'Off on this computer', icon: 'warning', tone: 'warning', shortWarns: true },
    short: withheldShort(line),
    body: `${who} can't use ${row.name} here. Magnet doesn't send a secret limited to certain agents from a computer shared with root, because root can pretend to be another agent.`,
    last: withheldLast(line),
    details:
      "Off means Magnet keeps this secret off every request from this computer, so the checked agents' requests go out without it. It can take up to 30 seconds to take effect.",
  };
}

const ROOT_CAN_USE =
  'Another agent with root on this computer can also use it while the command runs.';

function rootWarning(line: WhereComputer): string | undefined {
  if (line.rootNow === true) return ROOT_CAN_USE;
  if (line.rootBefore === true) return `Root was used on this computer. ${ROOT_CAN_USE}`;
  if (rootUnknown(line)) {
    return "Magnet couldn't tell whether root is or was used here. If an agent has root, it can also use it while the command runs.";
  }
  return undefined;
}

function windowView(line: WhereComputer, agents: Agent[]): StateView {
  const list = namesOf(agents, line.agentIds);
  const minutes = String(WINDOW_MINUTES);
  return {
    ...{ chip: 'Only during a command', icon: 'clock', tone: 'accent' },
    short: 'Only during a command that asks for it.',
    warning: line.kind === 'own' ? undefined : rootWarning(line),
    details: `${list} get it only for a command they run with this secret, or for a request they send through Magnet. Any other request from this computer goes out without it. A command's access ends when the command ends, or after ${minutes} minutes at most.`,
  };
}

function notUsedView(row: SecretSummary, line: WhereComputer, agents: Agent[]): StateView {
  const elsewhere = row.agentIds.filter((id) => !line.agentIds.includes(id));
  const where =
    elsewhere.length > 0 ? ` ${namesOf(agents, elsewhere)} work on other computers.` : '';
  return {
    ...NOT_USED,
    tone: 'muted',
    short: 'No checked agent works on this computer.',
    details: `Agents on this computer don't get this secret.${where}`,
  };
}

function sharedView(row: SecretSummary, line: WhereComputer, agents: Agent[]): StateView {
  if (line.state === 'attached') return sharedAttached(row);
  if (line.state === 'withheld_shared_computer') return withheldView(row, line, agents);
  if (line.state === 'needs_window') return windowView(line, agents);
  if (line.state === 'secret_not_attached_to_you') return notUsedView(row, line, agents);
  return CANT_TELL;
}

function viewOf(row: SecretSummary, line: WhereComputer, agents: Agent[]): StateView {
  if (line.kind === 'shared') return sharedView(row, line, agents);
  if (line.kind === 'own' && line.state === 'attached') return ownView(row, line, agents);
  if (line.kind === 'own' && line.state === 'needs_window') return windowView(line, agents);
  return CANT_TELL;
}

function titleOf(line: WhereComputer, agents: Agent[]): string {
  if (line.kind === 'shared') return 'Shared computer';
  const first = line.agentIds[0];
  if (line.kind === 'own' && first !== undefined)
    return `${secretAgentName(agents, first)}'s own computer`;
  return 'Computer';
}

const GIVE_STATES: ReadonlyArray<WhereComputer['state']> = [
  'attached',
  'withheld_shared_computer',
  'needs_window',
];

export function lineView(row: SecretSummary, line: WhereComputer, agents: Agent[]): LineView {
  const view = viewOf(row, line, agents);
  const offered = line.kind === 'shared' && GIVE_STATES.includes(line.state);
  return {
    ...view,
    title: titleOf(line, agents),
    agentIds: line.agentIds,
    canGiveOwn: offered && line.agentIds.length > 0 && view !== CANT_TELL,
    canCheckAll: line.kind === 'shared' && line.state === 'withheld_shared_computer',
  };
}

export function noComputersView(row: SecretSummary, agents: Agent[]): StateView {
  const archived = (id: string): boolean => agents.find((a) => a.id === id)?.status === 'archived';
  const allArchived = row.agentIds.length > 0 && row.agentIds.every(archived);
  return {
    ...NOT_USED,
    short: allArchived
      ? 'Only archived agents are checked. Check an active agent in Edit routing to use this secret.'
      : 'The agents you checked have no computer yet, so nothing uses this secret.',
  };
}

export function orderedLines(where: SecretWhere, agents: Agent[]): WhereComputer[] {
  const rank = (line: WhereComputer): number => (line.kind === 'shared' ? 0 : 1);
  const name = (line: WhereComputer): string => secretAgentName(agents, line.agentIds[0] ?? null);
  return [...where.computers].sort((a, b) => rank(a) - rank(b) || name(a).localeCompare(name(b)));
}

export function savedNote(where: SecretWhere | undefined, agents: Agent[]): string {
  const shared = where?.computers.find((line) => line.kind === 'shared');
  if (!shared || shared.agentIds.length === 0) return '';
  const who = namesOf(agents, shared.agentIds);
  if (shared.state === 'needs_window') {
    return `${who} now gets it only during a command on the shared computer.`;
  }
  if (shared.state === 'withheld_shared_computer') {
    return `${who} can't use it on the shared computer.`;
  }
  return '';
}

export function offOnShared(row: SecretSummary, where: SecretWhere | undefined): boolean {
  if (row.status !== 'set' || where?.secretState !== 'ok') return false;
  return where.computers.some(
    (line) => line.kind === 'shared' && line.state === 'withheld_shared_computer',
  );
}

const BANNER_NAMES = 2;

export function offBannerText(names: string[]): string {
  const [first, second] = names;
  if (first === undefined) return '';
  if (second === undefined) {
    return `${first} is off on your shared computer. Its checked agents can't use it there. Each affected secret is marked below with ways to fix it.`;
  }
  const rest = names.length - BANNER_NAMES;
  const list = rest > 0 ? `${first}, ${second} and ${String(rest)} more` : `${first} and ${second}`;
  return `${String(names.length)} secrets are off on your shared computer: ${list}. Their checked agents can't use them there. Each is marked below with ways to fix it.`;
}

export const ROUTE_ABSENT_TEXT =
  "This server can't tell whether your secrets are sent from the shared computer. A secret limited to certain agents may not be sent from it, or only during a command that asks for it.";
