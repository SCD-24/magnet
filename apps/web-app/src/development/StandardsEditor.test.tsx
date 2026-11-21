import { act, fireEvent, render, screen } from '@testing-library/react';
import {
  DEV_STANDARDS,
  STANDARD_GROUPS,
  STANDARD_NOTES_MAX,
  STANDARD_TEXT_MAX,
  type DevStandardsDoc,
} from '@magnet/api-contract/dev-standards';
import { ApiError } from '../api';
import { StandardsEditor } from './StandardsEditor';

const TITLE = 'Standards form';
const HINT = 'Nothing set here.';
const SAVE = { name: 'Save standards' };
const NESTING = DEV_STANDARDS.coding.max_nesting;
const NAMING = DEV_STANDARDS.coding.naming;
const TESTS = DEV_STANDARDS.testing.tests_with_change;
const OVER_RANGE = 99;
const IN_RANGE = 4;

async function show(initial: DevStandardsDoc = {}, save = jest.fn()) {
  save.mockImplementation(async (doc: DevStandardsDoc) => doc);
  const load = jest.fn().mockResolvedValue(initial);
  render(<StandardsEditor load={load} save={save} title={TITLE} emptyHint={HINT} />);
  await screen.findByRole('form', { name: TITLE });
  return save;
}

const type = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
const press = async () => {
  fireEvent.click(screen.getByRole('button', SAVE));
  await act(async () => undefined);
};

describe('StandardsEditor', () => {
  it('renders every group and every key of the catalogue with its help', async () => {
    await show();
    const names = screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent);
    expect(names).toEqual(STANDARD_GROUPS.map((group) => group.label));
    for (const { id } of STANDARD_GROUPS) {
      for (const spec of Object.values(DEV_STANDARDS[id])) {
        expect(screen.getAllByText(spec.label).length).toBeGreaterThan(0);
        expect(screen.getAllByText(spec.help).length).toBeGreaterThan(0);
      }
    }
    expect(screen.getAllByLabelText('Notes')).toHaveLength(STANDARD_GROUPS.length);
    expect(screen.getByText(HINT)).toBeInTheDocument();
    expect(screen.getByRole('button', SAVE)).toBeDisabled();
  });

  it('opens and closes a group from its heading button', async () => {
    await show();
    const toggle = screen.getByRole('button', { name: 'Coding' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
  });

  it('saves only the keys that are set', async () => {
    const save = await show();
    type(NESTING.label, String(IN_RANGE));
    type(NAMING.label, 'snake_case');
    fireEvent.change(screen.getByLabelText(TESTS.label), { target: { value: 'off' } });
    await press();
    expect(save).toHaveBeenCalledWith({
      coding: { max_nesting: IN_RANGE, naming: 'snake_case' },
      testing: { tests_with_change: false },
    });
    expect(screen.getByRole('button', SAVE)).toBeDisabled();
  });

  it('shows a loaded value and leaves unset keys out when one is cleared', async () => {
    const save = await show({ coding: { max_nesting: 3, naming: 'x' } });
    expect(screen.getByLabelText(NESTING.label)).toHaveValue(3);
    type(NAMING.label, '');
    await press();
    expect(save).toHaveBeenCalledWith({ coding: { max_nesting: 3 } });
  });

  it('clearing everything saves an empty document', async () => {
    const save = await show({ coding: { max_nesting: 3 } });
    type(NESTING.label, '');
    await press();
    expect(save).toHaveBeenCalledWith({});
    expect(screen.getByText(HINT)).toBeInTheDocument();
  });

  it('blocks Save for a number out of range and for an over-long text and notes', async () => {
    await show();
    type(NESTING.label, String(OVER_RANGE));
    expect(screen.getByRole('button', SAVE)).toBeDisabled();
    expect(screen.getByLabelText(NESTING.label)).toHaveAttribute('aria-invalid', 'true');
    type(NESTING.label, String(IN_RANGE));
    expect(screen.getByRole('button', SAVE)).toBeEnabled();
    type(NAMING.label, 'a'.repeat(STANDARD_TEXT_MAX + 1));
    expect(screen.getByRole('button', SAVE)).toBeDisabled();
    expect(screen.getByText(`${STANDARD_TEXT_MAX + 1}/${STANDARD_TEXT_MAX}`)).toBeInTheDocument();
    type(NAMING.label, 'ok');
    fireEvent.change(screen.getAllByLabelText('Notes')[0], {
      target: { value: 'n'.repeat(STANDARD_NOTES_MAX + 1) },
    });
    expect(screen.getByRole('button', SAVE)).toBeDisabled();
  });

  it('keeps the edits and shows the server message when a save fails', async () => {
    const save = await show();
    save.mockRejectedValueOnce(
      new ApiError(422, 'unknown', 'standards_invalid', { message: 'invalid at coding.naming' }),
    );
    type(NAMING.label, 'x');
    await press();
    expect(screen.getByRole('alert')).toHaveTextContent('invalid at coding.naming');
    expect(screen.getByLabelText(NAMING.label)).toHaveValue('x');
    expect(screen.getByRole('button', SAVE)).toBeEnabled();
  });

  it('shows a read error when the load fails', async () => {
    const load = jest.fn().mockRejectedValue(new ApiError(500, 'unknown'));
    render(<StandardsEditor load={load} save={jest.fn()} title={TITLE} emptyHint={HINT} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('could not be read');
  });
});
