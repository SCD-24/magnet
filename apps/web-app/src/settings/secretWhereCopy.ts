import type { SecretSummary } from '@magnet/api-contract/secrets';
import type { Agent } from '../api';
import { secretAgentName } from '../chat/secretRequests';
import type { SecretWhere, WhereComputer } from '../secretWhere';

/** The longest a command's access to a secret lasts (owner question Q5): one constant for all copy. */
export const WINDOW_MINUTES = 10;

/** Shape of a chip's icon; the words carry the meaning, the shape only helps. */
export type ChipIcon = 'shield' | 'check' | 'warning' | 'clock' | 'dash' | 'slash' | 'question';
/** Colour family of a chip's border and icon; the chip text is always the normal text colour. */
export type ChipTone = 'positive' | 'warning' | 'accent' | 'muted';

/** What one state looks like and says. */
export interface StateView {
  chip: string;
  icon: ChipIcon;
  tone: ChipTone;
  short: string;
  /** True when the short sentence is itself a warning: it gets a warning icon and a hidden prefix. */
  shortWarns?: boolean;
  /** A second, always visible warning line. */
  warning?: string;
  /** Always visible text after the short sentence: who is affected and why. */
  body?: string;
  /** The last always visible line, after the fixes: what turning root off does. */
  last?: string;
  details?: string;
}

/** Everything the cell needs to draw one computer line. */
export interface LineView extends StateView {
  title: string;
  /** Ticked agents on the line, for the "Agents:" text and the give-a-computer button. */
  agentIds: string[];
  /** Whether "Give this agent its own computer" belongs on the line. */
  canGiveOwn: boolean;
  /** Whether "Open to all agents" belongs on the line: the shared computer withholds the secret. */
  canOpenToAll: boolean;
}

/** "Can't tell": any state this client does not know, and any state it could not read. */
export const CANT_TELL: StateView = {
  chip: "Can't tell",
  icon: 'question',
  tone: 'muted',
  short: "Magnet couldn't check this just now.",
};

const NOT_USED: StateView = { ...CANT_TELL, chip: 'Not used here', icon: 'dash' };

/** State F: only the server sets it (from P10). */
export const NO_AGENTS_VIEW: StateView = {
  chip: 'Off, no agents ticked',
  icon: 'slash',
  tone: 'muted',
  short: 'No agent can use this secret.',
  details: 'Choose agents in "Edit routing" to turn it on.',
};

/**
 * The plain sentence for a secret with no value or a revoked one (state H); these have no
 * computer lines.
 * @param row - the secret.
 * @returns the sentence, or null for a set secret.
 */
export function statusText(row: SecretSummary): string | null {
  if (row.status === 'pending') return 'Nothing to attach until you set a value.';
  if (row.status === 'revoked') return 'Revoked. No agent can use it.';
  return null;
}

/**
 * "@a", "@a and @b", "@a, @b and @c".
 * @param agents - the agents this client knows.
 * @param ids - agent ids.
 * @returns the names joined for a sentence.
 */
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

/** All agents unchecked: the widest exposure the page shows, so it never looks like a scoped one. */
const OPEN_TO_ALL: StateView = {
  chip: 'Open to all agents',
  icon: 'warning',
  tone: 'warning',
  short: 'Open to every agent here.',
  shortWarns: true,
  details:
    'You left all agents unchecked, so every agent on this computer can use it, including one with root. Check agents to limit it.',
};

function sharedAttached(row: SecretSummary): StateView {
  if (row.agentIds.length === 0) return OPEN_TO_ALL;
  return {
    chip: 'Attached',
    icon: 'check',
    tone: 'positive',
    short: `Used on requests to ${row.host} from this computer.`,
    details:
      'Every ticked agent here gets it automatically. This stops if any agent on this computer gets root. An agent with its own computer keeps it.',
  };
}

/** True when the server left out a root fact and the other one does not already show root. */
function rootUnknown(line: WhereComputer): boolean {
  return line.rootNow === 'unknown' || line.rootBefore === 'unknown';
}

/** Agents named in the always-visible sentence before "and n more". */
const MAX_NAMED_IN_BODY = 3;

/** "@a, @b, @c and 2 more": the names, capped, for a sentence. */
function cappedNames(agents: Agent[], ids: string[]): string {
  if (ids.length <= MAX_NAMED_IN_BODY) return namesOf(agents, ids);
  const shown = ids.slice(0, MAX_NAMED_IN_BODY).map((id) => secretAgentName(agents, id));
  return `${shown.join(', ')} and ${String(ids.length - shown.length)} more`;
}

