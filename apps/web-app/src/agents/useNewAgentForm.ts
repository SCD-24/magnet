import { ApiError, type Agent, type Api, type CreateAgentInput, type NewAgentRole } from '../api';
import { pinValue, useModels, type ModelCatalog } from '../settings/useModelPicker';
import { usePatchState } from '../settings/usePatchState';
import { validateHandle } from './agentHandle';
import { roleOption } from './agentRoles';
import { findOwn, ownMessage, TAKEN_BY_OTHER, type OwnAgent } from './ownAgents';

const FAILED = 'Could not create the agent. Check the details and try again.';

/** Inputs of {@link useNewAgentForm}. */
export interface NewAgentFormDeps {
  api: Api;
  /** The caller's own agents (active, hidden, archived); their handles are checked as the user types. */
  ownAgents: readonly OwnAgent[];
  onUnauthorized: () => void;
  /** Called with the created agent. */
  onCreated: (agent: Agent) => void;
}

interface FormState {
  role: NewAgentRole | null;
  handle: string;
  title: string;
  /** True once the user typed in the field, so a role pick no longer overwrites it. */
  handleEdited: boolean;
  titleEdited: boolean;
  /** Model chosen by the user (encoded pin); null follows the role's default. */
  model: string | null;
  /** Handle the server reported as taken. */
  serverTaken: string | null;
  submitting: boolean;
  error: string;
}

const INITIAL: FormState = {
  role: null,
  handle: '',
  title: '',
  handleEdited: false,
  titleEdited: false,
  model: null,
  serverTaken: null,
  submitting: false,
  error: '',
};

/** The form as the modal renders it. */
export interface NewAgentForm {
  role: NewAgentRole | null;
  handle: string;
  title: string;
  /** Encoded pin shown in the model picker ('' = platform default). */
  model: string;
  catalog: ModelCatalog;
  /** Inline error of the Handle field; empty when none. */
  handleError: string;
  /** The own agent that has the typed handle, when it is the reason the handle is taken. */
  ownMatch?: OwnAgent;
  /** Forgets a 409 for the typed handle, after the agent that held it was deleted. */
  clearTaken: () => void;
  /** Error of the last failed create that is not about the handle. */
  error: string;
  submitting: boolean;
  /** True when Create may be pressed. */
  valid: boolean;
  pickRole: (role: NewAgentRole) => void;
  setHandle: (handle: string) => void;
  setTitle: (title: string) => void;
  setModel: (model: string) => void;
  submit: () => void;
}

/**
 * Encoded pin of the catalogue's COORDINATOR default, or '' when there is none.
 * @param catalog - the loaded model catalogue.
 * @returns the encoded default pin.
 */
export function defaultModelValue(catalog: Pick<ModelCatalog, 'models'>): string {
  const found = catalog.models?.find((m) => m.default_for.includes('COORDINATOR'));
  return found ? pinValue(found.provider, found.model) : '';
}

/**
 * Builds the POST /v1/agents body from the form.
 * @param state - role, handle, title and the encoded model pin.
 * @returns the request body; provider and model are omitted for the platform default.
 */
export function buildInput(state: {
  role: NewAgentRole;
  handle: string;
  title: string;
  model: string;
}): CreateAgentInput {
  const input: CreateAgentInput = { handle: state.handle, role: state.role };
  const title = state.title.trim();
  if (title) input.title = title;
  if (state.model) {
    const [provider, model] = JSON.parse(state.model) as string[];
    input.provider = provider;
    input.model = model;
  }
  return input;
}

type Patch = (change: Partial<FormState>) => void;

/** Format error, else who holds the handle: one of the caller's own agents or someone else. */
function handleStatus(state: FormState, own: readonly OwnAgent[]) {
  const formatError = validateHandle(state.handle);
  const ownMatch = formatError === null ? findOwn(own, state.handle) : undefined;
  const taken = ownMatch !== undefined || state.serverTaken === state.handle;
  const takenText = ownMatch ? ownMessage(ownMatch) : TAKEN_BY_OTHER;
  const shown = state.handle !== '' || state.handleEdited;
  return {
    handleError: shown ? (formatError ?? (taken ? takenText : '')) : '',
    ownMatch: shown ? ownMatch : undefined,
    ok: formatError === null && !taken,
  };
}

function onCreateFailed(handle: string, patch: Patch, onUnauthorized: () => void) {
  return (error: unknown): void => {
    if (error instanceof ApiError && error.code === 'unauthorized') return onUnauthorized();
    if (error instanceof ApiError && error.reason === 'handle_taken') {
      return patch({ submitting: false, serverTaken: handle });
    }
    patch({ submitting: false, error: FAILED });
  };
}

function pickRoleFor(state: FormState, patch: Patch): (role: NewAgentRole) => void {
  return (role) => {
    const option = roleOption(role);
    const next: Partial<FormState> = { role };
    if (!state.handleEdited) next.handle = option.suggestedHandle;
    if (!state.titleEdited) next.title = option.suggestedTitle;
    patch(next);
  };
}

function setters(patch: Patch) {
  return {
    setHandle: (handle: string) => patch({ handle, handleEdited: true, error: '' }),
    setTitle: (title: string) => patch({ title, titleEdited: true }),
    setModel: (model: string) => patch({ model }),
    clearTaken: () => patch({ serverTaken: null }),
  };
}

/**
 * State and actions of the New agent form.
 * @param deps - backend client, handles in use and callbacks.
 * @returns the form.
 */
export function useNewAgentForm(deps: NewAgentFormDeps): NewAgentForm {
  const { api, ownAgents, onUnauthorized, onCreated } = deps;
  const [state, patch] = usePatchState<FormState>(INITIAL);
  const catalog = useModels(api, onUnauthorized);
  const model = state.model ?? defaultModelValue(catalog);
  const { handleError, ownMatch, ok } = handleStatus(state, ownAgents);
  const valid = state.role !== null && ok && !state.submitting;
  const submit = (): void => {
    if (!valid || state.role === null) return;
    patch({ submitting: true, error: '' });
    const input = buildInput({ ...state, role: state.role, model });
    api.createAgent(input).then(onCreated, onCreateFailed(input.handle, patch, onUnauthorized));
  };
  return {
    ...state,
    model,
    catalog,
    handleError,
    ownMatch,
    valid,
    pickRole: pickRoleFor(state, patch),
    ...setters(patch),
    submit,
  };
}
