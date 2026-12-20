import {
  FirstPartyToolSwitch,
  type FirstPartyToolSwitchProps,
} from '../agents/FirstPartyToolSwitch';

export type ComputerToolSwitchProps = Pick<
  FirstPartyToolSwitchProps,
  'api' | 'agentId' | 'onUnauthorized'
>;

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
