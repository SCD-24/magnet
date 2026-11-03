import { VM_BASE_COMMANDS, VM_FACTS, VM_NOT_INSTALLED } from '@magnet/api-contract';
import { useEffect, useRef } from 'react';
import { GuidanceSection } from './GuidanceSection';
import type { SystemApi } from './systemApi';
import { LOAD_FAILED, useSystemGuidance, type GuidanceState } from './useSystemGuidance';

const INTRO =
  'The guidance every agent gets. Edit any part to fit how you work, or reset it to the default.';
const FACTS_TITLE = 'What agents know about their computer';

/** Props of SystemPage. */
export interface SystemPageProps {
  api: SystemApi;
  onUnauthorized: () => void;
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
        System
      </h1>
    </header>
  );
}

/** A heading with a bullet list under it. */
function FactList({ heading, items }: { heading?: string; items: readonly string[] }) {
  return (
    <>
      {heading && <h3>{heading}</h3>}
      <ul>
        {items.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
    </>
  );
}

const COMMANDS = VM_BASE_COMMANDS.map(({ command, package: pkg }) =>
  pkg ? `${command} (${pkg})` : command,
);

/** Read-only facts about the agent's computer: they describe the machine, so they cannot be edited. */
function Facts() {
  return (
    <section className="system-card" aria-labelledby="system-facts">
      <h2 id="system-facts" className="system-card-title">
        {FACTS_TITLE}
      </h2>
      <p className="system-description">These are facts about the computer and cannot be edited.</p>
      <FactList items={VM_FACTS} />
      <FactList heading="Installed commands" items={COMMANDS} />
      <FactList heading="Not installed" items={VM_NOT_INSTALLED} />
    </section>
  );
}

function Sections({ state }: { state: GuidanceState }) {
  if (state.phase === 'loading') return <p role="status">Loading the guidance…</p>;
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
      {state.sections.map((section) => (
        <GuidanceSection
          key={section.key}
          section={section}
          onSave={(text) => state.save(section.key, text)}
          onReset={() => state.reset(section.key)}
        />
      ))}
    </>
  );
}

/**
 * Full-page System view: the guidance every agent gets, plus the facts about their computer.
 * @param props - the system-guidance client, the expiry callback and the back handler.
 * @returns the page.
 */
export function SystemPage({ api, onUnauthorized, onBack }: SystemPageProps) {
  const state = useSystemGuidance(api, onUnauthorized);
  return (
    <div className="files-view system-view">
      <div className="system-column">
        <Header onBack={onBack} />
        <p className="system-intro">{INTRO}</p>
        <Sections state={state} />
        <Facts />
      </div>
    </div>
  );
}
