import type { MouseEvent } from 'react';
import {
  DEV_SETTINGS,
  DEV_SETTING_GROUPS,
  type DevSettingGroup,
  type DevSettingKey,
  type DevSettingSpec,
  type DevSettingValue,
} from '@magnet/api-contract/dev-settings';
import type { StepUpState } from '../auth';
import { SettingsPage, SettingsSection } from '../settings/SettingsPage';
import type { DevelopmentApi } from './developmentApi';
import { SettingControl, formatSettingValue } from './SettingControl';
import { StandardsEditor, withExpiry } from './StandardsEditor';
import {
  useDevelopmentSettings,
  type DevelopmentSettings,
  type DevelopmentValues,
} from './useDevelopmentSettings';

const ACCOUNT_PATH = '/settings/account';
const LOAD_FAILED = 'The development settings could not be read.';
const SAVE_FAILED = 'That was not saved. Try again.';
const STEP_UP_BUTTON = "Confirm it's you";
const HOSTS_LINE =
  'Hosts you add are reached only while you attend the run. Unattended runs use the fixed list. Added hosts get no credentials.';
const STANDARDS_HINT = 'Nothing set: agents carry no standards.';
const POINTERS = [
  'Pull request approval is under Account.',
  'Sub-agents are switched on or off per agent, in its setup.',
];

/** Plain headings of the groups. */
const GROUP_TITLES: Record<DevSettingGroup, string> = {
  planning: 'Planning',
  review: 'Review',
  checks: 'Checks and the gate',
  sub_agents: 'Sub-agents',
  jobs_network: 'Jobs and network',
  after_pr: 'After the pull request',
};

/** One fixed sentence per key whose change can lower a safeguard, said before the step-up. */
const LOOSENING: Partial<Record<DevSettingKey, string>> = {
  require_gate: 'This lets pull requests open without waiting for the gate.',
  plan_approval: 'This lets plans start without your approval.',
  plan_approval_tasks: 'This lets larger plans start without your approval.',
  review_mode: 'This lets work ship with less review, or none.',
  gate_clauses_off: 'This switches off a gate clause, so the gate checks less.',
  registry_hosts: 'This lets runs you attend reach more package hosts.',
};
const LOOSENING_FALLBACK = 'This lowers a safeguard.';

/** The keys the Account page edits; here they are shown as text only. */
const ACCOUNT_KEYS: ReadonlyArray<string> = ['follow_up', 'follow_up_days'];

/** Props of DevelopmentPage. */
export interface DevelopmentPageProps {
  client: DevelopmentApi;
  /** Starts the step-up sign-in. */
  stepUp: (state: StepUpState) => Promise<void>;
  onUnauthorized: () => void;
  /** Opens the Account page without a reload; the link works without it. */
  onOpenAccount?: () => void;
  /** The settings that exist; only keys that are on and allow the user scope are shown. */
  catalogue?: Readonly<Record<string, DevSettingSpec>>;
}

/** The catalogue entries a user page shows, grouped in the page's order. */
function groupsOf(catalogue: Readonly<Record<string, DevSettingSpec>>) {
  const shown = Object.values(catalogue).filter((s) => s.on && s.scopes.includes('user'));
  return DEV_SETTING_GROUPS.map((group) => ({
    group,
    specs: shown.filter((spec) => spec.group === group),
  })).filter(({ specs }) => specs.length > 0);
}

/** The value in effect and its source; the default while the answer holds no entry. */
function effective(values: DevelopmentValues, spec: DevSettingSpec) {
  const entry = values[spec.key as DevSettingKey];
  return {
    value: (entry?.value ?? spec.default) as DevSettingValue,
    source: entry?.source ?? 'default',
  };
}

function Problem({ settings, spec, stepUp }: ProblemProps) {
  const { problem } = settings;
  if (problem?.key !== spec.key) return null;
  if (!problem.stepUp)
    return (
      <p role="alert" className="field-error">
        {SAVE_FAILED}
      </p>
    );
  const sentence = LOOSENING[problem.key] ?? LOOSENING_FALLBACK;
  return (
    <div role="status" className="dev-setting-step-up">
      <p className="settings-help">{sentence}</p>
      <button
        type="button"
        className="button button-primary"
        onClick={() => void stepUp({ approvalId: '', threadId: '', returnTo: 'settings' })}
      >
        {STEP_UP_BUTTON}
      </button>
    </div>
  );
}

