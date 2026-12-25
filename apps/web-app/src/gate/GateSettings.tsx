import { useCallback, useEffect, useState } from 'react';
import { isUnauthorized, type Agent, type Api } from '../api';
import type { StepUpState } from '../auth';
import type { AllowEntry, Bundle, GateApi } from '../gateApi';
import { AllowlistSection } from './AllowlistSection';
import { BundlesSection } from './BundlesSection';
import { useGate } from './GateContext';
import { PrApprovalSection } from './PrApprovalSection';
import { SkipAllSection } from './SkipAllSection';

export interface GateSettingsProps {
  api: Api;
  stepUp: (state: StepUpState) => Promise<void>;
  onUnauthorized: () => void;
  resumeSkipAll?: boolean;
  resumeDestinations?: DestinationsResume | undefined;
}

export type DestinationsResume = Pick<StepUpState, 'allowHost' | 'bundleId'>;

function useDestinations(gate: GateApi, onUnauthorized: () => void) {
  const [entries, setEntries] = useState<AllowEntry[]>([]);
  const [bundles, setBundles] = useState<Bundle[]>([]);
  const reload = useCallback(async () => {
    const [allow, listed] = await Promise.all([gate.listAllow(), gate.listBundles()]);
    setEntries(allow.entries);
    setBundles(listed.bundles);
  }, [gate]);
  useEffect(() => {
    reload().catch((error: unknown) => {
      if (isUnauthorized(error)) onUnauthorized();
    });
  }, [reload, onUnauthorized]);
  return { entries, bundles, reload };
}

function useAgents(api: Api, onUnauthorized: () => void): Agent[] {
  const [agents, setAgents] = useState<Agent[]>([]);
  useEffect(() => {
    api
      .listAgents()
      .then((page) => setAgents(page.agents))
      .catch((error: unknown) => {
        if (isUnauthorized(error)) onUnauthorized();
      });
  }, [api, onUnauthorized]);
  return agents;
}

function Destinations(props: GateSettingsProps & { gate: GateApi }) {
  const { api, gate, stepUp, onUnauthorized, resumeDestinations: resume } = props;
  const { entries, bundles, reload } = useDestinations(gate, onUnauthorized);
  const agents = useAgents(api, onUnauthorized);
  const common = { gate, reload, stepUp, onUnauthorized };
  return (
    <>
      <AllowlistSection {...common} {...{ entries, agents }} resumeHost={resume?.allowHost} />
      <BundlesSection {...common} {...{ bundles, entries }} resumeBundleId={resume?.bundleId} />
    </>
  );
}

export function GateSettings(props: GateSettingsProps) {
  const { status, gate } = useGate();
  if (!gate) return null;
  const pullRequests = (
    <PrApprovalSection gate={gate} stepUp={props.stepUp} onUnauthorized={props.onUnauthorized} />
  );
  if (status.mode === 'off') return pullRequests;
  return (
    <>
      <Destinations {...props} gate={gate} />
      {pullRequests}
      {status.mode === 'enforce' && (
        <SkipAllSection
          stepUp={props.stepUp}
          onUnauthorized={props.onUnauthorized}
          resumed={props.resumeSkipAll === true}
        />
      )}
    </>
  );
}
