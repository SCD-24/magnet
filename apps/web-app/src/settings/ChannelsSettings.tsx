import type { Agent, Api } from '../api';
import type { StepUpState } from '../auth';
import { IdentitiesSection } from './IdentitiesSection';
import { LinkSection } from './LinkSection';
import { ModelProvidersSection } from './ModelProvidersSection';
import { ModelSection, type ModelSectionProps } from './ModelSection';
import { PrefsSection } from './PrefsSection';
import { useIdentities } from './useIdentities';

const noop = (): void => undefined;

/** Props of ChannelsSettings. */
export interface ChannelsSettingsProps {
  api: Api;
  agents: Agent[];
  stepUp: (state: StepUpState) => Promise<void>;
  onUnauthorized: () => void;
  /** Link code to re-enter after a step-up redirect. */
  linkCode?: string;
  /** Called after a model provider is connected or disconnected. */
  onProvidersChanged?: (ready?: boolean) => void;
  /** Called with an agent's new pin after a model save or conflict. */
  onAgentChanged?: ModelSectionProps['onAgentChanged'];
}

/**
 * Settings page: link channels, manage linked identities and per-agent notifications.
 * @param props - backend, agents, step-up trigger and unauthorized handler.
 * @returns the page.
 */
export function ChannelsSettings(props: ChannelsSettingsProps) {
  const { api, agents, stepUp, onUnauthorized, linkCode, onAgentChanged } = props;
  const identities = useIdentities(api, onUnauthorized);
  return (
    <div className="settings">
      <div className="settings-page">
        <h2>Channels and notifications</h2>
        <ModelProvidersSection
          {...{ api, onUnauthorized }}
          onChanged={props.onProvidersChanged ?? noop}
        />
        <LinkSection
          {...{ api, stepUp, onUnauthorized }}
          onLinked={identities.reload}
          initialCode={linkCode}
        />
        <IdentitiesSection identities={identities} />
        <PrefsSection {...{ api, agents, onUnauthorized }} />
        <ModelSection {...{ api, agents, onUnauthorized, onAgentChanged }} />
      </div>
    </div>
  );
}
