import type { EffectiveModel, ListModelsResponse } from '@magnet/api-contract';
import type { MouseEvent } from 'react';
import type { Agent, Api } from '../api';
import { settingsHref } from '../settings/useSettingsRoute';
import { useLoad } from './useLoad';

/** Props of EffectiveModelSection. */
export interface EffectiveModelSectionProps {
  /** `listModels` is optional: it only supplies the model's display name. */
  api: Pick<Api, 'getAgentDetail'> & Partial<Pick<Api, 'listModels'>>;
  agent: Pick<Agent, 'id' | 'model_provider' | 'model_id' | 'version'>;
  onUnauthorized: () => void;
  /** Opens Settings on the model providers; without it the action is a plain `/settings` link. */
  onOpenSettings?: () => void;
}

const PROVIDER_NAMES: Record<string, string> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  openrouter: 'OpenRouter',
  gemini: 'Google Gemini',
};

const PROVIDERS_HREF = settingsHref('account', 'model-providers');
/** Id of the Model combobox input in the same Overview tab (see settings/ModelSection). */
const MODEL_PICKER_ID = 'model-select';

/** Display name of a provider id; an unknown id is shown as is. */
function providerName(id: string): string {
  return PROVIDER_NAMES[id] ?? id;
}

/** Provider for warnings: its name, or a generic phrase when nothing was resolved. */
function providerOrGeneric(model: EffectiveModel): string {
  return model.provider === '' ? 'A model provider' : providerName(model.provider);
}

/** Warning for a status other than ok, and its action: a settings link, or the model picker. */
function warning(
  model: EffectiveModel,
): { text: string; action?: string; picker?: boolean } | null {
  const provider = providerOrGeneric(model);
  switch (model.status) {
    case 'ok':
      return null;
    case 'provider_not_connected':
      return {
        text: `${provider} isn't connected, so runs for this agent will fail until you connect it.`,
        action: model.provider === '' ? 'Connect a provider' : `Connect ${provider}`,
      };
    case 'provider_needs_reauth':
      return {
        text: `Your ${provider} sign-in expired, so runs for this agent will fail until you reconnect.`,
        action: 'Sign in again',
      };
    case 'model_not_allowed':
      return { text: 'Model no longer available, pick another', picker: true };
  }
}

/** Link button to a Settings row; opens the in-app Settings on a plain click when it can. */
export function ProviderAction({
  label,
  onOpenSettings,
  href = PROVIDERS_HREF,
}: {
  label: string;
  onOpenSettings?: (() => void) | undefined;
  href?: string;
}) {
  const open = (event: MouseEvent<HTMLAnchorElement>): void => {
    const plain = !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
    if (!onOpenSettings || !plain || event.button !== 0) return;
    event.preventDefault();
    onOpenSettings();
  };
  return (
    <a className="button button-sm" href={href} onClick={open}>
      {label}
    </a>
  );
}

/** Focuses the Model combobox of the Overview tab. */
function focusModelPicker(): void {
  document.getElementById(MODEL_PICKER_ID)?.focus();
}

/** Display name of the model from the catalogue; the id when it is not listed. */
function displayName(model: EffectiveModel, catalog: ListModelsResponse | null): string {
  const listed = catalog?.models.find(
    (m) => m.provider === model.provider && m.model === model.model,
  );
  return listed?.display_name || model.model;
}

function DefaultTag() {
  return (
    <>
      {' '}
      <span className="overview-model-provider">default</span>
    </>
  );
}

function ModelLine({
  model,
  catalog,
}: {
  model: EffectiveModel;
  catalog: ListModelsResponse | null;
}) {
  if (model.model === '') {
    return (
      <p className="overview-model">
        <span className="overview-model-name">No model available</span>
      </p>
    );
  }
  return (
    <p className="overview-model">
      {'Running on '}
      <span className="overview-model-name">{displayName(model, catalog)}</span>
      {model.source === 'default' && <DefaultTag />}
    </p>
  );
}

type Warning = NonNullable<ReturnType<typeof warning>>;

function WarningBox({
  warn,
  onOpenSettings,
}: {
  warn: Warning;
  onOpenSettings?: (() => void) | undefined;
}) {
  return (
    <div className="overview-warning" role="status">
      <p>{warn.text}</p>
      {warn.action && <ProviderAction label={warn.action} onOpenSettings={onOpenSettings} />}
      {warn.picker && (
        <button type="button" className="button button-sm" onClick={focusModelPicker}>
          Choose a model
        </button>
      )}
    </div>
  );
}

function Resolved({
  model,
  catalog,
  onOpenSettings,
}: {
  model: EffectiveModel;
  catalog: ListModelsResponse | null;
  onOpenSettings?: (() => void) | undefined;
}) {
  const warn = warning(model);
  return (
    <>
      <ModelLine model={model} catalog={catalog} />
      {warn && <WarningBox warn={warn} onOpenSettings={onOpenSettings} />}
    </>
  );
}

function RetryNotice({ text, retry }: { text: string; retry: () => void }) {
  return (
    <div>
      <p className="field-error" role="alert">
        {text}
      </p>
      <button type="button" className="button" onClick={retry}>
        Retry
      </button>
    </div>
  );
}

/** The model catalogue for display names; null while loading, when absent or when it failed. */
function useCatalog(
  api: EffectiveModelSectionProps['api'],
  onUnauthorized: () => void,
): ListModelsResponse | null {
  const load = useLoad(
    async () => (api.listModels ? await api.listModels() : null),
    'catalog',
    onUnauthorized,
  );
  return load.data;
}

function Body(props: EffectiveModelSectionProps) {
  const { api, agent, onUnauthorized, onOpenSettings } = props;
  const key = [agent.id, agent.version, agent.model_provider, agent.model_id].join('|');
  const load = useLoad(() => api.getAgentDetail(agent.id), key, onUnauthorized);
  const catalog = useCatalog(api, onUnauthorized);
  if (load.failed)
    return <RetryNotice text="Could not load the model status." retry={load.retry} />;
  if (!load.data) {
    return (
      <p role="status" className="settings-status">
        Checking the model…
      </p>
    );
  }
  const model = load.data.effective_model;
  if (!model) return <Unknown retry={load.retry} />;
  return <Resolved model={model} catalog={catalog} onOpenSettings={onOpenSettings} />;
}

function Unknown({ retry }: { retry: () => void }) {
  return (
    <>
      <p className="settings-help">Model status unavailable</p>
      <button type="button" className="button" onClick={retry}>
        Retry
      </button>
    </>
  );
}

/**
 * Which model the agent runs on (its own choice or the platform default) and whether it can be
 * used now, with a link to connect or reconnect the provider when it cannot.
 * @param props - backend, the agent, unauthorized handler and optional settings opener.
 * @returns the section.
 */
export function EffectiveModelSection(props: EffectiveModelSectionProps) {
  return (
    <section
      className="settings-section overview-section"
      aria-labelledby="effective-model-heading"
    >
      <h3 id="effective-model-heading">Current model</h3>
      <Body {...props} />
    </section>
  );
}
