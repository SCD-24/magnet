import { useMemo, useState, type MouseEvent } from 'react';
import {
  DEV_SETTINGS,
  DEV_SETTING_GROUPS,
  type DevSettingGroup,
  type DevSettingKey,
  type DevSettingSpec,
  type DevSettingValue,
} from '@magnet/api-contract/dev-settings';
import type { StepUpState } from '../auth';
import { SettingsFilterBar, type FilterOption } from '../settings/SettingsFilterBar';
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

const GROUP_TITLES: Record<DevSettingGroup, string> = {
  planning: 'Planning',
  review: 'Review',
  checks: 'Checks and the gate',
  sub_agents: 'Sub-agents',
  jobs_network: 'Jobs and network',
  after_pr: 'After the pull request',
};

const LOOSENING: Partial<Record<DevSettingKey, string>> = {
  require_gate: 'This lets pull requests open without waiting for the gate.',
  plan_approval: 'This lets plans start without your approval.',
  plan_approval_tasks: 'This lets larger plans start without your approval.',
  review_mode: 'This lets work ship with less review, or none.',
  gate_clauses_off: 'This switches off a gate clause, so the gate checks less.',
  registry_hosts: 'This lets runs you attend reach more package hosts.',
};
const LOOSENING_FALLBACK = 'This lowers a safeguard.';

const ACCOUNT_KEYS: ReadonlyArray<string> = ['follow_up', 'follow_up_days'];

type DevFilter = 'all' | 'changed';

export interface DevelopmentPageProps {
  client: DevelopmentApi;
  stepUp: (state: StepUpState) => Promise<void>;
  onUnauthorized: () => void;
  onOpenAccount?: () => void;
  catalogue?: Readonly<Record<string, DevSettingSpec>>;
}

function groupsOf(catalogue: Readonly<Record<string, DevSettingSpec>>) {
  const shown = Object.values(catalogue).filter((s) => s.on && s.scopes.includes('user'));
  return DEV_SETTING_GROUPS.map((group) => ({
    group,
    specs: shown.filter((spec) => spec.group === group),
  })).filter(({ specs }) => specs.length > 0);
}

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

function specMatches(
  spec: DevSettingSpec,
  values: DevelopmentValues,
  query: string,
  filter: DevFilter,
): boolean {
  if (filter === 'changed' && effective(values, spec).source === 'default') return false;
  if (!query) return true;
  const hay = `${spec.label} ${spec.help} ${GROUP_TITLES[spec.group]}`.toLowerCase();
  return query
    .split(/\s+/)
    .filter(Boolean)
    .every((term) => hay.includes(term));
}

function JumpBar({ groups }: { groups: ReturnType<typeof groupsOf> }) {
  const jump = (id: string): void => {
    const el = document.getElementById(id);
    if (el && typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'start' });
  };
  return (
    <div className="settings-jump-bar" role="group" aria-label="Jump to development section">
      {groups.map(({ group }) => (
        <button
          key={group}
          type="button"
          className="button button-sm"
          onClick={() => jump(`dev-group-${group}`)}
        >
          {GROUP_TITLES[group]}
        </button>
      ))}
      <button
        type="button"
        className="button button-sm"
        onClick={() => jump('dev-standards-section')}
      >
        Standards
      </button>
    </div>
  );
}

interface GroupsProps extends Omit<ProblemProps, 'spec'> {
  groups: ReturnType<typeof groupsOf>;
  onOpenAccount?: () => void;
}

function Groups({ groups, settings, stepUp, onOpenAccount }: GroupsProps) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<DevFilter>('all');
  const values = settings.values;
  const trimmed = query.trim().toLowerCase();
  const { total, changed, matched } = useMemo(() => {
    const all = groups.flatMap((g) => g.specs);
    if (!values) return { total: all.length, changed: 0, matched: all.length };
    const chg = all.filter((s) => effective(values, s).source !== 'default').length;
    const mat = all.filter((s) => specMatches(s, values, trimmed, filter)).length;
    return { total: all.length, changed: chg, matched: mat };
  }, [groups, values, trimmed, filter]);
  if (values === undefined) return null;
  const filtered = trimmed !== '' || filter !== 'all';
  const filters: FilterOption<DevFilter>[] = [
    { id: 'all', label: 'All', count: total },
    { id: 'changed', label: 'Changed', count: changed },
  ];
  return (
    <>
      <JumpBar groups={groups} />
      <SettingsFilterBar
        searchLabel="Search development settings"
        searchPlaceholder="Search settings by name or description…"
        query={query}
        onQueryChange={setQuery}
        filters={filters}
        activeFilter={filter}
        onFilterChange={setFilter}
        filterGroupLabel="Filter development settings"
        summary={filtered ? `Showing ${matched} of ${total} settings` : undefined}
      />
      <div className="dev-groups-grid">
        {groups.map(({ group, specs }) => {
          const visibleSpecs = filtered
            ? specs.filter((spec) => specMatches(spec, values, trimmed, filter))
            : specs;
          return (
            <SettingsSection
              key={group}
              title={GROUP_TITLES[group]}
              headingId={`dev-group-${group}`}
            >
              {visibleSpecs.length === 0 ? (
                <p className="settings-empty">No matching settings in this section.</p>
              ) : (
                visibleSpecs.map((spec) => (
                  <Setting key={spec.key} spec={spec} settings={settings} stepUp={stepUp} />
                ))
              )}
              {group === 'after_pr' && specs.some((s) => ACCOUNT_KEYS.includes(s.key)) && (
                <AccountLink onOpen={onOpenAccount} />
              )}
            </SettingsSection>
          );
        })}
      </div>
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
    <SettingsSection title="Standards" headingId="dev-standards-section">
      <StandardsEditor
        title="Standards"
        emptyHint={STANDARDS_HINT}
        load={withExpiry(() => client.getStandards(), onUnauthorized)}
        save={withExpiry((doc) => client.putStandards(doc), onUnauthorized)}
      />
    </SettingsSection>
  );
}

export function DevelopmentPage(props: DevelopmentPageProps) {
  const { client, stepUp, onUnauthorized, onOpenAccount, catalogue = DEV_SETTINGS } = props;
  const settings = useDevelopmentSettings(client, onUnauthorized);
  const groups = groupsOf(catalogue);
  return (
    <SettingsPage
      width="list"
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
