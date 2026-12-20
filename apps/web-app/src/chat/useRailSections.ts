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

export interface RailSections {
  state: RailSectionsState;
  check: (name: string, ignoreId?: string) => NameCheck;
  create: (name: string) => string | null;
  rename: (id: string, name: string) => void;
  remove: (id: string) => void;
  move: (id: string, direction: 'up' | 'down') => void;
  setOpen: (id: string, open: boolean) => void;
  assign: (agentId: string, sectionId: string | null) => void;
  saveFailed: boolean;
}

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
