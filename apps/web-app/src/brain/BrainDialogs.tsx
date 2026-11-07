import type { BrainLesson, BrainLessonGroup } from '@magnet/api-contract';
import { useState, type FormEvent } from 'react';
import { SettingsModal } from '../account/SettingsModal';
import { ConfirmDialog } from '../agentsPage/ConfirmDialog';
import { ACTION_FAILED, isUnauthorized, type Context } from './brainState';

interface StartOverProps {
  ctx: Context;
  onClose: () => void;
}

/** The tick state, failure text and submit handler of the Start over form. */
function useStartOver({ api, brain, page }: Context) {
  const [forget, setForget] = useState(false);
  const [error, setError] = useState('');
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    brain
      .run(() => api.startOver(forget))
      .then(
        () => page.done('The brain started over.'),
        (e: unknown) => !isUnauthorized(e) && setError(ACTION_FAILED),
      );
  };
  return { forget, setForget, error, submit };
}

function StartOverFields(props: {
  forget: boolean;
  onForget: (value: boolean) => void;
  error: string;
}) {
  return (
    <>
      <p className="settings-help">
        Clear everything the brain learned. Your agents start with no lessons. This cannot be
        undone.
      </p>
      <label>
        <input
          type="checkbox"
          checked={props.forget}
          onChange={(e) => props.onForget(e.target.checked)}
        />
        Also forget my deletions
      </label>
      <p role="alert" className="field-error">
        {props.error}
      </p>
    </>
  );
}

/** Dialog that confirms Start over, with a tick to also forget the user's deletions. */
function StartOverDialog({ ctx, onClose }: StartOverProps) {
  const { forget, setForget, error, submit } = useStartOver(ctx);
  return (
    <SettingsModal
      title="Start over"
      closeLabel="Close"
      className="new-agent-modal"
      onClose={onClose}
    >
      <form className="new-agent" onSubmit={submit}>
        <StartOverFields forget={forget} onForget={setForget} error={error} />
        <div className="new-agent-actions">
          <button type="button" className="button" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="button button-danger">
            Start over
          </button>
        </div>
      </form>
    </SettingsModal>
  );
}

/** The delete confirmation for one lesson or one group. */
function DeleteDialog({ target, ctx }: { target: BrainLesson | BrainLessonGroup; ctx: Context }) {
  const { api, brain, page } = ctx;
  const isLesson = 'template' in target;
  const what = isLesson ? 'this lesson' : `every lesson of ${target.name}`;
  const remove = (): Promise<unknown> =>
    isLesson ? api.deleteLesson(target.id) : api.deleteGroup(target);
  return (
    <ConfirmDialog
      title={isLesson ? 'Delete lesson' : 'Delete group'}
      message={`Delete ${what}? Your agents stop using ${isLesson ? 'it' : 'them'}. This cannot be undone.`}
      confirmLabel="Delete"
      confirm={() => brain.run(remove)}
      onDone={() => page.done(isLesson ? 'The lesson was deleted.' : `${target.name} was deleted.`)}
      failedText={ACTION_FAILED}
      onUnauthorized={ctx.onUnauthorized}
      onClose={() => page.setConfirming(null)}
    />
  );
}

/**
 * The open confirmation, if any: delete a lesson, delete a group, or Start over.
 * @param props - the page context.
 * @returns the dialog, or nothing.
 */
export function Dialogs({ ctx }: { ctx: Context }) {
  const { confirming, setConfirming } = ctx.page;
  if (confirming === null) return null;
  if (confirming === 'startOver') {
    return <StartOverDialog ctx={ctx} onClose={() => setConfirming(null)} />;
  }
  const target = 'lesson' in confirming ? confirming.lesson : confirming.group;
  return <DeleteDialog target={target} ctx={ctx} />;
}
