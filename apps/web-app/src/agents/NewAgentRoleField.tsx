import { useEffect, useRef } from 'react';
import { LOAD_FAILED, type AgentTemplatesState } from '../agentsPage/useAgentTemplates';
import type { StartOption } from './agentRoles';
import { RoleCards } from './RoleCards';
import type { NewAgentForm } from './useNewAgentForm';

const ROLE_LABEL_ID = 'new-agent-role-label';

/** Where loading the definitions stands; Start from scratch stays on offer meanwhile. */
function DefinitionsStatus({ definitions }: { definitions: AgentTemplatesState }) {
  if (definitions.phase === 'loading') {
    return (
      <p className="settings-help" role="status">
        Loading your agent definitions…
      </p>
    );
  }
  if (definitions.phase !== 'error') return null;
  return (
    <div className="field-error" role="alert">
      <p>{`${LOAD_FAILED} You can still start from scratch.`}</p>
      <button type="button" className="button button-sm" onClick={definitions.retry}>
        Try again
      </button>
    </div>
  );
}

/** Props of RoleField. */
export interface RoleFieldProps {
  form: NewAgentForm;
  options: readonly StartOption[];
  definitions: AgentTemplatesState;
}

/**
 * Moves focus to the picked card, else the first, once the definitions have loaded (the cards are
 * not shown while they load), unless the user has moved focus meanwhile.
 * @param phase - where loading the definitions stands.
 */
function useFocusCardsWhenLoaded(phase: AgentTemplatesState['phase']): void {
  const wasLoading = useRef(phase === 'loading');
  useEffect(() => {
    if (phase === 'loading') wasLoading.current = true;
    if (phase === 'loading' || !wasLoading.current) return;
    wasLoading.current = false;
    const active = document.activeElement;
    if (active !== document.body && !active?.classList.contains('modal-close')) return;
    const radios = document.querySelectorAll<HTMLElement>('.new-agent [role="radio"]');
    const picked = Array.from(radios).find((r) => r.getAttribute('aria-checked') === 'true');
    (picked ?? radios[0])?.focus();
  }, [phase]);
}

/**
 * The Start from cards, with where loading the definitions stands.
 * @param props - the form, the cards and the definitions state.
 * @returns the field.
 */
export function RoleField({ form, options, definitions }: RoleFieldProps) {
  useFocusCardsWhenLoaded(definitions.phase);
  return (
    <>
      <p id={ROLE_LABEL_ID} className="new-agent-label">
        Start from
      </p>
      <DefinitionsStatus definitions={definitions} />
      {definitions.phase !== 'loading' && (
        <RoleCards
          labelledBy={ROLE_LABEL_ID}
          options={options}
          value={form.choice}
          disabled={form.submitting}
          onChange={form.pickChoice}
          setupTitles={Object.fromEntries(form.setups.map((setup) => [setup.key, setup.title]))}
        />
      )}
    </>
  );
}
