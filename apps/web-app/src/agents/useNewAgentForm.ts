import { useEffect, useRef, useState } from 'react';
import {
  ApiError,
  isUnauthorized,
  tooManyActionsCopy,
  type Agent,
  type Api,
  type CreateAgentInput,
} from '../api';
import { isIncomplete } from '../settings/modelPin';
import { pinValue, useModels, type ModelCatalog } from '../settings/useModelPicker';
import { usePatchState } from '../settings/usePatchState';
import { validateHandle } from './agentHandle';
import { SCRATCH, type StartOption } from './agentRoles';
import { findOwn, ownMessage, TAKEN_BY_OTHER, type OwnAgent } from './ownAgents';
import type { SetupItem } from './setupsApi';

const FAILED = 'Could not create the agent. Check the details and try again.';
const DELEGATES_FAILED =
  'The agent was created, but its delegation targets could not be saved. Set them from its panel.';
const FIRST_VERSION = 1;
const COORDINATOR = 'coordinator';

export interface NewAgentFormDeps {
  api: Api;
  ownAgents: readonly OwnAgent[];
  onUnauthorized: () => void;
  onCreated: (agent: Agent) => void;
  options: readonly StartOption[];
  initialChoice?: string;
}

interface FormState {
  choice: string | null;
  handle: string;
  title: string;
  handleEdited: boolean;
  titleEdited: boolean;
  model: string | null;
  delegates: string[];
  delegatesEdited: boolean;
  createdAgent: Agent | null;
  serverTaken: string | null;
  submitting: boolean;
  error: string;
}

const INITIAL: FormState = {
  choice: null,
  handle: '',
  title: '',
  handleEdited: false,
  titleEdited: false,
  model: null,
  delegates: [],
  delegatesEdited: false,
  createdAgent: null,
  serverTaken: null,
  submitting: false,
  error: '',
};

export interface NewAgentForm {
  choice: string | null;
  coordinator: boolean;
  handle: string;
  title: string;
  model: string;
  catalog: ModelCatalog;
  handleError: string;
  ownMatch?: OwnAgent;
  clearTaken: () => void;
  error: string;
  submitting: boolean;
  valid: boolean;
  pickChoice: (key: string) => void;
  setHandle: (handle: string) => void;
  setTitle: (title: string) => void;
  setModel: (model: string) => void;
  delegates: string[];
  setups: SetupItem[];
  setup?: SetupItem;
  setDelegates: (ids: string[]) => void;
  createdAgent: Agent | null;
  finish: () => void;
  submit: () => void;
}

export function defaultModelValue(catalog: Pick<ModelCatalog, 'models'>): string {
  const found = catalog.models?.find((m) => m.default_for.includes('COORDINATOR'));
  return found ? pinValue(found.provider, found.model) : '';
}

export function buildInput(state: {
  choice: string;
  handle: string;
  title: string;
  model: string;
}): CreateAgentInput {
  const { handle, choice } = state;
  const input: CreateAgentInput =
    choice === SCRATCH ? { handle, role: 'custom' } : { handle, template: choice };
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
    if (isUnauthorized(error)) return onUnauthorized();
    if (error instanceof ApiError && error.reason === 'handle_taken') {
      return patch({ submitting: false, serverTaken: handle });
    }
    patch({ submitting: false, error: tooManyActionsCopy(error) ?? FAILED });
  };
}

function afterCreate(state: FormState, deps: NewAgentFormDeps, patch: Patch) {
  return async (agent: Agent): Promise<void> => {
    if (state.choice !== COORDINATOR || state.delegates.length === 0) return deps.onCreated(agent);
    try {
      const version = agent.version ?? FIRST_VERSION;
      await deps.api.putAgentDelegates(agent.id, state.delegates, version);
    } catch (error) {
      if (isUnauthorized(error)) return deps.onUnauthorized();
      return patch({ submitting: false, createdAgent: agent, error: DELEGATES_FAILED });
    }
    deps.onCreated(agent);
  };
}

