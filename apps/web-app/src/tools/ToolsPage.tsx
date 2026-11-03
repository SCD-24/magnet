import { useEffect, useRef } from 'react';
import { ToolCard } from './ToolCard';
import type { ToolsApi } from './toolsApi';
import { LOAD_FAILED, useToolDefaults, type ToolsState } from './useToolDefaults';

const INTRO =
  'Tools your agents can use. Choose which ones new agents get. Changing this does not change agents you already have.';

/** Props of ToolsPage. */
export interface ToolsPageProps {
  api: ToolsApi;
  onUnauthorized: () => void;
  /** Where the "Request a tool" link goes; it opens in a new tab. */
  requestUrl: string;
  /** Leaves the page; shown as a back button when given. */
  onBack?: () => void;
}

/** Title row; the title takes focus when the page opens. */
function Header({ onBack }: { onBack?: () => void }) {
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => title.current?.focus(), []);
  return (
    <header className="files-header">
      {onBack && (
        <button type="button" className="button button-sm" onClick={onBack}>
          Back to chat
        </button>
      )}
      <h1 ref={title} tabIndex={-1} className="files-title">
        Tools
      </h1>
    </header>
  );
}

function RequestLink({ url }: { url: string }) {
  return (
    <p>
      <a className="button" href={url} target="_blank" rel="noopener noreferrer">
        Request a tool<span className="visually-hidden"> (opens in a new tab)</span>
      </a>
    </p>
  );
}

function Cards({ state }: { state: ToolsState }) {
  if (state.phase === 'loading') return <p role="status">Loading the tools…</p>;
  if (state.phase === 'error') {
    return (
      <div className="files-error" role="alert">
        <p>{LOAD_FAILED}</p>
        <button type="button" className="button" onClick={state.retry}>
          Try again
        </button>
      </div>
    );
  }
  return (
    <>
      {state.tools.map((tool) => (
        <ToolCard
          key={tool.id}
          tool={tool}
          onToggle={(next) => state.setIncluded(tool.id, next)}
          onReset={() => state.reset(tool.id)}
        />
      ))}
    </>
  );
}

/**
 * Full-page Tools view: every tool, which ones new agents get, and a link to request another.
 * @param props - the tool-defaults client, the expiry callback, the request URL and the back handler.
 * @returns the page.
 */
export function ToolsPage({ api, onUnauthorized, requestUrl, onBack }: ToolsPageProps) {
  const state = useToolDefaults(api, onUnauthorized);
  return (
    <div className="files-view system-view">
      <div className="system-column">
        <Header onBack={onBack} />
        <p className="system-intro">{INTRO}</p>
        <Cards state={state} />
        <RequestLink url={requestUrl} />
      </div>
    </div>
  );
}
