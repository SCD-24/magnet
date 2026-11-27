/** Most sections a user can have. */
export const MAX_SECTIONS = 10;

/** Longest section name, in characters, after trimming. */
export const MAX_SECTION_NAME = 40;

/** Storage key: `magnet.rail.sections.<scope>` (same prefix as the id lists in railPrefs.ts). */
export function sectionsKey(scope: string): string {
  return `magnet.rail.sections.${scope}`;
}

/** One user-made group of agents in the rail. */
export interface RailSection {
  id: string;
  name: string;
  /** Whether the group is expanded in the rail. */
  open: boolean;
  /** Agent ids in the group; an agent is in at most one section. */
  agentIds: string[];
}

/** Everything stored for the sections of one user. */
export interface RailSectionsState {
  v: 1;
  sections: RailSection[];
}

/** The state of a user with no sections. */
export const EMPTY_SECTIONS: RailSectionsState = { v: 1, sections: [] };

/** Result of checking a section name: the trimmed name, or the message to show under the field. */
export type NameCheck = { ok: true; name: string } | { ok: false; error: string };

function isSection(value: unknown): value is RailSection {
  if (typeof value !== 'object' || value === null) return false;
  const s = value as Record<string, unknown>;
  return (
    typeof s.id === 'string' &&
    s.id !== '' &&
    typeof s.name === 'string' &&
    typeof s.open === 'boolean' &&
    Array.isArray(s.agentIds) &&
    s.agentIds.every((id) => typeof id === 'string')
  );
}

/** Keeps the first section per id and the first section per agent, and caps the count. */
function normalise(sections: RailSection[]): RailSectionsState {
  const seenSections = new Set<string>();
  const seenAgents = new Set<string>();
  const kept: RailSection[] = [];
  for (const section of sections) {
    if (seenSections.has(section.id) || kept.length >= MAX_SECTIONS) continue;
    seenSections.add(section.id);
    const agentIds = section.agentIds.filter((id) => !seenAgents.has(id) && seenAgents.add(id));
    kept.push({ ...section, agentIds });
  }
  return { v: 1, sections: kept };
}

/**
 * Reads the stored sections; missing, corrupt, wrong-shaped or unavailable storage reads as no sections.
 * @param scope - who the sections belong to (the username).
 * @returns the stored state, or an empty one.
 */
export function loadSections(scope: string): RailSectionsState {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(sectionsKey(scope)) ?? 'null');
    if (typeof parsed !== 'object' || parsed === null) return EMPTY_SECTIONS;
    const { v, sections } = parsed as Record<string, unknown>;
    if (v !== 1 || !Array.isArray(sections)) return EMPTY_SECTIONS;
    return normalise(sections.filter(isSection));
  } catch {
    return EMPTY_SECTIONS;
  }
}

/**
 * Stores the sections; a storage failure (quota, private mode) does not throw.
 * @param scope - who the sections belong to.
 * @param state - the state to persist.
 * @returns false when the write failed; the sections then stay in memory for this session.
 */
export function saveSections(scope: string, state: RailSectionsState): boolean {
  try {
    window.localStorage.setItem(sectionsKey(scope), JSON.stringify(state));
    return true;
  } catch {
    return false;
  }
}

/**
 * Checks a section name: 1 to 40 characters after trimming, unique ignoring case, at most 10 sections.
 * @param name - what the user typed.
 * @param state - the current sections.
 * @param ignoreId - the section being renamed, which may keep its own name.
 * @returns the trimmed name, or the error to show.
 */
export function validateName(name: string, state: RailSectionsState, ignoreId?: string): NameCheck {
  const trimmed = name.trim();
  if (trimmed === '') return { ok: false, error: 'Enter a name.' };
  if (trimmed.length > MAX_SECTION_NAME) {
    return { ok: false, error: `Use ${MAX_SECTION_NAME} characters or fewer.` };
  }
  const lower = trimmed.toLowerCase();
  const clash = state.sections.some((s) => s.id !== ignoreId && s.name.toLowerCase() === lower);
  if (clash) return { ok: false, error: `You already have a section called "${trimmed}".` };
  if (ignoreId === undefined && state.sections.length >= MAX_SECTIONS) {
    return { ok: false, error: `You can have up to ${MAX_SECTIONS} sections.` };
  }
  return { ok: true, name: trimmed };
}

