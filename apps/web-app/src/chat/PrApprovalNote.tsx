import { useId } from 'react';
import type { Approval } from '../api';
import type { PrAnswer } from '../approvalTypes';
import { asksOnce } from './prAnswer';

/** Said on the card of an approval to open a pull request. */
export const OPEN_PR_NOTE = 'Opening a pull request always asks you, unless you chose otherwise.';
/** Said on the card of an approval to merge a pull request. */
export const MERGE_PR_NOTE = 'Merging a pull request always asks you.';

const OPTIONS: { value: PrAnswer; label: string }[] = [
  { value: 'ask', label: 'Ask me every time' },
  { value: 'auto', label: 'Do not ask when the checks and the review passed' },
];

/** Props of {@link PrApprovalNote}. */
export interface PrApprovalNoteProps {
  approval: Approval;
  value: PrAnswer;
  disabled: boolean;
  onChange: (value: PrAnswer) => void;
}

function Choice(props: Omit<PrApprovalNoteProps, 'approval'>) {
  const name = useId();
  return (
    <fieldset>
      <legend>Next time:</legend>
      {OPTIONS.map((option) => (
        <label key={option.value} className="approval-always">
          <input
            type="radio"
            name={name}
            value={option.value}
            checked={props.value === option.value}
            disabled={props.disabled}
            onChange={() => props.onChange(option.value)}
          />
          {option.label}
        </label>
      ))}
    </fieldset>
  );
}

/**
 * What an approval of a pull-request step says, and for an ask-once open_pr approval the choice
 * for next time. A merge has no choice.
 * @param props - the approval, the shown choice, whether the card is busy and the change handler.
 * @returns the note, or nothing for an approval that is not a pull-request step.
 */
export function PrApprovalNote({ approval, ...choice }: PrApprovalNoteProps) {
  if (!approval.prStage) return null;
  return (
    <>
      <p className="approval-row">
        {approval.prStage === 'open_pr' ? OPEN_PR_NOTE : MERGE_PR_NOTE}
      </p>
      {asksOnce(approval) && <Choice {...choice} />}
    </>
  );
}
