import { useState, type ReactNode } from 'react';
import type { Api } from '../api';
import type { StepUpState } from '../auth';
import type { SettingsTabId, SettingsTarget } from '../settingsLink';
import { GateSettings } from '../gate/GateSettings';
import { AboutSection } from './AboutSection';
import { AppearanceSection } from './AppearanceSection';
import { DecisionsSection } from './DecisionsSection';
import { IdentitiesSection } from './IdentitiesSection';
import { LinkSection } from './LinkSection';
import { ModelProvidersSection } from './ModelProvidersSection';
import { SecretsSection } from './SecretsSection';
import { SettingsTabs } from './SettingsTabs';
import { useIdentities } from './useIdentities';
import { useRowHighlight } from './useRowHighlight';

const noop = (): void => undefined;

/** Props of ChannelsSettings. */
export interface ChannelsSettingsProps {
  api: Api;
  stepUp: (state: StepUpState) => Promise<void>;
  onUnauthorized: () => void;
  /** Link code to re-enter after a step-up redirect. */
  linkCode?: string;
  /** Back from a step-up that the skip-all switch asked for. */
  resumeSkipAll?: boolean;
  /** Called after a model provider is connected or disconnected. */
  onProvidersChanged?: (ready?: boolean) => void;
  /** Deep-link target: the tab to open and optionally a row to reveal. */
  target?: SettingsTarget;
}

/** Each provider connect or disconnect bumps the revision, which remounts (reloads) Decisions. */
interface Panel {
  identities: ReturnType<typeof useIdentities>;
  providersRev: number;
  onProvidersChanged: (ready?: boolean) => void;
}

function accountPanel(props: ChannelsSettingsProps, panel: Panel) {
  const { api, stepUp, onUnauthorized, linkCode } = props;
  const { identities } = panel;
  return (
    <>
      <ModelProvidersSection {...{ api, onUnauthorized }} onChanged={panel.onProvidersChanged} />
      <DecisionsSection key={panel.providersRev} {...{ api, onUnauthorized }} />
      <SecretsSection {...{ api, onUnauthorized }} />
      <LinkSection
        {...{ api, stepUp, onUnauthorized }}
        onLinked={identities.reload}
        initialCode={linkCode}
      />
      <IdentitiesSection identities={identities} />
      <GateSettings {...{ api, stepUp, onUnauthorized }} resumeSkipAll={props.resumeSkipAll} />
    </>
  );
}

function buildPanels(props: ChannelsSettingsProps, panel: Panel): Record<SettingsTabId, ReactNode> {
  return {
    account: accountPanel(props, panel),
    appearance: <AppearanceSection />,
    about: <AboutSection />,
  };
}

/**
 * Settings body: tabs for account (providers, channels), appearance and about.
 * @param props - backend, step-up trigger, unauthorized handler and optional target.
 * @returns the page.
 */
export function ChannelsSettings(props: ChannelsSettingsProps) {
  const identities = useIdentities(props.api, props.onUnauthorized);
  const [tab, setTab] = useState<SettingsTabId>(props.target?.tab ?? 'account');
  const [providersRev, setProvidersRev] = useState(0);
  const onProvidersChanged = (ready?: boolean): void => {
    setProvidersRev((n) => n + 1);
    (props.onProvidersChanged ?? noop)(ready);
  };
  const panels = buildPanels(props, { identities, providersRev, onProvidersChanged });
  useRowHighlight(props.target?.row);
  return (
    <div className="settings">
      <div className="settings-page">
        <SettingsTabs active={tab} onSelect={setTab} panels={panels} />
      </div>
    </div>
  );
}
