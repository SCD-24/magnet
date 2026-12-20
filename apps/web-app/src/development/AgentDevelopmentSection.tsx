import { useEffect, useId, useRef, useState, type MutableRefObject } from 'react';
import {
  DEV_SETTINGS,
  type DevSettingKey,
  type DevSettingSpec,
  type DevSettingValue,
  type PutDevSettingsBody,
} from '@magnet/api-contract/dev-settings';
import { ApiError, isUnauthorized } from '../api';
import type { StepUpState } from '../auth';
import type { DevelopmentApi } from './developmentApi';
import { useDevelopment } from './DevelopmentContext';
import { SettingControl } from './SettingControl';
import { StandardsEditor, withExpiry } from './StandardsEditor';
import type { DevelopmentValues } from './useDevelopmentSettings';

const TITLE = 'Development';
const STANDARDS_TITLE = 'Standards for this agent';
const STANDARDS_HINT = 'Nothing set: this agent uses your standards.';
const LOAD_FAILED = 'The development settings of this agent could not be read.';
const SAVE_FAILED = 'That was not saved. Try again.';
const STEP_UP_BUTTON = "Confirm it's you";
const USE_DEFAULT = 'Use my default';
const LOOSENING_FALLBACK = 'This lowers a safeguard.';

const LOOSENING: Partial<Record<DevSettingKey, string>> = {
  require_gate: 'This lets pull requests open without waiting for the gate.',
  plan_approval: 'This lets plans start without your approval.',
  plan_approval_tasks: 'This lets larger plans start without your approval.',
  review_mode: 'This lets work ship with less review, or none.',
  gate_clauses_off: 'This switches off a gate clause, so the gate checks less.',
  registry_hosts: 'This lets runs you attend reach more package hosts.',
};

const SOURCE_WORDS: Record<string, string> = {
  agent: 'this agent',
  user: 'your default',
  default: 'built-in default',
};

export interface AgentDevelopmentSectionProps {
  agentId: string;
  stepUp: (state: StepUpState) => Promise<void>;
  onUnauthorized: () => void;
  catalogue?: Readonly<Record<string, DevSettingSpec>>;
}

interface Problem {
  key: DevSettingKey;
  stepUp: boolean;
}

function firstKey(body: PutDevSettingsBody): DevSettingKey {
  return (Object.keys(body.set ?? {})[0] ?? body.clear?.[0]) as DevSettingKey;
}

function useAgentLoad(
  client: DevelopmentApi,
  agentId: string,
  expired: MutableRefObject<() => void>,
) {
  const [values, setValues] = useState<DevelopmentValues | undefined>(undefined);
  const [loadFailed, setLoadFailed] = useState(false);
  useEffect(() => {
    let live = true;
    client
      .getAgent(agentId)
      .then((view) => live && setValues(view.values))
      .catch((error: unknown) => {
        if (!live) return;
        if (isUnauthorized(error)) expired.current();
        else setLoadFailed(true);
      });
    return () => {
      live = false;
    };
  }, [client, agentId, expired]);
  return { values, setValues, loadFailed };
}

function useAgentSettings(client: DevelopmentApi, agentId: string, onUnauthorized: () => void) {
  const [problem, setProblem] = useState<Problem | undefined>(undefined);
  const expired = useRef(onUnauthorized);
  expired.current = onUnauthorized;
  const { values, setValues, loadFailed } = useAgentLoad(client, agentId, expired);
  const write = async (body: PutDevSettingsBody): Promise<void> => {
    setProblem(undefined);
    try {
      setValues((await client.putAgent(agentId, body)).values);
    } catch (error) {
      if (isUnauthorized(error)) return expired.current();
      const stepUp = error instanceof ApiError && error.code === 'step_up_required';
      setProblem({ key: firstKey(body), stepUp });
    }
  };
  return { values, loadFailed, problem, write };
}

type AgentSettings = ReturnType<typeof useAgentSettings>;

interface RowProps {
  spec: DevSettingSpec;
  settings: AgentSettings;
  agentId: string;
  stepUp: AgentDevelopmentSectionProps['stepUp'];
}

