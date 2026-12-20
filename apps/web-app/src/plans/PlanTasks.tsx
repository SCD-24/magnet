import type { PlanCheckView, PlanTaskView } from '@magnet/api-contract/plan-view';
import type { PlanTaskStatus } from '@magnet/api-contract/plan';

const TASK_STATUS_WORDS: Record<PlanTaskStatus, string> = {
  open: 'Not started',
  started: 'In progress',
  blocked: 'Blocked',
  done: 'Done',
};

const CHECK_SOURCE_WORDS: Record<PlanCheckView['source'], string> = {
  self: 'self-run',
  runtime: 'runtime-run',
};

export interface PlanTasksProps {
  tasks: PlanTaskView[];
  checks: PlanCheckView[];
}

function byWave(tasks: PlanTaskView[]): Array<[number, PlanTaskView[]]> {
  const waves = new Map<number, PlanTaskView[]>();
  for (const task of tasks) waves.set(task.wave, [...(waves.get(task.wave) ?? []), task]);
  return [...waves.entries()].sort(([a], [b]) => a - b);
}

function TaskItem({ task }: { task: PlanTaskView }) {
  return (
    <li className="plan-item">
      <p className="plan-item-head">
        <span className="plan-status">{TASK_STATUS_WORDS[task.status]}</span>
        <span className="plan-text">{task.title}</span>
      </p>
      {task.done_when && <p className="plan-text">{`Done when: ${task.done_when}`}</p>}
      {task.files.length > 0 && <p className="plan-files">{`Files: ${task.files.join(', ')}`}</p>}
      {task.status === 'blocked' && task.block_reason && (
        <p className="plan-text">{`Blocked: ${task.block_reason}`}</p>
      )}
      {task.verify_failures > 0 && (
        <p className="plan-warning">{`failed verification ${task.verify_failures} times`}</p>
      )}
    </li>
  );
}

function Wave({ wave, tasks }: { wave: number; tasks: PlanTaskView[] }) {
  return (
    <div className="plan-wave">
      <h5>{`Wave ${wave}`}</h5>
      <ul className="plan-items">
        {tasks.map((task) => (
          <TaskItem key={task.id} task={task} />
        ))}
      </ul>
    </div>
  );
}

function CheckItem({ check }: { check: PlanCheckView }) {
  return (
    <li className="plan-item">
      <p className="plan-item-head">
        <span className="plan-badge">{CHECK_SOURCE_WORDS[check.source]}</span>
        <code className="plan-code">{check.command}</code>
      </p>
      <p>{`exit code ${check.exit_code}`}</p>
      {check.summary && <p className="plan-text">{check.summary}</p>}
    </li>
  );
}

export function PlanTasks({ tasks, checks }: PlanTasksProps) {
  return (
    <>
      {tasks.length > 0 && (
        <section className="plan-section" aria-label="Tasks">
          <h4>Tasks</h4>
          {byWave(tasks).map(([wave, list]) => (
            <Wave key={wave} wave={wave} tasks={list} />
          ))}
        </section>
      )}
      {checks.length > 0 && (
        <section className="plan-section" aria-label="Checks">
          <h4>Checks</h4>
          <ul className="plan-items">
            {checks.map((check) => (
              <CheckItem key={check.id} check={check} />
            ))}
          </ul>
        </section>
      )}
    </>
  );
}
