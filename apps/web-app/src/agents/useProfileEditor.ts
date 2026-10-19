import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import { ApiError, type Agent } from '../api';
import { ProfileConflictError, type AgentsApi } from '../agentsApi';
import {
  changedFields,
  draftOf,
  hasInstructions,
  validateDraft,
  type ProfileDraft,
  type ProfileErrors,
  type ProfileField,
} from './profileDraft';

/** What the last save attempt left to show next to the draft. */
export type ProfileNotice = 'conflict' | 'failed' | null;

interface Entry {
  draft: ProfileDraft;
  saving: boolean;
  notice: ProfileNotice;
}

interface State {
  /** Agent whose profile is open for editing; only the selected agent can be. */
  editingId: string | null;
  /** Agent whose profile was just saved, for the "Profile saved" status. */
  savedId: string | null;
  /** Drafts per agent, kept while the user looks at other agents. */
  entries: Record<string, Entry>;
  /** Newest server copy per agent seen by a save or a conflict. */
  bases: Record<string, Agent>;
}

const INITIAL: State = { editingId: null, savedId: null, entries: {}, bases: {} };

/** Inputs of useProfileEditor. */
export interface ProfileEditorInput {
  /** The selected agent as the session holds it. */
  agent: Agent;
  api: Pick<AgentsApi, 'updateAgentProfile'>;
  /** Receives the agent the server returned, after a save or a 409. */
  onSaved: (agent: Agent) => void;
  onUnauthorized: () => void;
}

/** State and actions of the profile editor of the selected agent. */
export interface ProfileEditor {
  /** The agent with the newest saved profile and version known. */
  agent: Agent;
  editing: boolean;
  draft: ProfileDraft;
  errors: ProfileErrors;
  dirty: boolean;
  /** Dirty, valid and not saving. */
  canSave: boolean;
  saving: boolean;
  notice: ProfileNotice;
  /** True right after a save, until the next edit or agent switch. */
  justSaved: boolean;
  /** An edit was left unsaved while looking at another agent. */
  hasUnsaved: boolean;
  /** False when the backend sends no instructions: they are neither shown nor edited. */
  withInstructions: boolean;
  start: () => void;
  cancel: () => void;
  save: () => void;
  setField: (field: ProfileField, value: string) => void;
}

function newer(agent: Agent, known?: Agent): Agent {
  if (!known || (known.version ?? 0) <= (agent.version ?? 0)) return agent;
  return { ...agent, ...known };
}

function without<T>(map: Record<string, T>, key: string): Record<string, T> {
  const rest = { ...map };
  delete rest[key];
  return rest;
}

function isDirty(entry: Entry | undefined, base: Agent): boolean {
  return entry !== undefined && Object.keys(changedFields(entry.draft, base)).length > 0;
}

function patchEntry(set: Dispatch<SetStateAction<State>>, id: string, change: Partial<Entry>) {
  set((s) => {
    const entry = s.entries[id];
    return entry ? { ...s, entries: { ...s.entries, [id]: { ...entry, ...change } } } : s;
  });
}

/** Leaves edit mode when the selected agent changes; drafts stay. */
function useLeaveOnSwitch(agentId: string, set: Dispatch<SetStateAction<State>>): void {
  const previous = useRef(agentId);
  useEffect(() => {
    if (previous.current === agentId) return;
    previous.current = agentId;
    set((s) => ({ ...s, editingId: null, savedId: null }));
  }, [agentId, set]);
}

/** Keeps the fields the user changed and takes the rest from the agent as it is now. */
function rebaseDraft(draft: ProfileDraft, old: Agent, current: Agent): ProfileDraft {
  const changed = changedFields(draft, old);
  const fresh = draftOf(current);
  return {
    title: changed.title === undefined ? fresh.title : draft.title,
    description: changed.description === undefined ? fresh.description : draft.description,
    instructions: changed.instructions === undefined ? fresh.instructions : draft.instructions,
  };
}

interface SaveContext {
  id: string;
  base: Agent;
  draft: ProfileDraft;
  set: Dispatch<SetStateAction<State>>;
  input: ProfileEditorInput;
}

function afterConflict(ctx: SaveContext, current: Agent): void {
  ctx.set((s) => {
    const entry = s.entries[ctx.id];
    const bases = { ...s.bases, [ctx.id]: current };
    if (!entry) return { ...s, bases };
    const draft = rebaseDraft(entry.draft, ctx.base, current);
    return {
      ...s,
      bases,
      entries: { ...s.entries, [ctx.id]: { draft, saving: false, notice: 'conflict' } },
    };
  });
  ctx.input.onSaved(current);
}

