import { useRef, useState, type MouseEvent, type MutableRefObject } from 'react';
import { SKILL_INSTRUCTIONS_MAX, SKILL_INSTRUCTIONS_MIN } from '@magnet/api-contract/skills';
import { ApiError } from '../api';
import { findHighlights, type HighlightKind, type HighlightSpan } from './highlight';
import { lineDiff, type DiffLine } from './lineDiff';
import type { ProposalEdits, ProposalItem, ReviewApi } from './reviewApi';
import { screenSkillText } from './skillScreen';

/** Shown when the skill was saved again after the agent drafted the proposal. */
export const BASE_CHANGED_TEXT = 'The skill changed since this was drafted';
/** The flag of a proposal drafted after the agent read outside content (not a block). */
export const OUTSIDE_CONTENT_TEXT = 'The agent had read outside content in this task';
/** Shown when a decision fails for any other reason. */
export const DECIDE_FAILED_TEXT = 'Could not save your decision. Try again.';

/** The inline message of each 409 refusal, by server error code. */
export const CONFLICT_TEXTS: Readonly<Record<string, string>> = {
  base_changed: BASE_CHANGED_TEXT,
  key_taken: 'A skill with this name exists now, so this one cannot be added.',
  skill_gone: 'The skill was deleted since this was drafted.',
  already_decided: 'This proposal was already decided.',
};

const KIND_LABELS: Readonly<Record<HighlightKind, string>> = {
  url: 'Address',
  host: 'Host',
  ip: 'IP address',
  command: 'Command',
};

/** What the user decided. */
export type Decision = 'accepted' | 'rejected';

/** Props of ProposalCard. */
export interface ProposalCardProps {
  proposal: ProposalItem;
  api: Pick<ReviewApi, 'accept' | 'reject' | 'get'>;
  onUnauthorized: () => void;
  /** Called with the decided proposal once Accept or Reject went through. */
  onDecided: (proposal: ProposalItem, decision: Decision) => void;
  /** Opens the drafting agent's chat; without it the agent's name is plain text. */
  onOpenAgent?: (agentId: string) => void;
}

function errorText(error: unknown): string {
  const conflict = error instanceof ApiError && error.code === 'conflict';
  return (conflict && CONFLICT_TEXTS[error.reason]) || DECIDE_FAILED_TEXT;
}

/** What a decision needs to report its outcome on the card. */
interface DecideContext {
  latest: MutableRefObject<ProposalCardProps>;
  id: string;
  setBusy: (busy: boolean) => void;
  setMessage: (message: string) => void;
  setProposal: (proposal: ProposalItem) => void;
}

/** Shows why a decision failed; after `base_changed` the card reloads with the new diff. */
async function showFailure(error: unknown, ctx: DecideContext): Promise<void> {
  if (error instanceof ApiError && error.code === 'unauthorized') {
    return ctx.latest.current.onUnauthorized();
  }
  ctx.setMessage(errorText(error));
  const changed = error instanceof ApiError && error.reason === 'base_changed';
  if (changed) ctx.setProposal(await ctx.latest.current.api.get(ctx.id));
}

/** Runs `call`, then reports the decided proposal or shows why it failed. */
function decider(ctx: DecideContext) {
  return (decision: Decision, call: () => Promise<ProposalItem>) => async (): Promise<void> => {
    ctx.setBusy(true);
    ctx.setMessage('');
    try {
      ctx.latest.current.onDecided(await call(), decision);
    } catch (error) {
      await showFailure(error, ctx).catch(() => undefined);
      ctx.setBusy(false);
    }
  };
}

/** The card's proposal (reloaded after `base_changed`), the edited text, and the decisions. */
function useProposalCard(props: ProposalCardProps) {
  const [proposal, setProposal] = useState(props.proposal);
  const [draft, setDraft] = useState(props.proposal.instructions);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const latest = useRef(props);
  latest.current = props;
  const run = decider({ latest, id: proposal.id, setBusy, setMessage, setProposal });
  const edits: ProposalEdits | undefined =
    draft === proposal.instructions ? undefined : { instructions: draft };
  const accept = run('accepted', () => latest.current.api.accept(proposal.id, edits));
  const reject = run('rejected', () => latest.current.api.reject(proposal.id));
  return { proposal, draft, setDraft, busy, message, accept, reject };
}

/** The drafting agent's name, as a link to its chat when it can be opened. */
function AgentName({ proposal, onOpenAgent }: Pick<ProposalCardProps, 'proposal' | 'onOpenAgent'>) {
  const name = proposal.agent_name ?? proposal.agent_id;
  if (!onOpenAgent) return <>{name}</>;
  const open = (event: MouseEvent<HTMLAnchorElement>): void => {
    event.preventDefault();
    onOpenAgent(proposal.agent_id);
  };
  return (
    <a href="/" aria-label={`${name}: open chat`} onClick={open}>
      {name}
    </a>
  );
}

