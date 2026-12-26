import type { ComboboxProps } from './comboboxModel';
import { ComboInput, Listbox } from './ComboboxParts';
import { useCombobox } from './useCombobox';

const NO_MATCH = 'No matching models.';

export function Combobox(props: ComboboxProps) {
  const { id, label, value, note, noMatch = NO_MATCH } = props;
  const combo = useCombobox(props);
  const { nav, items, select } = combo;
  const active = nav.open ? items[nav.active] : undefined;
  const empty = nav.query !== null && items.length === 0;
  return (
    <div className="field model-combobox">
      <label htmlFor={id}>{label}</label>
      <div className="combobox-dropdown">
        <ComboInput {...props} combo={combo} active={active} />
        <Listbox {...{ id, label, items, active, value }} open={nav.open} onPick={select} />
      </div>
      {note}
      <p role="status" className="settings-help">
        {empty ? noMatch : ''}
      </p>
    </div>
  );
}
