import { GENERAL_SETUP_KEY } from '@magnet/api-contract/setups';
import type { SetupItem } from './setupsApi';

export interface NewAgentSetupPreviewProps {
  setup?: SetupItem;
}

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
