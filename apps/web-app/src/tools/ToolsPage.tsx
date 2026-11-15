import { SettingsPage } from '../settings/SettingsPage';
import { ToolCard } from './ToolCard';
import type { ToolsApi } from './toolsApi';
import { LOAD_FAILED, useToolDefaults, type ToolsState } from './useToolDefaults';

/** The longer help under the description, shown under Learn more. */
const LEARN_MORE =
  'Choose which ones new agents get. Changing this does not change agents you already have.';

/** Props of ToolsPage. */
export interface ToolsPageProps {
  api: ToolsApi;
  onUnauthorized: () => void;
  /** Where the "Request a tool" link goes; it opens in a new tab. */
  requestUrl: string;
}

function RequestLink({ url }: { url: string }) {
  return (
    <footer className="tool-footer">
      <a className="button" href={url} target="_blank" rel="noopener noreferrer">
        Request a tool<span className="visually-hidden"> (opens in a new tab)</span>
      </a>
    </footer>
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
export function ToolsPage({ api, onUnauthorized, requestUrl }: ToolsPageProps) {
  const state = useToolDefaults(api, onUnauthorized);
  return (
    <SettingsPage
      width="list"
      title="Tools"
      description="Tools your agents can use."
      learnMore={<p>{LEARN_MORE}</p>}
    >
      <Cards state={state} />
      <RequestLink url={requestUrl} />
    </SettingsPage>
  );
}
