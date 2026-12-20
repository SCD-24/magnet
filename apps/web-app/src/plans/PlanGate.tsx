import type { GateViewState } from '@magnet/api-contract/plan';
import type { PlanGateView } from '@magnet/api-contract/plan-view';
import type { StepUpState } from '../auth';
import type { GateCalls, PlanDetail } from './plansApi';
import { PlanGateSettings } from './PlanGateSettings';
import { usePlanGate } from './usePlans';

export const GATE_CLAIM =
  'The gate shows that the approved commands passed on this commit and that a reviewer magnet started recorded its findings. It cannot show that the tests are good.';
export const CHECK_FILES_TEXT = 'This change touches files that define the checks:';
export const PR_BLOCKED_TEXT =
  'An unattended run wanted to open (or merge) a pull request and was stopped. Do it in a chat while you are here, or choose "Ask me every time" in Settings so it can wait for your approval.';

const STATE_WORDS: Record<GateViewState, string> = {
  passed: 'passed',
  failed: 'not passed',
  needs_ack: 'waits for you',
  stale: 'passed earlier; the plan was reopened, so it counts no more',
};
const SHA_SHOWN = 12;

export interface PlanGateProps {
  api: Pick<GateCalls, 'acknowledgeGate' | 'setDevGate'>;
  plan: Pick<PlanDetail, 'id' | 'agent_id' | 'gate' | 'dev_gate' | 'pr_blocked'>;
  onReload: () => void;
  onUnauthorized: () => void;
  stepUp?: (state: StepUpState) => Promise<void>;
}

function GateStatus({ gate }: { gate: PlanGateView }) {
  const base = gate.remote_base_sha;
  const commit = `Commit ${gate.commit_sha.slice(0, SHA_SHOWN)}`;
  return (
    <>
      <p>{`Gate: ${STATE_WORDS[gate.state]}`}</p>
      <p className="plan-muted">
        {base ? `${commit}, compared with base ${base.slice(0, SHA_SHOWN)}` : commit}
      </p>
      <ul className="plan-flags" aria-label="Gate clauses">
        {gate.clauses.map((clause) => (
          <li key={clause.id} className={clause.ok ? undefined : 'plan-warning'}>
            <span aria-hidden="true">{clause.ok ? '✓ ' : '✗ '}</span>
            {`${clause.id}: ${clause.ok ? 'ok' : 'not ok'}. ${clause.detail}`}
          </li>
        ))}
      </ul>
    </>
  );
}

function Acknowledge(props: {
  gate: PlanGateView;
  busy: boolean;
  onAck: (commit: string) => void;
}) {
  const { gate, busy, onAck } = props;
  return (
    <div className="plan-gate-ack">
      <p className="plan-warning">{CHECK_FILES_TEXT}</p>
      <ul className="plan-paths">
        {gate.check_files.map((path) => (
          <li key={path}>{path}</li>
        ))}
      </ul>
      <button
        type="button"
        className="plan-button"
        disabled={busy}
        onClick={() => onAck(gate.commit_sha)}
      >
        I have looked at these changes
      </button>
    </div>
  );
}

type GateState = ReturnType<typeof usePlanGate>;

function GateFooter({ config, state }: { config: PlanGateProps; state: GateState }) {
  const { plan, stepUp } = config;
  const settings = state.devGate ?? plan.dev_gate;
  const verify =
    stepUp && (() => void stepUp({ approvalId: '', threadId: '', agentId: plan.agent_id }));
  return (
    <>
      {settings && (
        <PlanGateSettings
          settings={settings}
          busy={state.busy}
          onSet={(body) => void state.setSwitch(body)}
          onVerify={verify}
          needsStepUp={state.needsStepUp}
        />
      )}
      {plan.pr_blocked && <p className="plan-warning">{PR_BLOCKED_TEXT}</p>}
      {state.error && (
        <p role="alert" className="plan-error">
          {state.error}
        </p>
      )}
    </>
  );
}

export function PlanGate(props: PlanGateProps) {
  const { plan } = props;
  const { gate } = plan;
  const state = usePlanGate({
    ...{ api: props.api, planId: plan.id, agentId: plan.agent_id },
    ...{ onReload: props.onReload, onUnauthorized: props.onUnauthorized },
  });
  return (
    <section className="plan-section" aria-label="Ship gate">
      <h4>Ship gate</h4>
      {gate && <GateStatus gate={gate} />}
      {gate?.state === 'needs_ack' && (
        <Acknowledge gate={gate} busy={state.busy} onAck={(c) => void state.acknowledge(c)} />
      )}
      <p className="plan-muted">{GATE_CLAIM}</p>
      <GateFooter config={props} state={state} />
    </section>
  );
}
