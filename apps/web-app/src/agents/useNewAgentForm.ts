import { useEffect, useRef, useState } from 'react';
import {
  ApiError,
  isUnauthorized,
  tooManyActionsCopy,
  type Agent,
  type Api,
  type CreateAgentInput,
} from '../api';
import { pinValue, useModels, type ModelCatalog } from '../settings/useModelPicker';
import { usePatchState } from '../settings/usePatchState';
import { validateHandle } from './agentHandle';
import { SCRATCH, type StartOption } from './agentRoles';
import { findOwn, ownMessage, TAKEN_BY_OTHER, type OwnAgent } from './ownAgents';
import type { SetupItem } from './setupsApi';

const FAILED = 'Could not create the agent. Check the details and try again.';
const DELEGATES_FAILED =
  'The agent was created, but its delegation targets could not be saved. Set them from its panel.';
/** Definition version of an agent that was just created. */
const FIRST_VERSION = 1;
/** The built-in definition whose agents may delegate; its form offers delegation targets. */
const COORDINATOR = 'coordinator';

/** Inputs of {@link useNewAgentForm}. */
export interface NewAgentFormDeps {
  api: Api;
  /** The caller's own agents (active, hidden, archived); their handles are checked as the user types. */
  ownAgents: readonly OwnAgent[];
  onUnauthorized: () => void;
  /** Called with the created agent. */
  onCreated: (agent: Agent) => void;
  /** The cards on offer: the user's agent definitions, then Start from scratch. */
  options: readonly StartOption[];
  /** Key of the card to pick once it is on offer, e.g. from "Create agent from this". */
  initialChoice?: string;
}

interface FormState {
  /** Key of the picked card (a template key or {@link SCRATCH}), or null. */
  choice: string | null;
  handle: string;
  title: string;
  /** True once the user typed in the field, so a card pick no longer overwrites it. */
  handleEdited: boolean;
  titleEdited: boolean;
  /** Model chosen by the user (encoded pin); null follows the catalogue default. */
  model: string | null;
  /** Agents picked as delegation targets; used only for a coordinator. */
  delegates: string[];
  /** True once the user ticked or unticked a target, so the coordinator preselection stops applying. */
  delegatesEdited: boolean;
  /** The agent that was created while saving its delegation targets failed. */
  createdAgent: Agent | null;
  /** Handle the server reported as taken. */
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

/** The form as the modal renders it. */
export interface NewAgentForm {
  choice: string | null;
  /** True when the picked definition is the coordinator, whose agents may delegate. */
  coordinator: boolean;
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
  pickChoice: (key: string) => void;
  setHandle: (handle: string) => void;
  setTitle: (title: string) => void;
  setModel: (model: string) => void;
  /** Agents picked as delegation targets. */
  delegates: string[];
  /** The listed setups; none while loading or when they could not be loaded. */
  setups: SetupItem[];
  /** The listed setup of the picked card, if any. */
  setup?: SetupItem;
  setDelegates: (ids: string[]) => void;
  /** The created agent whose delegation targets could not be saved, until the user continues. */
  createdAgent: Agent | null;
  /** Hands the created agent to the session, after a failed delegation save. */
  finish: () => void;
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
 * @param state - picked card, handle, title and the encoded model pin.
 * @returns the request body: `template` for a definition, role `custom` for Start from scratch;
 *   provider and model are omitted for the platform default.
 */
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
    if (isUnauthorized(error)) return onUnauthorized();
    if (error instanceof ApiError && error.reason === 'handle_taken') {
      return patch({ submitting: false, serverTaken: handle });
    }
    patch({ submitting: false, error: tooManyActionsCopy(error) ?? FAILED });
  };
}

/** Hands a created agent on; a coordinator's picked delegation targets are saved first. */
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

/**
 * Picks `initialChoice` once its card is on offer (the definitions load after the modal opens).
 * The pick happens while rendering, so the first frame that shows the card shows it picked.
 */
function usePreselect(deps: NewAgentFormDeps, pick: (key: string) => void): void {
  const [done, setDone] = useState(false);
  const { initialChoice, options } = deps;
  if (done || initialChoice === undefined) return;
  if (!options.some((o) => o.key === initialChoice)) return;
  setDone(true);
  pick(initialChoice);
}

/**
 * Delegation targets a coordinator starts with: every active agent the picker offers.
 * @param choice - key of the picked card.
 * @param own - the caller's own agents.
 * @returns the active agents' ids for a coordinator, else none.
 */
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

/** Form state whose delegates follow the coordinator preselection until the user edits them. */
function useFormState(own: readonly OwnAgent[]): [FormState, Patch] {
  const [picked, patch] = usePatchState<FormState>(INITIAL);
  const { choice, delegatesEdited } = picked;
  const delegates = delegatesEdited ? picked.delegates : preselectedDelegates(choice, own);
  return [{ ...picked, delegates }, patch];
}

/** The listed setups, loaded once; a rejected or throwing load leaves none. */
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

/** The listed setups and the one of the picked card, if any. */
function useSetupChoice(deps: NewAgentFormDeps, choice: string | null) {
  const setups = useSetups(deps.api);
  const option = deps.options.find((o) => o.key === choice);
  return { setups, setup: option && setups.find((setup) => setup.key === option.setupKey) };
}

/**
 * State and actions of the New agent form.
 * @param deps - backend client, handles in use and callbacks.
 * @returns the form.
 */
export function useNewAgentForm(deps: NewAgentFormDeps): NewAgentForm {
  const { api, ownAgents, onUnauthorized, onCreated } = deps;
  const [state, patch] = useFormState(ownAgents);
  const catalog = useModels(api, onUnauthorized);
  const model = state.model ?? defaultModelValue(catalog);
  const { handleError, ownMatch, ok } = handleStatus(state, ownAgents);
  const valid = state.choice !== null && ok && !state.submitting && state.createdAgent === null;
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
