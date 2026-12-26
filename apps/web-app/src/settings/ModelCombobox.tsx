import { useMemo } from 'react';
import { Combobox } from './Combobox';
import { modelSource, type ModelComboboxProps } from './comboboxModel';

export type { ModelComboboxProps } from './comboboxModel';

export function ModelCombobox({ models, savedValue, ...field }: ModelComboboxProps) {
  const source = useMemo(() => modelSource(models, savedValue), [models, savedValue]);
  return <Combobox {...field} source={source} />;
}
