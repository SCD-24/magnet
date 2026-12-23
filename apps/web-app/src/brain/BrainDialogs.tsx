import type { BrainLesson, BrainLessonGroup } from '@magnet/api-contract';
import { useState, type FormEvent } from 'react';
import { SettingsModal } from '../account/SettingsModal';
import { ConfirmDialog } from '../agentsPage/ConfirmDialog';
import { ACTION_FAILED, isUnauthorized, type Context } from './brainState';

interface StartOverProps {
  ctx: Context;
  onClose: () => void;
}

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

const BULK_DELETE_BATCH = 4;

async function deleteLessonsBatched(
  ids: string[],
  remove: (id: string) => Promise<void>,
): Promise<number> {
  let deleted = 0;
  for (let i = 0; i < ids.length; i += BULK_DELETE_BATCH) {
    const chunk = ids.slice(i, i + BULK_DELETE_BATCH);
    const settled = await Promise.allSettled(chunk.map((id) => remove(id)));
    for (const outcome of settled) {
      if (outcome.status === 'fulfilled') deleted += 1;
    }
  }
  if (deleted === 0) throw new Error('bulk_delete_failed');
  return deleted;
}

function BulkDeleteDialog({
  ids,
  onCleared,
  ctx,
}: {
  ids: string[];
  onCleared?: () => void;
  ctx: Context;
}) {
  const { api, brain, page } = ctx;
  const count = ids.length;
  const noun = count === 1 ? 'lesson' : 'lessons';
  return (
    <ConfirmDialog
      title={`Delete ${count} ${noun}`}
      message={`Delete ${count} selected ${noun}? Your agents stop using them. This cannot be undone.`}
      confirmLabel={`Delete ${count} ${noun}`}
      confirm={() => brain.run(() => deleteLessonsBatched(ids, (id) => api.deleteLesson(id)))}
      onDone={() => {
        onCleared?.();
        page.done(`Deleted ${count} ${noun}.`);
      }}
      failedText={ACTION_FAILED}
      onUnauthorized={ctx.onUnauthorized}
      onClose={() => page.setConfirming(null)}
    />
  );
}

export function Dialogs({ ctx }: { ctx: Context }) {
  const { confirming, setConfirming } = ctx.page;
  if (confirming === null) return null;
  if (confirming === 'startOver') {
    return <StartOverDialog ctx={ctx} onClose={() => setConfirming(null)} />;
  }
  if ('bulkDelete' in confirming) {
    return (
      <BulkDeleteDialog ids={confirming.bulkDelete} onCleared={confirming.onCleared} ctx={ctx} />
    );
  }
  const target = 'lesson' in confirming ? confirming.lesson : confirming.group;
  return <DeleteDialog target={target} ctx={ctx} />;
}
