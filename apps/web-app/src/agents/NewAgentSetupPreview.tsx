import { GENERAL_SETUP_KEY } from '@magnet/api-contract/setups';
import type { SetupItem } from './setupsApi';

/** Props of NewAgentSetupPreview. */
export interface NewAgentSetupPreviewProps {
  /** The setup of the picked card, if it is listed. */
  setup?: SetupItem;
}

/**
 * What the picked card's setup adds over the default tools, and whether it uses sub-agents.
 * Nothing for General or a setup that adds nothing.
 * @param props - the picked card's setup.
 * @returns the preview, or null.
 */
export function NewAgentSetupPreview({ setup }: NewAgentSetupPreviewProps) {
  if (!setup || setup.key === GENERAL_SETUP_KEY || setup.adds.length === 0) return null;
  return (
    <div className="field">
      <p className="settings-help">This setup adds:</p>
      <ul>
        {setup.adds.map((addition) => (
          <li key={addition.tool_id}>{`${addition.tool_id}: ${addition.actions.join(', ')}`}</li>
        ))}
      </ul>
      <p className="settings-help">
        {setup.subAgents ? 'It may use sub-agents.' : 'It does not use sub-agents.'}
      </p>
    </div>
  );
}
