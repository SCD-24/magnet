import { useEffect, useId, useRef, useState } from 'react';

/** One answer the agent offers. */
export interface QuestionOption {
  id: string;
  label: string;
  /** One line of help next to the label; absent for none. */
  description?: string;
}

/** Phase of a question card. */
export type QuestionPhase = 'idle' | 'submitting' | 'answered' | 'error';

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
  onAnswer: (optionIds: string[]) => void;
}

const ERROR_TEXT = 'Could not send your answer. Try again.';

/**
 * DOM id of a question card, used to focus it from a deep link.
 * @param id - the question id.
 * @returns the element id.
 */
export function questionDomId(id: string): string {
  return 'question-' + id;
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

function SendButton({ busy, disabled, labelId, onClick }: SendProps) {
  return (
    <div className="approval-actions">
      <button
        type="button"
        className="button button-primary"
        disabled={busy || disabled}
        aria-describedby={labelId}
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
  labelId: string;
  onClick: () => void;
}

function Pending(props: QuestionCardProps & { labelId: string }) {
  const { phase, options, labelId, onAnswer } = props;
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
      {phase === 'error' && (
        <p role="alert" className="approval-row approval-status">
          {props.error ?? ERROR_TEXT}
        </p>
      )}
      <SendButton
        {...{ busy, labelId }}
        disabled={picked.length === 0}
        onClick={() => onAnswer(picked)}
      />
    </>
  );
}

function Body(props: QuestionCardProps & { labelId: string }) {
  if (props.phase !== 'answered') return <Pending {...props} />;
  return (
    <p
      id={questionDomId(props.id) + '-status'}
      aria-live="polite"
      className="approval-row approval-status"
    >
      {answeredText(props.options, props.answeredIds ?? [])}
    </p>
  );
}

function Question({ id, text }: { id: string; text: string }) {
  return (
    <p id={id} className="approval-row">
      {text}
    </p>
  );
}

/**
 * When the card turns answered, its focused Send button is removed. Move focus to the card so a
 * keyboard user keeps their place; a card that mounts already answered never takes focus.
 * @param answered - whether the card is answered now.
 * @returns the ref to put on the card element.
 */
function useFocusOnAnswered(answered: boolean) {
  const card = useRef<HTMLElement>(null);
  const was = useRef(answered);
  useEffect(() => {
    const lost =
      document.activeElement === document.body || card.current?.contains(document.activeElement);
    if (answered && !was.current && lost) card.current?.focus();
    was.current = answered;
  }, [answered]);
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
  const answered = props.phase === 'answered';
  const card = useFocusOnAnswered(answered);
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
          {answered ? 'Answered' : handle + ' has a question'}
        </h3>
        <Question id={labelId} text={question} />
        <Body {...props} labelId={labelId} />
      </article>
    </li>
  );
}