function Origin({ proposal, onOpenAgent }: Pick<ProposalCardProps, 'proposal' | 'onOpenAgent'>) {
  return (
    <>
      <p className="system-description">
        Drafted by <AgentName proposal={proposal} onOpenAgent={onOpenAgent} /> in task{' '}
        <code>{proposal.task_id}</code>.
      </p>
      {proposal.from_outside_content && (
        <p className="system-badge system-badge-warn" role="note">
          {OUTSIDE_CONTENT_TEXT}
        </p>
      )}
    </>
  );
}

function DiffRow({ line }: { line: DiffLine }) {
  if (line.kind === 'added') return <ins>{`+ ${line.text}\n`}</ins>;
  if (line.kind === 'removed') return <del>{`- ${line.text}\n`}</del>;
  return <span>{`  ${line.text}\n`}</span>;
}

/** The line diff of the skill's current instructions against the edited text. */
function Diff({ before, after }: { before: string; after: string }) {
  return (
    <figure className="review-diff">
      <figcaption className="system-card-title">Changes to the current skill</figcaption>
      <pre>
        {lineDiff(before, after).map((line, index) => (
          <DiffRow key={`${index}-${line.kind}`} line={line} />
        ))}
      </pre>
    </figure>
  );
}

/** The spans of `text`, each kind and text once. */
function uniqueSpans(text: string): HighlightSpan[] {
  const seen = new Set<string>();
  return findHighlights(text).filter((span) => {
    const key = `${span.kind}:${span.text}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** The addresses and commands in the text, marked. */
function Highlights({ text, id }: { text: string; id: string }) {
  const spans = uniqueSpans(text);
  if (spans.length === 0) return null;
  return (
    <section aria-labelledby={id}>
      <h3 id={id} className="system-card-title">
        Addresses and commands
      </h3>
      <ul>
        {spans.map((span) => (
          <li key={`${span.kind}:${span.text}`}>
            {KIND_LABELS[span.kind]}:{' '}
            <mark>
              <code>{span.text}</code>
            </mark>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** The unsafe habits the screen found, shown above the actions. */
function Warnings({ text, id }: { text: string; id: string }) {
  const warnings = screenSkillText(text);
  if (warnings.length === 0) return null;
  return (
    <section className="review-warnings" aria-labelledby={id}>
      <h3 id={id} className="system-card-title">
        Warnings
      </h3>
      <ul>
        {warnings.map((warning) => (
          <li key={`${warning.id}-${warning.lineNumber}`}>
            {warning.label} (line {warning.lineNumber}): <code>{warning.line}</code>
          </li>
        ))}
      </ul>
    </section>
  );
}

type CardState = ReturnType<typeof useProposalCard>;

function Editor({ card, id }: { card: CardState; id: string }) {
  return (
    <div className="field">
      <label htmlFor={id}>Proposed instructions</label>
      <textarea
        id={id}
        className="system-textarea"
        rows={10}
        value={card.draft}
        maxLength={SKILL_INSTRUCTIONS_MAX}
        onChange={(event) => card.setDraft(event.target.value)}
      />
    </div>
  );
}

function Actions({ card }: { card: CardState }) {
  const tooShort = card.draft.trim().length < SKILL_INSTRUCTIONS_MIN;
  return (
    <div className="app-actions">
      <button
        type="button"
        className="button button-primary button-sm"
        disabled={card.busy || tooShort}
        onClick={() => void card.accept()}
      >
        Accept
      </button>
      <button
        type="button"
        className="button button-sm"
        disabled={card.busy}
        onClick={() => void card.reject()}
      >
        Reject
      </button>
    </div>
  );
}

/**
 * Card of one pending proposal: the editable proposed text, the diff of a change, the drafting
 * agent and task, the outside-content flag, the addresses and commands, the screen's warnings,
 * and Accept (with the edited text only when it changed) and Reject.
 * @param props - the proposal, the client and the decision callbacks.
 * @returns the card.
 */
export function ProposalCard(props: ProposalCardProps) {
  const card = useProposalCard(props);
  const { proposal } = card;
  const id = `proposal-${proposal.id}`;
  return (
    <li>
      <section className="system-card" aria-labelledby={`${id}-title`}>
        <Title proposal={proposal} id={`${id}-title`} />
        <Origin proposal={proposal} onOpenAgent={props.onOpenAgent} />
        <Editor card={card} id={`${id}-text`} />
        {proposal.kind === 'update' && proposal.current && (
          <Diff before={proposal.current.instructions} after={card.draft} />
        )}
        <Highlights text={card.draft} id={`${id}-marks`} />
        <Warnings text={card.draft} id={`${id}-warnings`} />
        {card.message && (
          <p className="field-error" role="alert">
            {card.message}
          </p>
        )}
        <Actions card={card} />
      </section>
    </li>
  );
}

/** The skill's name with what the proposal does, and its description. */
function Title({ proposal, id }: { proposal: ProposalItem; id: string }) {
  return (
    <>
      <h2 id={id} className="system-card-title">
        {proposal.name}{' '}
        <span className="system-badge">{proposal.kind === 'new' ? 'New skill' : 'Change'}</span>
      </h2>
      <p className="system-description">{proposal.description}</p>
    </>
  );
}
