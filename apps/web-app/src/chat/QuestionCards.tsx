import type { Agent } from '../api';
import { formatHandle } from './handle';
import { QuestionCard } from './QuestionCard';
import type { PendingQuestion, Questions } from './questions';

interface CardOfProps {
  questions: Questions;
  agents: Agent[];
  item: PendingQuestion;
}

function QuestionCardOf({ questions, agents, item }: CardOfProps) {
  const ui = questions.state.ui[item.id] ?? { phase: 'idle' as const };
  const agent = agents.find((candidate) => candidate.id === item.agentId);
  return (
    <QuestionCard
      id={item.id}
      handle={agent ? formatHandle(agent.handle) : 'The agent'}
      question={item.question}
      options={item.options}
      multiple={item.multiple}
      expiresAt={item.expiresAt}
      phase={ui.phase}
      answeredIds={ui.answeredIds}
      error={ui.error}
      onAnswer={(optionIds) => questions.answer(item, optionIds)}
    />
  );
}

export function QuestionCards({ questions, agents }: { questions?: Questions; agents: Agent[] }) {
  if (!questions) return null;
  return (
    <>
      {questions.state.questions.map((item) => (
        <QuestionCardOf key={item.id} {...{ questions, agents, item }} />
      ))}
    </>
  );
}
