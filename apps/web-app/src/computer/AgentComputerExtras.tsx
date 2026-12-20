import type { MouseEvent, ReactNode } from 'react';
import type { ComputerApi } from '../computerApi';
import { settingsHref } from '../settings/useSettingsRoute';
import { OWN_RESET_EFFECTS, ResetSystemDisk } from '../sharedComputer/ResetSystemDisk';
import { OfferBlock } from './ApprovedPackages';
import { ComputerRestart } from './ComputerRestart';
import type { RestartControl } from './useComputerRestart';
import type { ComputerSettingsControl } from './useComputerSettings';
import { usePackages } from './usePackages';

const OWN_RESET_INTRO =
  "Puts a fresh system on this agent's computer. You see what happens and confirm before anything is sent.";

function ComputerLink({
  onOpen,
  children,
}: {
  onOpen?: (() => void) | undefined;
  children: string;
}) {
  if (!onOpen) return <>{children}</>;
  const open = (event: MouseEvent<HTMLAnchorElement>): void => {
    event.preventDefault();
    onOpen();
  };
  return (
    <a href={settingsHref('shared-computer')} onClick={open}>
      {children}
    </a>
  );
}

export interface ComputerPageLinkProps {
  onOpenComputer?: (() => void) | undefined;
}

function SharedComputerNote({ onOpenComputer }: ComputerPageLinkProps) {
  return (
    <p className="settings-help">
      This agent works on your shared computer.{' '}
      <ComputerLink onOpen={onOpenComputer}>Shared computer settings</ComputerLink>
    </p>
  );
}

export type OwnComputerPackagesProps = ComputerPageLinkProps & {
  api: ComputerApi;
  agentId: string;
  active: boolean;
  onUnauthorized: () => void;
};

function OwnComputerPackages(props: OwnComputerPackagesProps) {
  const { api, agentId, active, onUnauthorized, onOpenComputer } = props;
  const control = usePackages({ api, agentId, enabled: active, onUnauthorized });
  return (
    <>
      <OfferBlock control={control} />
      <p className="settings-help">
        Approved packages are managed on the{' '}
        <ComputerLink onOpen={onOpenComputer}>Computer page</ComputerLink>.
      </p>
    </>
  );
}

export function computerPageAside(props: OwnComputerPackagesProps): PlacementAside {
  return {
    shared: <SharedComputerNote onOpenComputer={props.onOpenComputer} />,
    own: <OwnComputerPackages {...props} />,
  };
}

export interface PlacementAside {
  shared: ReactNode;
  own: ReactNode;
}

export interface AgentComputerExtrasProps {
  settings: ComputerSettingsControl;
  restart: RestartControl;
  aside?: PlacementAside | undefined;
}

export function AgentComputerExtras({ settings, restart, aside }: AgentComputerExtrasProps) {
  const { saved } = settings;
  if (!saved) return null;
  return (
    <>
      {saved.isolated && <ComputerRestart settings={settings} restart={restart} />}
      {saved.isolated && saved.agents_on_vm >= 1 && (
        <section className="placement-restart" aria-label="Reset system disk">
          <p className="placement-option-help">{OWN_RESET_INTRO}</p>
          <ResetSystemDisk
            restart={restart}
            programsRunning={saved.programs_running}
            effects={OWN_RESET_EFFECTS}
          />
        </section>
      )}
      {saved.isolated ? aside?.own : aside?.shared}
    </>
  );
}
