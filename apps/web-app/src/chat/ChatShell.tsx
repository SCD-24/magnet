import type { ReactNode } from 'react';
import { Skeleton } from '../states/Skeleton';
import { Composer } from './Composer';
import { RailSkeleton } from './RailSkeleton';
import { Thread } from './Thread';

/** Props of ChatShell. */
export interface ChatShellProps {
  mode: 'loading' | 'error';
  /** Error text shown in error mode. */
  message?: string;
  onRetry?: () => void;
  retrying?: boolean;
  /** Rendered at the bottom of the rail. */
  footer?: ReactNode;
}

const noop = (): void => undefined;

/** Placeholder with the box of AgentHeader: name, model badge and the toggle. */
function HeaderSkeleton() {
  return (
    <div className="chat-header agent-header-skeleton" aria-hidden="true">
      <Skeleton className="skeleton-line" />
      <Skeleton className="skeleton-badge" />
      <Skeleton className="skeleton-toggle" />
    </div>
  );
}

/**
 * Chat layout placeholder with the same regions as ChatView, so nothing shifts when data arrives.
 * @param props - mode, error message, retry handling and rail footer.
 * @returns the placeholder chat.
 */
export function ChatShell({ mode, message, onRetry, retrying, footer }: ChatShellProps) {
  return (
    <div className="chat">
      <RailSkeleton footer={footer} />
      <div className="chat-main">
        <HeaderSkeleton />
        <section className="conversation" aria-label="Conversation">
          <Thread
            turns={[]}
            agents={[]}
            status={mode}
            errorMessage={message}
            onRetry={onRetry}
            retrying={retrying}
          />
          <div className="status" />
          <Composer busy onSend={noop} />
        </section>
      </div>
    </div>
  );
}