let counter = 0;
function newId(): string {
  const c = globalThis.crypto as Crypto | undefined;
  if (typeof c?.randomUUID === 'function') return c.randomUUID();
  counter += 1;
  return `s${Date.now()}-${counter}`;
}

/**
 * Adds an empty, open section at the end.
 * @param state - the current sections.
 * @param name - a name that passed validateName.
 * @param id - optional id (tests); random otherwise.
 * @returns the new state, or the same state when the name or the count is not allowed.
 */
export function createSection(
  state: RailSectionsState,
  name: string,
  id: string = newId(),
): RailSectionsState {
  const check = validateName(name, state);
  if (!check.ok) return state;
  const section: RailSection = { id, name: check.name, open: true, agentIds: [] };
  return { v: 1, sections: [...state.sections, section] };
}

/**
 * Renames a section.
 * @param state - the current sections.
 * @param id - the section to rename.
 * @param name - the new name.
 * @returns the new state, or the same state when the name is not allowed or the id is unknown.
 */
export function renameSection(
  state: RailSectionsState,
  id: string,
  name: string,
): RailSectionsState {
  const check = validateName(name, state, id);
  if (!check.ok || !state.sections.some((s) => s.id === id)) return state;
  return {
    v: 1,
    sections: state.sections.map((s) => (s.id === id ? { ...s, name: check.name } : s)),
  };
}

/**
 * Deletes a section; its agents are in no section afterwards (they show under Teammates).
 * @param state - the current sections.
 * @param id - the section to delete.
 * @returns the new state.
 */
export function deleteSection(state: RailSectionsState, id: string): RailSectionsState {
  return { v: 1, sections: state.sections.filter((s) => s.id !== id) };
}

/**
 * Moves a section one place up or down; at an end, nothing changes.
 * @param state - the current sections.
 * @param id - the section to move.
 * @param direction - up is towards the top of the rail.
 * @returns the new state, or the same state at an end or for an unknown id.
 */
export function moveSection(
  state: RailSectionsState,
  id: string,
  direction: 'up' | 'down',
): RailSectionsState {
  const from = state.sections.findIndex((s) => s.id === id);
  const to = direction === 'up' ? from - 1 : from + 1;
  if (from < 0 || to < 0 || to >= state.sections.length) return state;
  const sections = [...state.sections];
  [sections[from], sections[to]] = [sections[to]!, sections[from]!];
  return { v: 1, sections };
}

/**
 * Opens or closes a section.
 * @param state - the current sections.
 * @param id - the section.
 * @param open - whether it is expanded.
 * @returns the new state.
 */
export function setSectionOpen(
  state: RailSectionsState,
  id: string,
  open: boolean,
): RailSectionsState {
  return { v: 1, sections: state.sections.map((s) => (s.id === id ? { ...s, open } : s)) };
}

/**
 * Puts an agent in a section (removing it from any other) or in none.
 * @param state - the current sections.
 * @param agentId - the agent.
 * @param sectionId - the target section, or null for no section.
 * @returns the new state; an unknown target section leaves the agent in no section.
 */
export function moveAgent(
  state: RailSectionsState,
  agentId: string,
  sectionId: string | null,
): RailSectionsState {
  return {
    v: 1,
    sections: state.sections.map((s) => {
      const rest = s.agentIds.filter((id) => id !== agentId);
      return s.id === sectionId ? { ...s, agentIds: [...rest, agentId] } : { ...s, agentIds: rest };
    }),
  };
}

/**
 * Drops agent ids that are in neither the agents list nor the archived list (deleted agents).
 * Hidden and archived agents keep their section.
 * @param state - the current sections.
 * @param agentIds - ids of the active agents.
 * @param archivedIds - ids of the archived agents.
 * @returns the new state, or the same object when nothing was dropped.
 */
export function pruneUnknown(
  state: RailSectionsState,
  agentIds: ReadonlySet<string>,
  archivedIds: ReadonlySet<string>,
): RailSectionsState {
  const known = (id: string): boolean => agentIds.has(id) || archivedIds.has(id);
  if (state.sections.every((s) => s.agentIds.every(known))) return state;
  return {
    v: 1,
    sections: state.sections.map((s) => ({ ...s, agentIds: s.agentIds.filter(known) })),
  };
}
