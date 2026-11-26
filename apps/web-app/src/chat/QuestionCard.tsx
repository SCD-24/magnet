import { useEffect, useId, useRef, useState } from 'react';
import { formatRelative } from './relativeTime';

/** One answer the agent offers. */
export interface QuestionOption {
  id: string;
  label: string;
  /** One line of help next to the label; absent for none. */
  description?: string;
}

/**
 * Phase of a question card. 'expired' is known (the stream said so); 'closed' is what a 404 on
 * answering tells: the question is unknown, not the user's, or past its deadline, so the card
 * cannot say why.
 */
export type QuestionPhase = 'idle' | 'submitting' | 'answered' | 'expired' | 'closed' | 'error';

/** Props of {@link QuestionCard}. */
export interface QuestionCardProps {
  /** Stable id of the question, used for the element id. */
  id: string;
  /** Handle of the agent asking, e.g. "@atlas". */
  handle: string;
  question: string;
  options: QuestionOption[];
  /** True when the user may pick several options; absent reads as one. */
  multiple?: boolean;
  phase: QuestionPhase;
  /** Ids of the options chosen, shown once the card is answered. */
  answeredIds?: string[];
  /** Fixed sentence shown as an alert when phase is 'error'. */
  error?: string;
  /** ISO time the question closes; absent or unreadable shows no deadline line. */
  expiresAt?: string;
  /** Current time in ms, for the deadline line; defaults to the clock. */
  now?: number;
  onAnswer: (optionIds: string[]) => void;
}

const ERROR_TEXT = 'Could not send your answer. Try again.';
const EXPIRED_TEXT = 'This question expired. It can no longer be answered.';
const CLOSED_TEXT = 'This question is closed. It can no longer be answered.';
const PAST_DEADLINE_TEXT = 'Expiry time passed. Your answer may not be accepted.';

/**
 * DOM id of a question card, used to focus it from a deep link.
 * @param id - the question id.
 * @returns the element id.
 */
export function questionDomId(id: string): string {
  return 'question-' + id;
}

/** Whether the card has stopped taking answers: answered, expired or closed. */
function isSettled(phase: QuestionPhase): boolean {
  return phase === 'answered' || phase === 'expired' || phase === 'closed';
}

function toggled(picked: string[], id: string, multiple: boolean): string[] {
  if (!multiple) return [id];
  return picked.includes(id) ? picked.filter((one) => one !== id) : [...picked, id];
}

interface ChoicesProps {
  options: QuestionOption[];
  multiple: boolean;
  picked: string[];
  disabled: boolean;
  labelId: string;
  onPick: (id: string) => void;
}

function Choice({
  option,
  ...rest
}: Omit<ChoicesProps, 'options' | 'labelId'> & { option: QuestionOption; name: string }) {
  return (
    <label className="approval-always">
      <input
        type={rest.multiple ? 'checkbox' : 'radio'}
        name={rest.name}
        value={option.id}
        checked={rest.picked.includes(option.id)}
        disabled={rest.disabled}
        onChange={() => rest.onPick(option.id)}
      />
      <span>
        {option.label}
        {option.description && <span className="settings-help"> {option.description}</span>}
      </span>
    </label>
  );
}

function Choices({ options, labelId, ...rest }: ChoicesProps) {
  const name = useId();
  return (
    <div role={rest.multiple ? 'group' : 'radiogroup'} aria-labelledby={labelId}>
      {options.map((option) => (
        <Choice key={option.id} option={option} name={name} {...rest} />
      ))}
    </div>
  );
}

function answeredText(options: QuestionOption[], ids: string[]): string {
  const labels = options.filter((option) => ids.includes(option.id)).map((option) => option.label);
  return labels.length > 0 ? 'You answered: ' + labels.join(', ') : 'Answered';
}

function SendButton({ busy, disabled, describedBy, onClick }: SendProps) {
  return (
    <div className="approval-actions">
      <button
        type="button"
        className="button button-primary"
        disabled={busy || disabled}
        aria-describedby={describedBy}
        onClick={onClick}
      >
        {busy ? 'Sending…' : 'Send answer'}
      </button>
    </div>
  );
}

interface SendProps {
  busy: boolean;
  disabled: boolean;
  describedBy: string;
  onClick: () => void;
}

const MS_PER_MINUTE = 60000;

/** The clock for the deadline line: the given time when fixed, else the real time, refreshed each minute. */
function useNow(fixed?: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (fixed !== undefined) return undefined;
    const timer = setInterval(() => setNow(Date.now()), MS_PER_MINUTE);
    return () => clearInterval(timer);
  }, [fixed]);
  return fixed ?? now;
}

function DeadlineLine({ expiresAt, at, id, fixed }: DeadlineProps & { at: number }) {
  const now = useNow(fixed);
  const text = at > now ? 'Expires ' + formatRelative(expiresAt, now) + '.' : PAST_DEADLINE_TEXT;
  return (
    <p id={id} className="approval-row approval-meta">
      {text}
    </p>
  );
}

interface DeadlineProps {
  expiresAt: string;
  id: string;
  fixed?: number;
}

/**
 * The deadline line of an open question. The server decides when a question closes, so a deadline
 * that has passed on this clock only warns: the controls stay usable until the server says no.
 */
