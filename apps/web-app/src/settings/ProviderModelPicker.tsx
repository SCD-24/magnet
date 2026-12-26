import type { ReactNode } from 'react';
import { Combobox } from './Combobox';
import { changeProvider, isIncomplete, pinParts } from './modelPin';
import {
  modelSource,
  offersProvider,
  providerSource,
  type PickerCatalog,
} from './providerModelSource';

const NO_PROVIDER = 'Choose a provider first';
const NO_MODEL = 'Choose a model';
const INCOMPLETE = 'Choose a model for this provider.';

export interface FieldNote {
  id: string;
  body: ReactNode;
}

export interface ProviderModelPickerProps extends PickerCatalog {
  id: string;
  providerName: string;
  modelName: string;
  emptyLabel: string;
  value: string;
  disabled?: boolean;
  invalid?: boolean;
  describedBy?: string;
  errorId?: string;
  providerNote?: FieldNote;
  modelNote?: FieldNote;
  onChange: (value: string) => void;
}

function idList(...ids: (string | undefined)[]): string | undefined {
  return ids.filter(Boolean).join(' ') || undefined;
}

function incompleteNote(id: string): FieldNote {
  const noteId = `${id}-incomplete`;
  return {
    id: noteId,
    body: (
      <p id={noteId} className="field-error">
        {INCOMPLETE}
      </p>
    ),
  };
}

function ProviderField(props: ProviderModelPickerProps & { isEntry: boolean }) {
  const { id, value, saved, isEntry, providerNote, onChange } = props;
  return (
    <Combobox
      id={`${id}-provider`}
      label={props.providerName}
      source={providerSource(props, props.emptyLabel)}
      value={pinParts(value).provider}
      disabled={props.disabled}
      invalid={isEntry && props.invalid}
      describedBy={idList(isEntry ? props.errorId : '', providerNote?.id, props.describedBy)}
      noMatch="No matching providers."
      note={providerNote?.body}
      onChange={(provider) => onChange(changeProvider(provider, value, saved))}
    />
  );
}

function ModelField(props: ProviderModelPickerProps & { isEntry: boolean }) {
  const { id, value, isEntry } = props;
  const incomplete = isIncomplete(value);
  const note = incomplete ? incompleteNote(id) : props.modelNote;
  return (
    <Combobox
      id={id}
      label={props.modelName}
      source={modelSource(props, pinParts(value).provider)}
      value={value}
      disabled={props.disabled || value === ''}
      invalid={incomplete || (isEntry && props.invalid)}
      describedBy={idList(isEntry ? props.errorId : '', note?.id, props.describedBy)}
      placeholder={value === '' ? NO_PROVIDER : NO_MODEL}
      note={note?.body}
      onChange={props.onChange}
    />
  );
}

export function ProviderModelPicker(props: ProviderModelPickerProps) {
  const { id, value, models } = props;
  const startsAtModel = value !== '' && offersProvider(models, pinParts(value).provider);
  return (
    <div
      id={`${id}-fields`}
      className="provider-model"
      data-entry={startsAtModel ? id : `${id}-provider`}
    >
      <ProviderField {...props} isEntry={!startsAtModel} />
      <ModelField {...props} isEntry={startsAtModel} />
    </div>
  );
}
