import {
  FirstPartyToolSwitch,
  type FirstPartyToolSwitchProps,
} from '../agents/FirstPartyToolSwitch';

export type RoutinesToolSwitchProps = Pick<
  FirstPartyToolSwitchProps,
  'api' | 'agentId' | 'onUnauthorized' | 'onToolChange'
>;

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
