import { ConfirmDialog, type ConfirmDialogProps } from '../agentsPage/ConfirmDialog';
import { SkillEditor } from './SkillEditor';
import type { PageState } from './SkillsPage';
import type { SkillItem } from './skillsApi';
import type { SkillsState } from './useSkills';

/** Confirmation text of Reset defaults. */
export const RESET_DEFAULTS_TEXT =
  'Restore the built-in skills to their defaults? Your own skills are not changed.';

type ConfirmTexts = Pick<
  ConfirmDialogProps,
  'title' | 'message' | 'confirmLabel' | 'confirm' | 'onDone' | 'failedText'
>;
type Done = (text: string) => void;

/** Texts and action of the Reset defaults confirmation. */
function resetAllProps(skills: SkillsState, done: Done): ConfirmTexts {
  return {
    title: 'Reset defaults',
    message: RESET_DEFAULTS_TEXT,
    confirmLabel: 'Reset defaults',
    confirm: skills.resetDefaults,
    onDone: () => done('The built-in skills were restored to their defaults.'),
    failedText: 'Could not reset the skills. Try again.',
  };
}

/** Texts and action of resetting one built-in skill, or deleting one of the user's own. */
function removeOneProps(skill: SkillItem, skills: SkillsState, done: Done): ConfirmTexts {
  const { builtin, name } = skill;
  const confirm = (): Promise<void> => skills.remove(skill.key);
  if (!builtin) {
    return {
      confirm,
      title: 'Delete skill',
      message: `Delete ${name}? Your agents stop seeing it. This cannot be undone.`,
      confirmLabel: 'Delete',
      onDone: () => done(`${name} was deleted.`),
      failedText: 'Could not delete the skill. Try again.',
    };
  }
  return {
    confirm,
    title: 'Reset to default',
    message: `Reset ${name} to its default texts?`,
    confirmLabel: 'Reset to default',
    onDone: () => done(`${name} was reset to its default.`),
    failedText: 'Could not reset the skill. Try again.',
  };
}

/** What the dialogs of the Skills page need from it. */
export interface DialogsProps {
  state: PageState;
  skills: SkillsState;
  onUnauthorized: () => void;
}

/** The editor of the open skill, or of a new one. */
function EditorSlot({ state, skills, onUnauthorized }: DialogsProps) {
  const { editing } = state;
  if (!editing) return null;
  const key = editing.skill?.key ?? null;
  const saved = (texts: { name: string }): void => {
    state.setEditing(null);
    state.setStatus(`${texts.name} was saved.`);
  };
  return (
    <SkillEditor
      skill={editing.skill}
      save={(texts) => skills.save(key, texts)}
      onUnauthorized={onUnauthorized}
      onClose={() => state.setEditing(null)}
      onSaved={saved}
    />
  );
}

/**
 * The open dialog of the Skills page: the skill editor, or a reset or delete confirmation.
 * @param props - the page state, the skills and the unauthorized handler.
 * @returns the dialog, or nothing when none is open.
 */
export function Dialogs(props: DialogsProps) {
  const { state, skills, onUnauthorized } = props;
  if (state.editing) return <EditorSlot {...props} />;
  if (!state.confirming) return null;
  const { confirming, done } = state;
  const texts =
    'all' in confirming
      ? resetAllProps(skills, done)
      : removeOneProps(confirming.skill, skills, done);
  return (
    <ConfirmDialog
      {...texts}
      onUnauthorized={onUnauthorized}
      onClose={() => state.setConfirming(null)}
    />
  );
}
