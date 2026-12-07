import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { AGENT, ME, file, setup } from './sharedFilesView-harness';

const box = (name: string) => screen.getByRole('checkbox', { name: `Select ${name}` });
const selectAll = () => screen.getByRole('checkbox', { name: /^Select all/ });
const deleteButton = () => screen.getByRole('button', { name: /^Delete \d+ items?$/ });

const SEED = [file('docs/a.md', ME), file('a.txt', ME), file('b.txt', ME), file('c.txt', ME)];

describe('SharedFilesView selection', () => {
  it('offers a checkbox on every row but the app-owned folders', async () => {
    setup([file('agents/x.md', AGENT), file('uploads/t/a.png', ME), ...SEED]);
    await screen.findByRole('table');
    expect(screen.getAllByRole('checkbox')).toHaveLength(5);
    expect(screen.queryByRole('checkbox', { name: 'Select agents' })).toBeNull();
    expect(selectAll()).toHaveAccessibleName('Select all in Shared files');
  });

  it('counts the selection, shows the bulk bar and marks select-all as mixed', async () => {
    setup(SEED);
    await screen.findByRole('table');
    expect(screen.queryByRole('button', { name: 'Clear selection' })).toBeNull();
    fireEvent.click(box('a.txt'));
    expect(box('a.txt')).toHaveAttribute('aria-checked', 'true');
    expect(selectAll()).toHaveAttribute('aria-checked', 'mixed');
    expect(screen.getByText('1 selected')).toBeInTheDocument();
    expect(deleteButton()).toHaveTextContent('Delete 1 item');
    fireEvent.click(selectAll());
    expect(selectAll()).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByText('4 selected')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Clear selection' }));
    expect(selectAll()).toHaveAttribute('aria-checked', 'false');
    expect(screen.queryByText(/selected$/)).toBeNull();
  });

  it('selects a range with shift-click', async () => {
    setup(SEED);
    await screen.findByRole('table');
    fireEvent.click(box('docs'));
    fireEvent.click(box('b.txt'), { shiftKey: true });
    expect(screen.getByText('3 selected')).toBeInTheDocument();
    expect(box('c.txt')).toHaveAttribute('aria-checked', 'false');
  });

  it('selects all with Ctrl+A and clears with Escape, but not inside a text field', async () => {
    setup(SEED);
    const table = await screen.findByRole('table');
    fireEvent.keyDown(table, { key: 'a', ctrlKey: true });
    expect(screen.getByText('4 selected')).toBeInTheDocument();
    fireEvent.keyDown(table, { key: 'Escape' });
    expect(screen.queryByText(/selected$/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'New folder' }));
    fireEvent.keyDown(screen.getByLabelText('Folder name'), { key: 'a', metaKey: true });
    expect(screen.queryByText(/selected$/)).toBeNull();
  });

  it('clears on a folder change and drops rows gone after a refresh', async () => {
    const { change, emit } = setup(SEED);
    await screen.findByRole('table');
    fireEvent.click(box('a.txt'));
    fireEvent.click(box('b.txt'));
    change([file('docs/a.md', ME), file('a.txt', ME), file('c.txt', ME)]);
    await emit('shared_file.deleted');
    expect(await screen.findByText('1 selected')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^docs/ }));
    expect(screen.queryByText(/selected$/)).toBeNull();
  });
});

describe('SharedFilesView bulk delete', () => {
  it('confirms with counts, deletes in one batch at the listed versions and says so', async () => {
    const { api } = setup([file('docs/a.md', ME), file('docs/.keep', ME), ...SEED.slice(1)]);
    await screen.findByRole('table');
    fireEvent.click(box('docs'));
    fireEvent.click(box('a.txt'));
    fireEvent.click(deleteButton());
    const dialog = screen.getByRole('dialog', { name: 'Delete 2 items?' });
    expect(dialog).toHaveTextContent('1 file and 1 folder: 2 files in all');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(api.batchDeleteSharedFiles).toHaveBeenCalledTimes(1));
    expect(api.batchDeleteSharedFiles).toHaveBeenCalledWith([
      { path: 'docs/a.md', version: 3 },
      { path: 'docs/.keep', version: 3 },
      { path: 'a.txt', version: 3 },
    ]);
    expect(await screen.findByText('2 items deleted')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('lists each file that was not deleted and why', async () => {
    const { api } = setup(SEED);
    await screen.findByRole('table');
    api.batchDeleteSharedFiles.mockResolvedValueOnce({
      results: [
        { path: 'a.txt', status: 'stale' },
        { path: 'b.txt', status: 'not_found' },
        { path: 'c.txt', status: 'deleted' },
      ],
    });
    fireEvent.click(box('a.txt'));
    fireEvent.click(box('c.txt'), { shiftKey: true });
    fireEvent.click(deleteButton());
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    const failures = await screen.findByRole('list', { name: 'Not deleted' });
    expect(
      within(failures)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual(['a.txt: changed since you opened the list', 'b.txt: no longer exists']);
    expect(screen.getByRole('alert')).toHaveTextContent('Deleted 1 file. 2 are left.');
    expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull();
    await waitFor(() => expect(api.listAllSharedFiles).toHaveBeenCalledTimes(2));
  });

  it('returns focus to a surviving row after the delete', async () => {
    setup(SEED);
    await screen.findByRole('table');
    fireEvent.click(box('a.txt'));
    fireEvent.click(deleteButton());
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await screen.findByText('1 item deleted');
    expect(screen.getByRole('button', { name: 'More actions for b.txt' })).toHaveFocus();
  });
});

describe('DeleteFolderDialog', () => {
  it('deletes a folder of more than 200 files through the batch call', async () => {
    const many = Array.from({ length: 201 }, (_, i) => file(`docs/f${i}.txt`, ME));
    const { api } = setup([...many, file('top.txt', ME)]);
    await screen.findByRole('table');
    fireEvent.click(screen.getByRole('button', { name: 'More actions for docs' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
    expect(screen.getByRole('dialog')).toHaveTextContent('201 files');
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(api.batchDeleteSharedFiles).toHaveBeenCalledTimes(1));
    expect(api.batchDeleteSharedFiles.mock.calls[0]?.[0]).toHaveLength(201);
    expect(api.deleteSharedFile).not.toHaveBeenCalled();
    expect(await screen.findByText('docs deleted')).toBeInTheDocument();
  });
});
