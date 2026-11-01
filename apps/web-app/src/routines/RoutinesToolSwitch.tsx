import {
  FirstPartyToolSwitch,
  type FirstPartyToolSwitchProps,
} from '../agents/FirstPartyToolSwitch';

/** Props of RoutinesToolSwitch: the same ones ComputerToolSwitch takes. */
export type RoutinesToolSwitchProps = Pick<
  FirstPartyToolSwitchProps,
  'api' | 'agentId' | 'onUnauthorized' | 'onToolChange'
>;

/**
 * Switch that lets the agent manage its own routines from chat, or takes that away.
 * @param props - backend, agent and unauthorized handler.
 * @returns the switch with its error message.
 */
export function RoutinesToolSwitch(props: RoutinesToolSwitchProps) {
  return (
    <FirstPartyToolSwitch
      {...props}
      toolId="routines"
      label="Let this agent manage its routines from chat"
      description="the routines setting"
    />
  );
}
