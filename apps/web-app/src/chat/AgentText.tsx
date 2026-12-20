import { lazy, Suspense } from 'react';
import { MessageText } from './MessageText';

const loadMarkdown = () => import('./Markdown').then((module) => ({ default: module.Markdown }));
const Markdown = lazy(loadMarkdown);
void loadMarkdown();

export function AgentText({ text }: { text: string }) {
  return (
    <Suspense fallback={<MessageText text={text} />}>
      <Markdown text={text} />
    </Suspense>
  );
}