function afterFailure(ctx: SaveContext, error: unknown): void {
  patchEntry(ctx.set, ctx.id, { saving: false, notice: 'failed' });
  if (error instanceof ApiError && error.code === 'unauthorized') ctx.input.onUnauthorized();
}

function afterSaved(ctx: SaveContext, saved: Agent): void {
  ctx.set((s) => ({
    editingId: null,
    savedId: ctx.id,
    entries: without(s.entries, ctx.id),
    bases: { ...s.bases, [ctx.id]: saved },
  }));
  ctx.input.onSaved(saved);
}

async function runSave(ctx: SaveContext): Promise<void> {
  const patch = changedFields(ctx.draft, ctx.base);
  patchEntry(ctx.set, ctx.id, { saving: true, notice: null });
  try {
    if (typeof ctx.base.version !== 'number') throw new Error('agent has no version');
    afterSaved(ctx, await ctx.input.api.updateAgentProfile(ctx.id, ctx.base.version, patch));
  } catch (error) {
    if (error instanceof ProfileConflictError) afterConflict(ctx, error.agent);
    else afterFailure(ctx, error);
  }
}

type Actions = 'start' | 'cancel' | 'save' | 'setField';

/** Everything the editor shows, computed from the state and the session's agent. */
function deriveView(state: State, agent: Agent): Omit<ProfileEditor, Actions> {
  const id = agent.id;
  const base = newer(agent, state.bases[id]);
  const entry = state.entries[id];
  const draft = entry?.draft ?? draftOf(base);
  const withInstructions = hasInstructions(base);
  const errors = validateDraft(draft, withInstructions);
  const dirty = isDirty(entry, base);
  const editing = state.editingId === id;
  return {
    agent: base,
    editing,
    draft,
    errors,
    dirty,
    canSave: dirty && Object.keys(errors).length === 0 && !entry?.saving,
    saving: entry?.saving ?? false,
    notice: entry?.notice ?? null,
    justSaved: state.savedId === id,
    hasUnsaved: dirty && !editing,
    withInstructions,
  };
}

type Setter = Dispatch<SetStateAction<State>>;

function useStartCancel(id: string, base: Agent, set: Setter) {
  const start = useCallback(() => {
    set((s) => {
      const kept = s.entries[id];
      const fresh: Entry = { draft: draftOf(base), saving: false, notice: null };
      const next = isDirty(kept, base) ? kept : fresh;
      return { ...s, editingId: id, savedId: null, entries: { ...s.entries, [id]: next } };
    });
  }, [id, base, set]);
  const cancel = useCallback(() => {
    set((s) => ({ ...s, editingId: null, entries: without(s.entries, id) }));
  }, [id, set]);
  return { start, cancel };
}

function useSetField(id: string, set: Setter) {
  return useCallback(
    (field: ProfileField, value: string) => {
      set((s) => {
        const cur = s.entries[id];
        if (!cur || cur.saving) return s;
        const notice = cur.notice === 'failed' ? null : cur.notice;
        const draft = { ...cur.draft, [field]: value };
        return { ...s, entries: { ...s.entries, [id]: { ...cur, draft, notice } } };
      });
    },
    [id, set],
  );
}

function useSave(ctx: Omit<SaveContext, 'draft'>, entry: Entry | undefined, canSave: boolean) {
  const { id, base, set, input } = ctx;
  return useCallback(() => {
    if (canSave && entry) void runSave({ id, base, draft: entry.draft, set, input });
  }, [canSave, entry, id, base, set, input]);
}

/**
 * Holds the profile draft of the selected agent: dirty detection, validation, saving with the
 * agent's version, and the 409 rebase that keeps the draft. Drafts of other agents are kept in
 * memory until saved or cancelled; switching agents returns to read mode without discarding them.
 * @param input - the selected agent, the API call and the callbacks.
 * @returns the editor state and actions.
 */
export function useProfileEditor(input: ProfileEditorInput): ProfileEditor {
  const [state, set] = useState<State>(INITIAL);
  const id = input.agent.id;
  const view = deriveView(state, input.agent);
  useLeaveOnSwitch(id, set);
  const { start, cancel } = useStartCancel(id, view.agent, set);
  const setField = useSetField(id, set);
  const save = useSave({ id, base: view.agent, set, input }, state.entries[id], view.canSave);
  return { ...view, start, cancel, setField, save };
}
