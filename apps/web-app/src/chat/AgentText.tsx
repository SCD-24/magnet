import { lazy, Suspense } from 'react';
import { MessageText } from './MessageText';

/**
 * The markdown renderer (react-markdown and its parser) is its own chunk, so the main bundle stays
 * small. It starts loading with the thread code, and the reply shows as plain text until it lands.
 */
const loadMarkdown = () => import('./Markdown').then((module) => ({ default: module.Markdown }));
const Markdown = lazy(loadMarkdown);
void loadMarkdown();

/**
 * An agent reply: rendered markdown, or its plain text while the renderer chunk loads.
 * @param props - the reply's markdown source.
 * @returns the reply content.
 */
export function AgentText({ text }: { text: string }) {
  return (
    <Suspense fallback={<MessageText text={text} />}>
      <Markdown text={text} />
    </Suspense>
  );
}