/** The sentence about turning root off, per cause; none when neither root flag says anything. */
function withheldLast(line: WhereComputer): string | undefined {
  // Root used before wins: turning root off then does not bring the secret back.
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
  // The server did not say whether root is or was used: do not claim there is none.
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
      "Off means Magnet keeps this secret off every request from this computer, so the ticked agents' requests go out without it. It can take up to 30 seconds to take effect.",
  };
}

/** The warning under "Only during a command": another agent with root can use the secret while a command runs. */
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
    // Root on the shared computer does not touch an agent's own computer.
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
    short: 'No ticked agent works on this computer.',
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
  // An own computer is "attached", or "needs_window" for an ask-each-time secret; any other state
  // there (withheld on the shared computer's root rule) is not understood.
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

/**
 * What one computer line shows. A state the server did not send, or one that makes no sense for
 * that kind of computer, shows "Can't tell"; it is never read as attached.
 * @param row - the secret.
 * @param line - the computer, as the server reported it.
 * @param agents - the agents this client knows.
 * @returns the view of the line.
 */
export function lineView(row: SecretSummary, line: WhereComputer, agents: Agent[]): LineView {
  const view = viewOf(row, line, agents);
  const offered = line.kind === 'shared' && GIVE_STATES.includes(line.state);
  return {
    ...view,
    title: titleOf(line, agents),
    agentIds: line.agentIds,
    canGiveOwn: offered && line.agentIds.length > 0 && view !== CANT_TELL,
    canOpenToAll: line.kind === 'shared' && line.state === 'withheld_shared_computer',
  };
}

/**
 * The view of a secret when the server sent no computer lines for it.
 * @param row - the secret.
 * @param agents - the agents this client knows, archived ones included.
 * @returns state J when every ticked agent is archived, else state I.
 */
export function noComputersView(row: SecretSummary, agents: Agent[]): StateView {
  const archived = (id: string): boolean => agents.find((a) => a.id === id)?.status === 'archived';
  const allArchived = row.agentIds.length > 0 && row.agentIds.every(archived);
  return {
    ...NOT_USED,
    short: allArchived ? 'The ticked agents are archived.' : 'No agent has a computer yet.',
  };
}

/**
 * The computer lines in display order: the shared computer first, then own computers by agent name.
 * @param where - the server's answer for one secret.
 * @param agents - the agents this client knows.
 * @returns a sorted copy.
 */
export function orderedLines(where: SecretWhere, agents: Agent[]): WhereComputer[] {
  const rank = (line: WhereComputer): number => (line.kind === 'shared' ? 0 : 1);
  const name = (line: WhereComputer): string => secretAgentName(agents, line.agentIds[0] ?? null);
  return [...where.computers].sort((a, b) => rank(a) - rank(b) || name(a).localeCompare(name(b)));
}

/**
 * The sentence added to "Routing saved." when the saved routing leaves the secret off, or only
 * available during a command, on the shared computer; empty when nothing needs saying.
 * @param where - the state read after the save.
 * @param agents - the agents this client knows.
 * @returns the sentence, or an empty string.
 */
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

/**
 * Whether a set secret is off on the shared computer: some shared line is withheld. Pending and
 * revoked secrets are never reported, and a failed or missing answer is not a warning either.
 * @param row - the secret.
 * @param where - the state the server reported for it, if any.
 * @returns true when the Status cell and the banner should say so.
 */
export function offOnShared(row: SecretSummary, where: SecretWhere | undefined): boolean {
  if (row.status !== 'set' || where?.secretState !== 'ok') return false;
  return where.computers.some(
    (line) => line.kind === 'shared' && line.state === 'withheld_shared_computer',
  );
}

/** Secrets named in the banner before "and n more". */
const BANNER_NAMES = 2;

/**
 * The section banner: which secrets are off on the shared computer.
 * @param names - names of the affected secrets.
 * @returns the sentence, or an empty string when there are none.
 */
export function offBannerText(names: string[]): string {
  const [first, second] = names;
  if (first === undefined) return '';
  if (second === undefined) {
    return `${first} is off on your shared computer. Its ticked agents can't use it there. Each affected secret is marked below with ways to fix it.`;
  }
  const rest = names.length - BANNER_NAMES;
  const list = rest > 0 ? `${first}, ${second} and ${String(rest)} more` : `${first} and ${second}`;
  return `${String(names.length)} secrets are off on your shared computer: ${list}. Their ticked agents can't use them there. Each is marked below with ways to fix it.`;
}

/** Said under the table when the server does not report where secrets work. */
export const ROUTE_ABSENT_TEXT =
  "This server can't tell whether your secrets are sent from the shared computer. A secret limited to certain agents may not be sent from it, or only during a command that asks for it.";