function submitFor(
  form: { state: FormState; model: string; valid: boolean },
  deps: NewAgentFormDeps,
  patch: Patch,
): () => void {
  const { state, model, valid } = form;
  return () => {
    if (!valid || state.choice === null) return;
    patch({ submitting: true, error: '' });
    const input = buildInput({ ...state, choice: state.choice, model });
    const failed = onCreateFailed(input.handle, patch, deps.onUnauthorized);
    deps.api.createAgent(input).then(afterCreate(state, deps, patch), failed);
  };
}

function pickChoiceFor(
  state: FormState,
  options: readonly StartOption[],
  patch: Patch,
): (key: string) => void {
  return (key) => {
    const option = options.find((o) => o.key === key);
    if (!option) return;
    const next: Partial<FormState> = { choice: key };
    if (!state.handleEdited) next.handle = option.suggestedHandle;
    if (!state.titleEdited) next.title = option.suggestedTitle;
    patch(next);
  };
}

function usePreselect(deps: NewAgentFormDeps, pick: (key: string) => void): void {
  const [done, setDone] = useState(false);
  const { initialChoice, options } = deps;
  if (done || initialChoice === undefined) return;
  if (!options.some((o) => o.key === initialChoice)) return;
  setDone(true);
  pick(initialChoice);
}

function preselectedDelegates(choice: string | null, own: readonly OwnAgent[]): string[] {
  if (choice !== COORDINATOR) return [];
  return own
    .filter((entry) => entry.state !== 'archived' && entry.agent.status === 'active')
    .map((entry) => entry.agent.id);
}

function setters(patch: Patch) {
  return {
    setHandle: (handle: string) => patch({ handle, handleEdited: true, error: '' }),
    setTitle: (title: string) => patch({ title, titleEdited: true }),
    setModel: (model: string) => patch({ model }),
    setDelegates: (delegates: string[]) => patch({ delegates, delegatesEdited: true }),
    clearTaken: () => patch({ serverTaken: null }),
  };
}

function useFormState(own: readonly OwnAgent[]): [FormState, Patch] {
  const [picked, patch] = usePatchState<FormState>(INITIAL);
  const { choice, delegatesEdited } = picked;
  const delegates = delegatesEdited ? picked.delegates : preselectedDelegates(choice, own);
  return [{ ...picked, delegates }, patch];
}

function useSetups(api: Api): SetupItem[] {
  const [setups, setSetups] = useState<SetupItem[]>([]);
  const client = useRef(api);
  useEffect(() => {
    let live = true;
    new Promise<SetupItem[]>((resolve) => resolve(client.current.listSetups())).then(
      (list) => live && setSetups(list),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, []);
  return setups;
}

function useSetupChoice(deps: NewAgentFormDeps, choice: string | null) {
  const setups = useSetups(deps.api);
  const option = deps.options.find((o) => o.key === choice);
  return { setups, setup: option && setups.find((setup) => setup.key === option.setupKey) };
}

export function useNewAgentForm(deps: NewAgentFormDeps): NewAgentForm {
  const { api, ownAgents, onUnauthorized, onCreated } = deps;
  const [state, patch] = useFormState(ownAgents);
  const catalog = useModels(api, onUnauthorized);
  const model = state.model ?? defaultModelValue(catalog);
  const { handleError, ownMatch, ok } = handleStatus(state, ownAgents);
  const idle = !state.submitting && state.createdAgent === null;
  const valid = state.choice !== null && ok && idle && !isIncomplete(model);
  const submit = submitFor({ state, model, valid }, deps, patch);
  const pickChoice = pickChoiceFor(state, deps.options, patch);
  usePreselect(deps, pickChoice);
  return {
    ...state,
    coordinator: state.choice === COORDINATOR,
    model,
    catalog,
    ...useSetupChoice(deps, state.choice),
    handleError,
    ownMatch,
    valid,
    pickChoice,
    ...setters(patch),
    finish: () => state.createdAgent && onCreated(state.createdAgent),
    submit,
  };
}
