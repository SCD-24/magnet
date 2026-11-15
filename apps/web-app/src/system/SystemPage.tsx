import { VM_BASE_COMMANDS, VM_FACTS, VM_NOT_INSTALLED } from '@magnet/api-contract';
import { SettingsPage } from '../settings/SettingsPage';
import { GuidanceSection } from './GuidanceSection';
import type { SystemApi } from './systemApi';
import { LOAD_FAILED, useSystemGuidance, type GuidanceState } from './useSystemGuidance';

const DESCRIPTION = 'The guidance every agent gets, which you can edit or reset to the default.';
const LEARN_MORE = 'Edit any part to fit how you work, or reset it to the default.';
const FACTS_TITLE = 'What agents know about their computer (read-only)';

/** Props of SystemPage. */
export interface SystemPageProps {
  api: SystemApi;
  onUnauthorized: () => void;
}

/** A heading with a bullet list under it. */
function FactList({ heading, items }: { heading?: string; items: readonly string[] }) {
  return (
    <>
      {heading && <h4>{heading}</h4>}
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

/** Read-only facts about the agent's computer: collapsed, since they describe the machine and cannot be edited. */
function Facts() {
  return (
    <details className="system-facts">
      <summary>{FACTS_TITLE}</summary>
      <div className="system-facts-columns">
        <div>
          <FactList items={VM_FACTS} />
        </div>
        <div>
          <FactList heading="Installed commands" items={COMMANDS} />
        </div>
        <div>
          <FactList heading="Not installed" items={VM_NOT_INSTALLED} />
        </div>
      </div>
    </details>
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
export function SystemPage({ api, onUnauthorized }: SystemPageProps) {
  const state = useSystemGuidance(api, onUnauthorized);
  return (
    <SettingsPage
      title="Agent guidance"
      description={DESCRIPTION}
      learnMore={<p>{LEARN_MORE}</p>}
      width="form"
    >
      <Sections state={state} />
      <Facts />
    </SettingsPage>
  );
}
