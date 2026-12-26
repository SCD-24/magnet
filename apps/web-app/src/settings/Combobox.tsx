import { statusText, type ComboboxProps } from './comboboxModel';
import { ComboInput, Listbox } from './ModelComboboxParts';
import { useCombobox } from './useCombobox';

export function Combobox(props: ComboboxProps) {
  const { id, label, value, dropdown, note } = props;
  const combo = useCombobox(props);
  const { nav, view, select } = combo;
  const active = nav.open ? view.flat[nav.active] : undefined;
  const rows = { id, view, active, value, onPick: select };
  const control = (
    <>
      <ComboInput {...props} combo={combo} active={active} />
      <Listbox label={label} open={nav.open} rows={rows} dropdown={dropdown} />
    </>
  );
  return (
    <div className="field model-combobox">
      <label htmlFor={id}>{label}</label>
      {dropdown ? <div className="combobox-dropdown">{control}</div> : control}
      {note}
      <p role="status" className="settings-help">
        {nav.open ? statusText(view) : ''}
      </p>
    </div>
  );
}
