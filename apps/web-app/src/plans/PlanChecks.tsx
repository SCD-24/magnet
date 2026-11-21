import { useState } from 'react';
import { CHECK_BINDING_HELP } from '@magnet/api-contract/plan';
import type { CheckProposalView, PlanChecksView } from '@magnet/api-contract/plan-view';
import type { PlansApi } from './plansApi';
import { PlanCheckHealth } from './PlanCheckHealth';
import { PlanChecksApproved, ScriptBlock } from './PlanChecksApproved';
import { PlanChecksRuns } from './PlanChecksRuns';
import { usePlanChecks } from './usePlans';

/** The honest claim above the buttons; CHECK_BINDING_HELP follows it. */
export const HONEST_CLAIM =
  "Approved checks run in this agent's computer on a clean copy of the code; the setup command may reach the package registries, the other checks have no network. Approving a command approves the script shown; a script that changes later asks you again.";
/** Shown on a proposal that replaces an approved check whose script differs. */
export const SCRIPT_CHANGED_NOTE = 'The script of this approved check changed.';

/** Props of {@link PlanChecks}. */
export interface PlanChecksProps {
  api: Pick<PlansApi, 'decideChecks' | 'setCheck' | 'removeCheck' | 'setRepoChecks'>;
  planId: string;
  checks: PlanChecksView;
  /** Receives the fresh checks of every successful action. */
  onChecks: (checks: PlanChecksView) => void;
  onUnauthorized: () => void;
}

type Shown = { tier: string; command: string; script_text: string; script_bound: boolean };

/** One side of an old-against-new display: tier, command and script under a label. */
function Side({ label, id, shown }: { label: string; id: string; shown: Shown }) {
  return (
    <div role="group" aria-label={`${label}: ${id}`} className="plan-side">
      <p className="plan-label">{label}</p>
      <p>
        <span className="plan-badge">{shown.tier}</span>
      </p>
      <code className="plan-code">{shown.command}</code>
      <ScriptBlock script={shown} />
    </div>
  );
}

/** The difference notes in words: which of command, tier and script differ. */
function differences(proposal: CheckProposalView): string[] {
  const { previous } = proposal;
  if (!previous) return [];
  return [
    previous.command !== proposal.command && 'command changed',
    previous.tier !== proposal.tier && 'tier changed',
    previous.script_text !== proposal.script_text && 'script changed',
  ].filter((note): note is string => note !== false);
}

/** A proposal that replaces an approved check: the approved one beside the proposed one. */
function Replacement({ proposal }: { proposal: CheckProposalView }) {
  const notes = differences(proposal);
  const id = proposal.check_id;
  return (
    <>
      {notes.includes('script changed') && <p className="plan-warning">{SCRIPT_CHANGED_NOTE}</p>}
      <ul className="plan-flags">
        {notes.map((note) => (
          <li key={note} className="plan-warning">
            {note}
          </li>
        ))}
      </ul>
      {proposal.previous && <Side label="Approved now" id={id} shown={proposal.previous} />}
      <Side label="Proposed" id={id} shown={proposal} />
    </>
  );
}

/** One proposal with its checkbox; a new check shows its tier, command and script. */
function Proposal(props: { proposal: CheckProposalView; ticked: boolean; onToggle: () => void }) {
  const { proposal } = props;
  return (
    <li className="plan-item">
      <label className="plan-item-head">
        <input
          type="checkbox"
          aria-label={`Select ${proposal.check_id}`}
          checked={props.ticked}
          onChange={props.onToggle}
        />
        <span className="plan-code">{proposal.check_id}</span>
      </label>
      {proposal.replaces ? (
        <Replacement proposal={proposal} />
      ) : (
        <Side label="Proposed" id={proposal.check_id} shown={proposal} />
      )}
    </li>
  );
}

/** The hashes still ticked (all are, until one is unticked) and the toggle of one. */
function useTicks(pending: CheckProposalView[]) {
  const [unticked, setUnticked] = useState<ReadonlySet<string>>(new Set());
  const toggle = (hash: string): void =>
    setUnticked((now) => {
      const next = new Set(now);
      if (!next.delete(hash)) next.add(hash);
      return next;
    });
  const selected = pending.map((p) => p.approval_hash).filter((hash) => !unticked.has(hash));
  return { selected, toggle, ticked: (hash: string) => !unticked.has(hash) };
}

type Decide = (approve: string[], reject: string[]) => Promise<void>;

/** The Approve selected and Reject selected buttons; each is one request. */
function DecisionButtons(props: { selected: string[]; busy: boolean; decide: Decide }) {
  const off = props.busy || props.selected.length === 0;
  return (
    <div className="plan-buttons">
      <button
        type="button"
        className="plan-primary"
        disabled={off}
        onClick={() => void props.decide(props.selected, [])}
      >
        Approve selected
      </button>
      <button
        type="button"
        className="plan-button"
        disabled={off}
        onClick={() => void props.decide([], props.selected)}
      >
        Reject selected
      </button>
    </div>
  );
}

/** The proposals card: the list, the honest claim and the Approve and Reject buttons. */
function Proposals(props: { pending: CheckProposalView[]; decide: Decide; busy: boolean }) {
  const ticks = useTicks(props.pending);
  return (
    <section className="plan-needs" aria-label="Checks to approve">
      <h4>Checks to approve</h4>
      <ul className="plan-items">
        {props.pending.map((p) => (
          <Proposal
            key={p.approval_hash}
            proposal={p}
            ticked={ticks.ticked(p.approval_hash)}
            onToggle={() => ticks.toggle(p.approval_hash)}
          />
        ))}
      </ul>
      <p>{HONEST_CLAIM}</p>
      <p>{CHECK_BINDING_HELP}</p>
      <DecisionButtons selected={ticks.selected} busy={props.busy} decide={props.decide} />
    </section>
  );
}

/**
 * The checks card of the Plan view: the proposals the user approves or rejects, the approved
 * checks, the no-checks switch and the recent runs. Scripts and output are plain text.
 * @param props - the plans client, the plan id, the checks and the callbacks.
 * @returns the checks card.
 */
export function PlanChecks(props: PlanChecksProps) {
  const { checks } = props;
  const actions = usePlanChecks(props);
  return (
    <section className="plan-checks" aria-label="Checks">
      {actions.error && (
        <p role="alert" className="plan-error">
          {actions.error}
        </p>
      )}
      {checks.pending.length > 0 && (
        <Proposals pending={checks.pending} decide={actions.decide} busy={actions.busy} />
      )}
      <PlanChecksApproved
        approved={checks.approved}
        noChecks={checks.no_checks}
        actions={actions}
      />
      <PlanChecksRuns runs={checks.runs} />
      <PlanCheckHealth health={checks.health} />
    </section>
  );
}