function ProblemLine({ spec, settings, agentId, stepUp }: RowProps) {
  const { problem } = settings;
  if (problem?.key !== spec.key) return null;
  if (!problem.stepUp)
    return (
      <p role="alert" className="field-error">
        {SAVE_FAILED}
      </p>
    );
  return (
    <div role="status" className="dev-setting-step-up">
      <p className="settings-help">{LOOSENING[problem.key] ?? LOOSENING_FALLBACK}</p>
      <button
        type="button"
        className="button button-primary"
        onClick={() => void stepUp({ approvalId: '', agentId })}
      >
        {STEP_UP_BUTTON}
      </button>
    </div>
  );
}

function SourceNote(props: { source: string; label: string; onClear: () => void }) {
  const { source, label, onClear } = props;
  return (
    <>
      <p className="settings-help">{`Now from: ${SOURCE_WORDS[source] ?? SOURCE_WORDS.default}`}</p>
      {source === 'agent' && (
        <button
          type="button"
          className="button button-sm"
          aria-label={`${USE_DEFAULT}: ${label}`}
          onClick={onClear}
        >
          {USE_DEFAULT}
        </button>
      )}
    </>
  );
}

function Row(props: RowProps) {
  const { spec, settings } = props;
  const key = spec.key as DevSettingKey;
  const entry = settings.values?.[key];
  const source = entry?.source ?? 'default';
  const set = (value: DevSettingValue): void => void settings.write({ set: { [key]: value } });
  const clear = (): void => void settings.write({ clear: [key] });
  return (
    <div className="dev-setting-row">
      <SettingControl
        spec={spec}
        value={(entry?.value ?? spec.default) as DevSettingValue}
        source="default"
        onSet={set}
        onClear={clear}
      />
      <SourceNote source={source} label={spec.label} onClear={clear} />
      <ProblemLine {...props} />
    </div>
  );
}

interface BodyProps extends Omit<AgentDevelopmentSectionProps, 'catalogue'> {
  client: DevelopmentApi;
  specs: DevSettingSpec[];
}

function Body({ client, agentId, stepUp, onUnauthorized, specs }: BodyProps) {
  const settings = useAgentSettings(client, agentId, onUnauthorized);
  if (settings.loadFailed)
    return (
      <p role="alert" className="field-error">
        {LOAD_FAILED}
      </p>
    );
  if (settings.values === undefined) return <p role="status">Loading the settings…</p>;
  return (
    <>
      {specs.map((spec) => (
        <Row key={spec.key} spec={spec} settings={settings} agentId={agentId} stepUp={stepUp} />
      ))}
    </>
  );
}

function Toggle(props: { id: string; title: string; open: boolean; onToggle: () => void }) {
  const { id, title, open, onToggle } = props;
  return (
    <h3 id={`${id}-heading`}>
      <button
        type="button"
        className="button button-sm"
        aria-expanded={open}
        aria-controls={`${id}-body`}
        onClick={onToggle}
      >
        {title}
      </button>
    </h3>
  );
}

function StandardsDisclosure(props: DisclosureProps) {
  const { client, agentId, onUnauthorized } = props;
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <section className="settings-section" aria-labelledby={`${id}-heading`}>
      <Toggle id={id} title={STANDARDS_TITLE} open={open} onToggle={() => setOpen((v) => !v)} />
      <div id={`${id}-body`} hidden={!open}>
        {open && (
          <StandardsEditor
            title={STANDARDS_TITLE}
            emptyHint={STANDARDS_HINT}
            load={withExpiry(() => client.getAgentStandards(agentId), onUnauthorized)}
            save={withExpiry((doc) => client.putAgentStandards(agentId, doc), onUnauthorized)}
          />
        )}
      </div>
    </section>
  );
}

interface DisclosureProps {
  client: DevelopmentApi;
  agentId: string;
  onUnauthorized: () => void;
}

export function AgentDevelopmentSection(props: AgentDevelopmentSectionProps) {
  const { on, client } = useDevelopment();
  const [open, setOpen] = useState(false);
  const id = useId();
  if (!on || !client) return null;
  const { catalogue = DEV_SETTINGS, ...rest } = props;
  const specs = Object.values(catalogue).filter((s) => s.on && s.scopes.includes('agent'));
  return (
    <>
      <section className="settings-section" aria-labelledby={`${id}-heading`}>
        <Toggle id={id} title={TITLE} open={open} onToggle={() => setOpen((value) => !value)} />
        <div id={`${id}-body`} hidden={!open}>
          {open && <Body {...rest} client={client} specs={specs} />}
        </div>
      </section>
      <StandardsDisclosure client={client} {...rest} />
    </>
  );
}
