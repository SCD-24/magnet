import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import {
  createSection,
  deleteSection,
  loadSections,
  moveAgent,
  moveSection,
  pruneUnknown,
  renameSection,
  saveSections,
  setSectionOpen,
  validateName,
  type NameCheck,
  type RailSectionsState,
} from './railSections';

/** The sections of the rail and the actions that change them. */
export interface RailSections {
  state: RailSectionsState;
  /** Checks a name for a new section, or for renaming `ignoreId`. */
  check: (name: string, ignoreId?: string) => NameCheck;
  /** Adds a section; returns its id, or null when the name or the count is not allowed. */
  create: (name: string) => string | null;
  rename: (id: string, name: string) => void;
  remove: (id: string) => void;
  move: (id: string, direction: 'up' | 'down') => void;
  setOpen: (id: string, open: boolean) => void;
  /** Puts an agent in a section, or in none when `sectionId` is null. */
  assign: (agentId: string, sectionId: string | null) => void;
  /** True while the browser refuses to store the sections: they last for this session only. */
  saveFailed: boolean;
}

/**
 * Client-only user-made sections of the agent rail, persisted per user in localStorage.
 * @param scope - who the sections belong to (the username).
 * @param agentIds - ids of the active agents (hidden ones included).
 * @param archivedIds - ids of the archived agents. An id in neither list is dropped from its section;
 * while both lists are empty (agents not loaded yet) nothing is dropped.
 * @returns the state and the actions.
 */
export function useRailSections(
  scope: string,
  agentIds: ReadonlySet<string>,
  archivedIds: ReadonlySet<string>,
): RailSections {
  const [state, setState] = useState<RailSectionsState>(() => loadSections(scope));
  const [saveFailed, setSaveFailed] = useState(false);
  useEffect(() => setSaveFailed(!saveSections(scope, state)), [scope, state]);
  useEffect(() => {
    if (agentIds.size + archivedIds.size > 0)
      setState((prev) => pruneUnknown(prev, agentIds, archivedIds));
  }, [agentIds, archivedIds]);

  return { ...useSectionActions(state, setState), saveFailed };
}

type SetState = Dispatch<SetStateAction<RailSectionsState>>;
type Edits = Pick<RailSections, 'rename' | 'remove' | 'move' | 'setOpen' | 'assign'>;

/** The actions that do not depend on the current state; the setter is stable, so these are too. */
function useEdits(setState: SetState): Edits {
  return useMemo(
    () => ({
      rename: (id, name) => setState((p) => renameSection(p, id, name)),
      remove: (id) => setState((p) => deleteSection(p, id)),
      move: (id, direction) => setState((p) => moveSection(p, id, direction)),
      setOpen: (id, open) => setState((p) => setSectionOpen(p, id, open)),
      assign: (agentId, sectionId) => setState((p) => moveAgent(p, agentId, sectionId)),
    }),
    [setState],
  );
}

function useSectionActions(
  state: RailSectionsState,
  setState: SetState,
): Omit<RailSections, 'saveFailed'> {
  const edits = useEdits(setState);
  const check = useCallback(
    (name: string, ignoreId?: string) => validateName(name, state, ignoreId),
    [state],
  );
  const create = useCallback(
    (name: string): string | null => {
      if (!validateName(name, state).ok) return null;
      const next = createSection(state, name);
      setState(next);
      return next.sections[next.sections.length - 1]?.id ?? null;
    },
    [state, setState],
  );
  return useMemo(() => ({ state, check, create, ...edits }), [state, check, create, edits]);
}
