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

/** A link to the Computer page that opens it in the app, or plain text without a callback. */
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

/** Props of the notes under the placement that link to the Computer page. */
export interface ComputerPageLinkProps {
  /** Opens the Computer page; without it the notes name it without a link. */
  onOpenComputer?: (() => void) | undefined;
}

/**
 * The line for an agent on the shared computer: its settings live on the Computer page.
 * @param props - the callback that opens the Computer page.
 * @returns the line with its link.
 */
function SharedComputerNote({ onOpenComputer }: ComputerPageLinkProps) {
  return (
    <p className="settings-help">
      This agent works on your shared computer.{' '}
      <ComputerLink onOpen={onOpenComputer}>Shared computer settings</ComputerLink>
    </p>
  );
}

/** Props of OwnComputerPackages. */
export type OwnComputerPackagesProps = ComputerPageLinkProps & {
  api: ComputerApi;
  agentId: string;
  /** True while the Computer tab is showing; the packages load the first time it is. */
  active: boolean;
  onUnauthorized: () => void;
};

/**
 * An own computer's pending reinstall offer, and a link to the Computer page, where the approved
 * packages (kept per user) are listed.
 * @param props - api, agent, tab activity, sign-out callback and the Computer page callback.
 * @returns the offer (if any) and the link.
 */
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

/**
 * The aside for {@link AgentComputerExtras} in the agent tab: on the shared computer a line that
 * links to its settings on the Computer page; on its own computer the pending reinstall offer and a
 * link to the approved packages there.
 * @param props - api, agent, tab activity, sign-out callback and the Computer page callback.
 * @returns the aside for each saved placement.
 */
export function computerPageAside(props: OwnComputerPackagesProps): PlacementAside {
  return {
    shared: <SharedComputerNote onOpenComputer={props.onOpenComputer} />,
    own: <OwnComputerPackages {...props} />,
  };
}

/** What follows the placement controls, for each saved placement. */
export interface PlacementAside {
  shared: ReactNode;
  own: ReactNode;
}

/** Props of AgentComputerExtras. */
export interface AgentComputerExtrasProps {
  settings: ComputerSettingsControl;
  restart: RestartControl;
  /** What follows the controls, by the saved placement. */
  aside?: PlacementAside | undefined;
}

/**
 * What follows the placement form, by the saved placement: for an agent's own computer, Restart to
 * apply and Reset system disk (both through the agent's restart control); then the caller's aside.
 * The shared computer's restart and reset live on the Computer page.
 * @param props - the settings and restart controls and the aside.
 * @returns the controls, or nothing before the settings load.
 */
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
