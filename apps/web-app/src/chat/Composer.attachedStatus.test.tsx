import { fireEvent, screen } from '@testing-library/react';
import { pick, png, renderTray, resetAttachmentMocks, settle } from './composerAttachments-harness';

/** The polite region that says how many files the tray holds. */
const region = () => document.querySelector('[aria-live="polite"]') as HTMLElement;

describe('the attached-files live region (#1271 follow-up)', () => {
  beforeEach(resetAttachmentMocks);

  it('is present and empty before any file is added', () => {
    renderTray();
    expect(region()).toBeEmptyDOMElement();
  });

  it('says 1 file attached, then 3 files attached', async () => {
    renderTray();
    await pick(png('a.png'));
    expect(region()).toHaveTextContent('1 file attached.');
    await pick(png('b.png'), png('c.png'));
    expect(region()).toHaveTextContent('3 files attached.');
  });

  it('says the new count after a file is removed, and nothing when none is left', async () => {
    renderTray();
    await pick(png('a.png'), png('b.png'));
    fireEvent.click(screen.getByRole('button', { name: 'Remove a.png' }));
    await settle();
    expect(region()).toHaveTextContent('1 file attached.');
    fireEvent.click(screen.getByRole('button', { name: 'Remove b.png' }));
    await settle();
    expect(region()).toBeEmptyDOMElement();
  });

  it('is not a status role, so the composer keeps one status region', () => {
    renderTray();
    expect(screen.getAllByRole('status')).toHaveLength(1);
  });
});
