import { useState } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { KeyEntry, KeyOpener, KeyRow, RowStatus, useKeyEntry } from './KeyRow';

interface HarnessProps {
  onSave?: (value: string) => Promise<boolean>;
  error?: string;
  busy?: boolean;
  onOuterKeyDown?: (event: { defaultPrevented: boolean }) => void;
}

function Harness({
  onSave = () => Promise.resolve(true),
  error,
  busy = false,
  ...rest
}: HarnessProps) {
  const entry = useKeyEntry();
  const [saved, setSaved] = useState(false);
  return (
    // eslint-disable-next-line jsx-a11y/no-static-element-interactions -- stands in for the enclosing view
    <div onKeyDown={(event) => rest.onOuterKeyDown?.(event)}>
      <KeyRow
        as="div"
        name="Demo"
        headingRef={entry.heading}
        status={<RowStatus tone="muted" icon="dash" text={saved ? 'Connected' : 'Not connected'} />}
        actions={<KeyOpener entry={entry} label="Add key" subject="Demo" detailId="demo-detail" />}
        detailId="demo-detail"
        detail={
          entry.open ? (
            <KeyEntry
              id="demo-key"
              label="Demo API key"
              error={error}
              busy={busy}
              onSave={onSave}
              onDone={() => {
                setSaved(true);
                entry.done();
              }}
              onCancel={entry.cancel}
            />
          ) : undefined
        }
      />
    </div>
  );
}

const opener = (): HTMLElement => screen.getByRole('button', { name: /^Add key/ });
const input = (): HTMLElement => screen.getByLabelText('Demo API key');
const type = (value: string): void => {
  fireEvent.change(input(), { target: { value } });
};

describe('KeyRow', () => {
  it('hides the brand dot from assistive technology; the heading text names the row', () => {
    const { container } = render(<Harness />);
    const dot = container.querySelector('.account-row-dot');
    expect(dot).toHaveAttribute('aria-hidden', 'true');
    expect(screen.getByRole('heading', { name: 'Demo' })).toBeInTheDocument();
  });

  it('opens the entry on Add key and focuses the masked input', () => {
    render(<Harness />);
    expect(screen.queryByLabelText('Demo API key')).toBeNull();
    expect(opener()).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(opener());
    expect(input()).toHaveAttribute('type', 'password');
    expect(input()).toHaveFocus();
    expect(opener()).toHaveAttribute('aria-expanded', 'true');
    expect(opener()).toHaveAttribute('aria-controls', 'demo-detail');
    expect(screen.getByRole('button', { name: 'Save key' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
  });

  it('closes on Cancel, discards the typed key and focuses the opener', () => {
    render(<Harness />);
    fireEvent.click(opener());
    type('secret-1');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByLabelText('Demo API key')).toBeNull();
    expect(opener()).toHaveFocus();
    fireEvent.click(opener());
    expect(input()).toHaveValue('');
  });

  it('closes on Escape and keeps the keydown from reaching the enclosing view', () => {
    const outer = jest.fn();
    render(<Harness onOuterKeyDown={outer} />);
    fireEvent.click(opener());
    type('secret-2');
    const notPrevented = fireEvent.keyDown(input(), { key: 'Escape' });
    expect(notPrevented).toBe(false);
    expect(outer).not.toHaveBeenCalled();
    expect(screen.queryByLabelText('Demo API key')).toBeNull();
    expect(opener()).toHaveFocus();
  });

  it('keeps the entry, the key and the focus when the save fails', async () => {
    const onSave = jest.fn().mockResolvedValue(false);
    const { rerender } = render(<Harness onSave={onSave} />);
    fireEvent.click(opener());
    type('wrong');
    fireEvent.click(screen.getByRole('button', { name: 'Save key' }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith('wrong'));
    rerender(<Harness onSave={onSave} error="That key was rejected." />);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('That key was rejected.');
    expect(input()).toHaveValue('wrong');
    expect(input()).toHaveAttribute('aria-invalid', 'true');
    expect(input()).toHaveAttribute('aria-describedby', alert.id);
    await waitFor(() => expect(input()).toHaveFocus());
  });

  it('closes after a good save and focuses the row heading', async () => {
    const onSave = jest.fn().mockResolvedValue(true);
    render(<Harness onSave={onSave} />);
    fireEvent.click(opener());
    type('good');
    fireEvent.click(screen.getByRole('button', { name: 'Save key' }));
    await waitFor(() => expect(screen.queryByLabelText('Demo API key')).toBeNull());
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('heading', { name: 'Demo' })).toHaveFocus();
    expect(screen.getByText('Connected')).toBeInTheDocument();
  });

  it('marks Save aria-disabled, not disabled, while busy, and ignores a click', () => {
    const onSave = jest.fn().mockResolvedValue(true);
    const { rerender } = render(<Harness onSave={onSave} />);
    fireEvent.click(opener());
    type('k');
    const save = screen.getByRole('button', { name: 'Save key' });
    save.focus();
    rerender(<Harness onSave={onSave} busy />);
    expect(save).toHaveAttribute('aria-disabled', 'true');
    expect(save).not.toBeDisabled();
    expect(save).toHaveFocus();
    fireEvent.click(save);
    expect(onSave).not.toHaveBeenCalled();
  });

  it('never leaves the typed key in the page text after a save', async () => {
    render(<Harness />);
    fireEvent.click(opener());
    type('sk-never-shown');
    expect(document.body.textContent).not.toContain('sk-never-shown');
    fireEvent.click(screen.getByRole('button', { name: 'Save key' }));
    await waitFor(() => expect(screen.queryByLabelText('Demo API key')).toBeNull());
    expect(document.body.textContent).not.toContain('sk-never-shown');
  });
});
