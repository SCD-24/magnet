import { useCallback, useEffect, useState } from 'react';
import type { Agent, Api } from '../api';
import type { StepUpState } from '../auth';
import type { AllowEntry, Bundle, GateApi } from '../gateApi';
import { AllowlistSection } from './AllowlistSection';
import { BundlesSection } from './BundlesSection';
import { useGate } from './GateContext';
import { PrApprovalSection } from './PrApprovalSection';
import { SkipAllSection } from './SkipAllSection';

/** Props of GateSettings. */
export interface GateSettingsProps {
  api: Api;
  stepUp: (state: StepUpState) => Promise<void>;
  onUnauthorized: () => void;
  /** Back from a step-up that skip-all asked for. */
  resumeSkipAll?: boolean;
  /** Back from a step-up an all-agent allowlist add or a bundle asked for. */
  resumeDestinations?: DestinationsResume | undefined;
}

/** What the allowlist and bundles resume from after a step-up redirect. */
export type DestinationsResume = Pick<StepUpState, 'allowHost' | 'bundleId'>;

/** The allowlist and bundles, read together: allowing a bundle changes the allowlist. */
function useDestinations(gate: GateApi) {
  const [entries, setEntries] = useState<AllowEntry[]>([]);
  const [bundles, setBundles] = useState<Bundle[]>([]);
  const reload = useCallback(async () => {
    const [allow, listed] = await Promise.all([gate.listAllow(), gate.listBundles()]);
    setEntries(allow.entries);
    setBundles(listed.bundles);
  }, [gate]);
  useEffect(() => {
    reload().catch(() => undefined);
  }, [reload]);
  return { entries, bundles, reload };
}

function useAgents(api: Api): Agent[] {
  const [agents, setAgents] = useState<Agent[]>([]);
  useEffect(() => {
    api
      .listAgents()
      .then((page) => setAgents(page.agents))
      .catch(() => undefined);
  }, [api]);
  return agents;
}

function Destinations(props: GateSettingsProps & { gate: GateApi }) {
  const { api, gate, stepUp, onUnauthorized, resumeDestinations: resume } = props;
  const { entries, bundles, reload } = useDestinations(gate);
  const agents = useAgents(api);
  const common = { gate, reload, stepUp, onUnauthorized };
  return (
    <>
      <AllowlistSection {...common} {...{ entries, agents }} resumeHost={resume?.allowHost} />
      <BundlesSection {...common} {...{ bundles, entries }} resumeBundleId={resume?.bundleId} />
    </>
  );
}

/**
 * The gate's settings: no gate section while off, the allowlist and bundles in shadow so a person can
 * prepare before flipping, and skip-all too in enforce.
 * @param props - backend, step-up trigger and unauthorized handler.
 * The pull-request approval choices show in every mode, while the deployment serves them.
 * @returns the sections for the current mode.
 */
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
