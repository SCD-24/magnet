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

/** Props of AccountSettings. */
export interface AccountSettingsProps {
  api: Api;
  stepUp: (state: StepUpState) => Promise<void>;
  onUnauthorized: () => void;
  /** Link code to re-enter after a step-up redirect. */
  linkCode?: string;
  /** Back from a step-up that the skip-all switch asked for. */
  resumeSkipAll?: boolean;
  /** Back from a step-up an allowlist add or a bundle asked for: which site or bundle. */
  resumeDestinations?: DestinationsResume;
  /** Called after a model provider is connected or disconnected. */
  onProvidersChanged?: (ready?: boolean) => void;
  /** Opens an agent's Computer tab (leaving Settings); the Secrets table's buttons use it. */
  onOpenAgentComputer?: (agentId: string) => void;
  /** Id of a row to scroll to and highlight on open. */
  row?: string;
}

/** Props of ChannelsSettings. */
export interface ChannelsSettingsProps extends Omit<AccountSettingsProps, 'row'> {
  /** Deep-link target: the tab to open and optionally a row to reveal. */
  target?: SettingsTarget;
}

/**
 * Counts provider changes, so the decisions list reloads, and passes each change on.
 * @param notify - called after each change, if given.
 * @returns the count and the change handler.
 */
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
      <div className="account-group">
        <div className="account-col">
          <ModelProvidersSection {...{ api, onUnauthorized, onChanged }} />
        </div>
        <div className="account-col">
          <DecisionsSection key={providersRev} {...{ api, onUnauthorized }} />
          <RetrievalSection {...{ api, onUnauthorized }} />
        </div>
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

/**
 * The Account page, in three groups: models and search, secrets and access, defaults and channels.
 * @param props - backend, step-up trigger, unauthorized handler, resume state and optional row.
 * @returns the page.
 */
export function AccountSettings(props: AccountSettingsProps) {
  const identities = useIdentities(props.api, props.onUnauthorized);
  const [providersRev, onChanged] = useProvidersRev(props.onProvidersChanged);
  useRowHighlight(props.row);
  const group = { ...props, providersRev, identities };
  return (
    <SettingsPage width="wide" title={ACCOUNT_TITLE} description={ACCOUNT_DESCRIPTION}>
      <ModelsGroup {...group} onChanged={onChanged} />
      <SecretsGroup {...props} />
      <DefaultsGroup {...group} />
    </SettingsPage>
  );
}

/**
 * The Account page while the agents are being refreshed.
 * @returns the page with its status line.
 */
export function AccountRefreshing() {
  return (
    <SettingsPage title={ACCOUNT_TITLE} description={ACCOUNT_DESCRIPTION}>
      <Status text="Refreshing your agents…" />
    </SettingsPage>
  );
}

/**
 * The Appearance page.
 * @param props - optional row to scroll to and highlight on open.
 * @returns the page.
 */
export function AppearanceSettings(props: { row?: string }) {
  useRowHighlight(props.row);
  return (
    <SettingsPage title="Appearance" description="How the app looks on this device.">
      <AppearanceSection />
    </SettingsPage>
  );
}

/**
 * The About page.
 * @param props - optional row to scroll to and highlight on open.
 * @returns the page.
 */
export function AboutSettings(props: { row?: string }) {
  useRowHighlight(props.row);
  return (
    <SettingsPage title="About" description="Version and build information.">
      <AboutSection />
    </SettingsPage>
  );
}

/**
 * Compatibility wrapper: opens the page the target names (Account by default).
 * @param props - page props plus the optional deep-link target.
 * @returns the page.
 */
export function ChannelsSettings({ target, ...rest }: ChannelsSettingsProps) {
  if (target?.tab === 'appearance') return <AppearanceSettings row={target.row} />;
  if (target?.tab === 'about') return <AboutSettings row={target.row} />;
  return <AccountSettings {...rest} row={target?.row} />;
}
