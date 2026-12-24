import { useState } from 'react';
import type { Api } from '../api';
import type { StepUpState } from '../auth';
import type { SettingsTarget } from '../settingsLink';
import { Status } from '../AppNotices';
import { GateSettings, type DestinationsResume } from '../gate/GateSettings';
import { RetrievalSection } from '../knowledge/RetrievalSection';
import { AboutSection } from './AboutSection';
import { AgentBudgetDefaultSettings } from './AgentBudgetDefaultSettings';
import { AppearanceSection } from './AppearanceSection';
import { DecisionsSection } from './DecisionsSection';
import { IdentitiesSection } from './IdentitiesSection';
import { LinkSection } from './LinkSection';
import { ModelProvidersSection } from './ModelProvidersSection';
import { SecretsSection } from './SecretsSection';
import { SettingsPage, SettingsSection } from './SettingsPage';
import { useIdentities, type Identities } from './useIdentities';
import { useRowHighlight } from './useRowHighlight';

const noop = (): void => undefined;
const ACCOUNT_TITLE = 'Account';
const ACCOUNT_DESCRIPTION = 'Model providers, secrets and linked channels.';

export interface AccountSettingsProps {
  api: Api;
  stepUp: (state: StepUpState) => Promise<void>;
  onUnauthorized: () => void;
  linkCode?: string;
  resumeSkipAll?: boolean;
  resumeDestinations?: DestinationsResume;
  onProvidersChanged?: (ready?: boolean) => void;
  onOpenAgentComputer?: (agentId: string) => void;
  row?: string;
}

export interface ChannelsSettingsProps extends Omit<AccountSettingsProps, 'row'> {
  target?: SettingsTarget;
}

function useProvidersRev(notify?: (ready?: boolean) => void) {
  const [rev, setRev] = useState(0);
  const onChanged = (ready?: boolean): void => {
    setRev((n) => n + 1);
    (notify ?? noop)(ready);
  };
  return [rev, onChanged] as const;
}

type GroupProps = AccountSettingsProps & { providersRev: number; identities: Identities };

function ModelsGroup({
  api,
  onUnauthorized,
  providersRev,
  onChanged,
}: GroupProps & { onChanged: () => void }) {
  return (
    <SettingsSection
      headingId="account-models"
      title="Models and search"
      description="The providers and keys your agents use."
    >
      <div className="account-group account-group-models">
        <ModelProvidersSection {...{ api, onUnauthorized, onChanged }} />
        <DecisionsSection key={providersRev} {...{ api, onUnauthorized }} />
        <RetrievalSection {...{ api, onUnauthorized, providersRev }} />
      </div>
    </SettingsSection>
  );
}

function SecretsGroup(props: AccountSettingsProps) {
  const { api, stepUp, onUnauthorized, resumeSkipAll, resumeDestinations } = props;
  return (
    <SettingsSection
      headingId="account-secrets"
      title="Secrets and access"
      description="What agents may use, and where they may go."
    >
      <div className="account-group">
        <SecretsSection
          {...{ api, stepUp, onUnauthorized, onOpenAgentComputer: props.onOpenAgentComputer }}
        />
        <GateSettings {...{ api, stepUp, onUnauthorized, resumeSkipAll, resumeDestinations }} />
      </div>
    </SettingsSection>
  );
}

function DefaultsGroup({ api, stepUp, onUnauthorized, linkCode, identities }: GroupProps) {
  return (
    <SettingsSection
      headingId="account-defaults"
      title="Defaults and channels"
      description="Starting budget for new agents, and where you get notified."
    >
      <div className="account-group">
        <AgentBudgetDefaultSettings {...{ api, onUnauthorized }} />
        <LinkSection
          {...{ api, stepUp, onUnauthorized, initialCode: linkCode }}
          onLinked={identities.reload}
        />
        <IdentitiesSection identities={identities} />
      </div>
    </SettingsSection>
  );
}

const ACCOUNT_JUMPS: ReadonlyArray<{ id: string; label: string }> = [
  { id: 'account-models', label: 'Models and search' },
  { id: 'account-secrets', label: 'Secrets and access' },
  { id: 'account-defaults', label: 'Defaults and channels' },
];

function AccountJumpBar() {
  const jumpTo = (id: string): void => {
    const el = document.getElementById(id);
    if (el && typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'start' });
  };
  return (
    <div className="settings-jump-bar" role="group" aria-label="Jump to section">
      {ACCOUNT_JUMPS.map(({ id, label }) => (
        <button key={id} type="button" className="button button-sm" onClick={() => jumpTo(id)}>
          {label}
        </button>
      ))}
    </div>
  );
}

export function AccountSettings(props: AccountSettingsProps) {
  const identities = useIdentities(props.api, props.onUnauthorized);
  const [providersRev, onChanged] = useProvidersRev(props.onProvidersChanged);
  useRowHighlight(props.row);
  const group = { ...props, providersRev, identities };
  return (
    <SettingsPage width="wide" title={ACCOUNT_TITLE} description={ACCOUNT_DESCRIPTION}>
      <AccountJumpBar />
      <ModelsGroup {...group} onChanged={onChanged} />
      <SecretsGroup {...props} />
      <DefaultsGroup {...group} />
    </SettingsPage>
  );
}

export function AccountRefreshing() {
  return (
    <SettingsPage title={ACCOUNT_TITLE} description={ACCOUNT_DESCRIPTION}>
      <Status text="Refreshing your agents…" />
    </SettingsPage>
  );
}

export function AppearanceSettings(props: { row?: string }) {
  useRowHighlight(props.row);
  return (
    <SettingsPage title="Appearance" description="How the app looks on this device.">
      <AppearanceSection />
    </SettingsPage>
  );
}

export function AboutSettings(props: { row?: string }) {
  useRowHighlight(props.row);
  return (
    <SettingsPage title="About" description="Version and build information.">
      <AboutSection />
    </SettingsPage>
  );
}

export function ChannelsSettings({ target, ...rest }: ChannelsSettingsProps) {
  if (target?.tab === 'appearance') return <AppearanceSettings row={target.row} />;
  if (target?.tab === 'about') return <AboutSettings row={target.row} />;
  return <AccountSettings {...rest} row={target?.row} />;
}