interface ProblemProps {
  settings: DevelopmentSettings;
  spec: DevSettingSpec;
  stepUp: DevelopmentPageProps['stepUp'];
}

function ReadOnly({ spec, value }: { spec: DevSettingSpec; value: DevSettingValue }) {
  return (
    <div className="dev-setting">
      <p>
        <strong>{spec.label}</strong>: {formatSettingValue(value)}
      </p>
      <p className="settings-help">{spec.help}</p>
    </div>
  );
}

function AccountLink({ onOpen }: { onOpen?: () => void }) {
  const click = (event: MouseEvent): void => {
    if (!onOpen) return;
    event.preventDefault();
    onOpen();
  };
  return (
    <p>
      <a href={ACCOUNT_PATH} onClick={click}>
        Change this under Account
      </a>
    </p>
  );
}

function Setting({ spec, settings, stepUp }: ProblemProps) {
  const { value, source } = effective(settings.values ?? {}, spec);
  const key = spec.key as DevSettingKey;
  if (ACCOUNT_KEYS.includes(spec.key)) return <ReadOnly spec={spec} value={value} />;
  return (
    <>
      <SettingControl
        spec={spec}
        value={value}
        source={source}
        onSet={(next) => void settings.write({ set: { [key]: next } })}
        onClear={() => void settings.write({ clear: [key] })}
      />
      {key === 'registry_hosts' && <p className="settings-help">{HOSTS_LINE}</p>}
      <Problem settings={settings} spec={spec} stepUp={stepUp} />
    </>
  );
}

function LoadState({ settings }: { settings: DevelopmentSettings }) {
  if (settings.loadFailed)
    return (
      <p role="alert" className="field-error">
        {LOAD_FAILED}
      </p>
    );
  return settings.values === undefined ? <p role="status">Loading the settings…</p> : null;
}

interface GroupsProps extends Omit<ProblemProps, 'spec'> {
  groups: ReturnType<typeof groupsOf>;
  onOpenAccount?: () => void;
}

function Groups({ groups, settings, stepUp, onOpenAccount }: GroupsProps) {
  if (settings.values === undefined) return null;
  return (
    <>
      {groups.map(({ group, specs }) => (
        <SettingsSection key={group} title={GROUP_TITLES[group]}>
          {specs.map((spec) => (
            <Setting key={spec.key} spec={spec} settings={settings} stepUp={stepUp} />
          ))}
          {group === 'after_pr' && specs.some((s) => ACCOUNT_KEYS.includes(s.key)) && (
            <AccountLink onOpen={onOpenAccount} />
          )}
        </SettingsSection>
      ))}
    </>
  );
}

function Pointers() {
  return (
    <>
      {POINTERS.map((line) => (
        <p key={line} className="settings-help">
          {line}
        </p>
      ))}
    </>
  );
}

function Standards(props: { client: DevelopmentApi; onUnauthorized: () => void }) {
  const { client, onUnauthorized } = props;
  return (
    <SettingsSection title="Standards">
      <StandardsEditor
        title="Standards"
        emptyHint={STANDARDS_HINT}
        load={withExpiry(() => client.getStandards(), onUnauthorized)}
        save={withExpiry((doc) => client.putStandards(doc), onUnauthorized)}
      />
    </SettingsSection>
  );
}

/**
 * The Development page: the settings that are on and belong to the user, by group, each built from
 * its catalogue entry, then the standards form.
 * @param props - the client, the step-up call, the expiry callback and the catalogue.
 * @returns the page.
 */
export function DevelopmentPage(props: DevelopmentPageProps) {
  const { client, stepUp, onUnauthorized, onOpenAccount, catalogue = DEV_SETTINGS } = props;
  const settings = useDevelopmentSettings(client, onUnauthorized);
  const groups = groupsOf(catalogue);
  return (
    <SettingsPage
      title="Development"
      description="How agents plan, review, check and ship code for you."
    >
      <LoadState settings={settings} />
      <Groups {...{ groups, settings, stepUp, onOpenAccount }} />
      <Pointers />
      <Standards client={client} onUnauthorized={onUnauthorized} />
    </SettingsPage>
  );
}
