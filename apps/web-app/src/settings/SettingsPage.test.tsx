import { fireEvent, render, screen } from '@testing-library/react';
import { createRef } from 'react';
import { SettingsPage, SettingsSection } from './SettingsPage';

describe('SettingsPage', () => {
  it('focuses the title and shows the description, Learn more and actions', () => {
    render(
      <SettingsPage
        title="Tools"
        description="Tools your agents can use."
        learnMore={<p>More help.</p>}
        actions={<button type="button">Add tool</button>}
      />,
    );
    expect(screen.getByRole('heading', { name: 'Tools', level: 1 })).toHaveFocus();
    expect(screen.getByText('Tools your agents can use.')).toBeInTheDocument();
    expect(screen.getByText('Learn more')).toBeInTheDocument();
    expect(screen.getByText('More help.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add tool' })).toBeInTheDocument();
  });

  it('uses a given title ref', () => {
    const titleRef = createRef<HTMLHeadingElement>();
    render(<SettingsPage title="Skills" titleRef={titleRef} description="Skills." />);
    expect(titleRef.current).toBe(screen.getByRole('heading', { level: 1 }));
    expect(titleRef.current).toHaveFocus();
  });

  it('calls onBack from the back button', () => {
    const onBack = jest.fn();
    render(<SettingsPage title="System" description="System." onBack={onBack} />);
    fireEvent.click(screen.getByRole('button', { name: 'Back to chat' }));
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it('puts every page in the same column, whatever width is asked for', () => {
    const column = (width?: 'form' | 'list') => {
      const { unmount } = render(<SettingsPage title="Tools" description="Tools." width={width} />);
      const element = screen.getByRole('heading', { level: 1 }).closest('.settings-view');
      const className = element?.className;
      unmount();
      return className;
    };
    expect(column()).toBe('system-column settings-view');
    expect(column('form')).toBe('system-column settings-view');
    expect(column('list')).toBe('system-column settings-view');
  });

  it('names a section by its heading', () => {
    render(
      <SettingsPage title="Agents" description="Agents.">
        <SettingsSection title="Your agents" headingId="your-agents" description="All of them.">
          <p>Content</p>
        </SettingsSection>
      </SettingsPage>,
    );
    const region = screen.getByRole('region', { name: 'Your agents' });
    expect(region).toHaveTextContent('All of them.');
    expect(screen.getByRole('heading', { name: 'Your agents', level: 2 })).toHaveAttribute(
      'id',
      'your-agents',
    );
  });
});
