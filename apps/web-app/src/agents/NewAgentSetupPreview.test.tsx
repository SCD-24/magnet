import { BUILTIN_SETUPS } from '@magnet/api-contract/setups';
import { render, screen } from '@testing-library/react';
import { NewAgentSetupPreview } from './NewAgentSetupPreview';
import type { SetupItem } from './setupsApi';

const GENERAL: SetupItem = {
  key: 'general',
  builtin: true,
  title: 'General',
  description: BUILTIN_SETUPS[0].description,
  tools: [{ tool_id: 'files', version: 1, actions: ['read'] }],
  skills: [],
  subAgents: true,
  adds: [],
};
const WRITER: SetupItem = {
  ...GENERAL,
  key: 'custom-01arz3ndektsv4rrffq69g5fav',
  builtin: false,
  title: 'Writer',
  tools: [{ tool_id: 'files', version: 1, actions: ['read', 'write'] }],
  subAgents: false,
  adds: [{ tool_id: 'files', actions: ['write'] }],
};

describe('NewAgentSetupPreview', () => {
  it('lists what a setup other than General adds and whether it uses sub-agents', () => {
    render(<NewAgentSetupPreview setup={WRITER} />);
    expect(screen.getByText('This setup adds:')).toBeVisible();
    expect(screen.getByText('files: write')).toBeVisible();
    expect(screen.getByText('It does not use sub-agents.')).toBeVisible();
  });

  it('shows nothing for General or without a setup', () => {
    const { container, rerender } = render(<NewAgentSetupPreview setup={GENERAL} />);
    expect(container).toBeEmptyDOMElement();
    rerender(<NewAgentSetupPreview />);
    expect(container).toBeEmptyDOMElement();
  });
});
