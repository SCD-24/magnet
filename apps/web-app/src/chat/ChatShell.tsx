import type { ReactNode } from 'react';
import { Skeleton } from '../states/Skeleton';
import { Composer } from './Composer';
import { RailSkeleton } from './RailSkeleton';
import { Thread } from './Thread';

export interface ChatShellProps {
  mode: 'loading' | 'error';
  message?: string;
  onRetry?: () => void;
  retrying?: boolean;
  footer?: ReactNode;
}

const noop = (): void => undefined;

function HeaderSkeleton() {
  return (
    <div className="chat-header agent-header-skeleton" aria-hidden="true">
      <Skeleton className="skeleton-line" />
      <Skeleton className="skeleton-badge" />
      <Skeleton className="skeleton-toggle" />
    </div>
  );
}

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
