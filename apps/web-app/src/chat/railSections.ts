export const MAX_SECTIONS = 10;

export const MAX_SECTION_NAME = 40;

export function sectionsKey(scope: string): string {
  return `magnet.rail.sections.${scope}`;
}

export interface RailSection {
  id: string;
  name: string;
  open: boolean;
  agentIds: string[];
}

export interface RailSectionsState {
  v: 1;
  sections: RailSection[];
}

export const EMPTY_SECTIONS: RailSectionsState = { v: 1, sections: [] };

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

export function saveSections(scope: string, state: RailSectionsState): boolean {
  try {
    window.localStorage.setItem(sectionsKey(scope), JSON.stringify(state));
    return true;
  } catch {
    return false;
  }
}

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

export function deleteSection(state: RailSectionsState, id: string): RailSectionsState {
  return { v: 1, sections: state.sections.filter((s) => s.id !== id) };
}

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

export function setSectionOpen(
  state: RailSectionsState,
  id: string,
  open: boolean,
): RailSectionsState {
  return { v: 1, sections: state.sections.map((s) => (s.id === id ? { ...s, open } : s)) };
}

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
