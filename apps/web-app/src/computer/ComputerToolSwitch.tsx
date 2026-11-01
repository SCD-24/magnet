import {
  FirstPartyToolSwitch,
  type FirstPartyToolSwitchProps,
} from '../agents/FirstPartyToolSwitch';

/** Props of ComputerToolSwitch. */
export type ComputerToolSwitchProps = Pick<
  FirstPartyToolSwitchProps,
  'api' | 'agentId' | 'onUnauthorized'
>;

/**
 * Switch that gives the agent the computer tool or takes it away.
 * @param props - backend, agent and unauthorized handler.
 * @returns the switch with its error message.
 */
export function ComputerToolSwitch(props: ComputerToolSwitchProps) {
  return (
    <FirstPartyToolSwitch
      {...props}
      toolId="computer"
      label="Let this agent use its computer"
      description="the computer setting"
    />
  );
}