function Deadline({
  expiresAt,
  ...rest
}: Omit<DeadlineProps, 'expiresAt'> & { expiresAt?: string }) {
  const at = expiresAt === undefined ? Number.NaN : Date.parse(expiresAt);
  if (expiresAt === undefined || Number.isNaN(at)) return null;
  return <DeadlineLine {...rest} expiresAt={expiresAt} at={at} />;
}

/** Whether a deadline can be read, so a line is shown for it. */
function hasDeadline(expiresAt?: string): boolean {
  return expiresAt !== undefined && !Number.isNaN(Date.parse(expiresAt));
}

function Alert({ phase, error }: { phase: QuestionPhase; error?: string }) {
  if (phase !== 'error') return null;
  return (
    <p role="alert" className="approval-row approval-status">
      {error ?? ERROR_TEXT}
    </p>
  );
}

function Pending(props: QuestionCardProps & { labelId: string }) {
  const { phase, options, labelId, onAnswer } = props;
  const deadlineId = questionDomId(props.id) + '-deadline';
  const multiple = props.multiple === true;
  const [picked, setPicked] = useState<string[]>([]);
  const busy = phase === 'submitting';
  return (
    <>
      <Choices
        {...{ options, multiple, picked, labelId }}
        disabled={busy}
        onPick={(optionId) => setPicked((now) => toggled(now, optionId, multiple))}
      />
      <Alert phase={phase} error={props.error} />
      <Deadline expiresAt={props.expiresAt} fixed={props.now} id={deadlineId} />
      <SendButton
        busy={busy}
        describedBy={hasDeadline(props.expiresAt) ? labelId + ' ' + deadlineId : labelId}
        disabled={picked.length === 0}
        onClick={() => onAnswer(picked)}
      />
    </>
  );
}

function settledText(props: QuestionCardProps): string {
  if (props.phase === 'expired') return EXPIRED_TEXT;
  if (props.phase === 'closed') return CLOSED_TEXT;
  return answeredText(props.options, props.answeredIds ?? []);
}

/**
 * The status line is always in the page, empty until the card settles, so that its text changes
 * inside an existing live region: one inserted together with its text is often not announced.
 */
function Body(props: QuestionCardProps & { labelId: string }) {
  const settled = isSettled(props.phase);
  const text = settledText(props);
  return (
    <>
      <p
        id={questionDomId(props.id) + '-status'}
        aria-live="polite"
        className={settled ? 'approval-row approval-status' : 'visually-hidden'}
      >
        {settled ? text : null}
      </p>
      {settled ? null : <Pending {...props} />}
    </>
  );
}

/**
 * The card title. A settled card names whose question it is and what happened to it, so cards
 * read out of the thread by title still tell apart ("@atlas's question was answered").
 */
function titleOf(phase: QuestionPhase, handle: string): string {
  const owner = handle + "'s question";
  if (phase === 'answered') return owner + ' was answered';
  if (phase === 'expired') return owner + ' expired';
  return phase === 'closed' ? owner + ' is closed' : handle + ' has a question';
}

function Question({ id, text }: { id: string; text: string }) {
  return (
    <p id={id} className="approval-row">
      {text}
    </p>
  );
}

/**
 * When the card settles (answered or expired), its focused controls are removed. Move focus to the
 * card so a keyboard user keeps their place. After the user's own send (phase was 'submitting') a
 * focus that fell to the page counts as lost; for a change that came from the server, focus must
 * have been inside the card, so a reader elsewhere in the thread is not pulled away. A card that
 * mounts already settled never takes focus.
 * @param phase - the phase now.
 * @returns the ref to put on the card element.
 */
function useFocusOnSettled(phase: QuestionPhase) {
  const card = useRef<HTMLElement>(null);
  const before = useRef(phase);
  const inside = useRef(false);
  // The render that changes the phase still sees the old DOM, so this reads where focus was.
  inside.current = card.current?.contains(document.activeElement) ?? false;
  useEffect(() => {
    const [was, sent] = [isSettled(before.current), before.current === 'submitting'];
    const lost = inside.current || (sent && document.activeElement === document.body);
    if (isSettled(phase) && !was && lost) card.current?.focus({ preventScroll: !sent });
    before.current = phase;
  }, [phase]);
  return card;
}

/**
 * A question from an agent with options to pick from. Presentational: the caller owns the phase
 * and sends the answer. Pending, sending, answered and error states are all shown here.
 * @param props - the question, its options, the phase and the answer callback.
 * @returns the card as a list item.
 */
export function QuestionCard(props: QuestionCardProps) {
  const { id, handle, question } = props;
  const answered = isSettled(props.phase);
  const card = useFocusOnSettled(props.phase);
  const titleId = questionDomId(id) + '-title';
  const labelId = questionDomId(id) + '-text';
  return (
    <li className="turn turn-approval">
      <article
        ref={card}
        id={questionDomId(id)}
        tabIndex={-1}
        aria-labelledby={titleId}
        aria-describedby={answered ? questionDomId(id) + '-status' : undefined}
        className={answered ? 'approval' : 'approval approval-pending'}
      >
        <h3 id={titleId} className="approval-title">
          {titleOf(props.phase, handle)}
        </h3>
        <Question id={labelId} text={question} />
        <Body {...props} labelId={labelId} />
      </article>
    </li>
  );
}
