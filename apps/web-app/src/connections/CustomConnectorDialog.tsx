import type { ToolRisk } from '@magnet/api-contract/tool-catalog';
import { useEffect, useRef, type FormEvent } from 'react';
import { SettingsModal } from '../account/SettingsModal';
import { ToolReviewList } from './ToolReviewList';
import { CONNECTOR_TEMPLATES, findTemplate, type ConnectorTemplate } from './connectorTemplates';
import {
  prefixFrom,
  useBack,
  useConnectorForm,
  useRegister,
  type ConnectorForm,
  type ConnectorFormProps,
} from './useConnectorForm';

const URL_ID = 'connector-url';
const NAME_ID = 'connector-name';
const KEY_ID = 'connector-key';
const TEMPLATE_ID = 'connector-template';
const KEY_HELP_ID = 'connector-key-help';
const KEY_ERROR_ID = 'connector-key-error';
const REVIEW_TITLE_ID = 'connector-review-title';
const KEY_HELP = 'Sent only to this server, in the Authorization header. It is never shown again.';

/** Props of CustomConnectorDialog. */
export interface CustomConnectorDialogProps extends ConnectorFormProps {
  onClose: () => void;
}

function onSubmit(action: () => void) {
  return (event: FormEvent): void => {
    event.preventDefault();
    action();
  };
}

function FormError({ text, id }: { text: string; id?: string }) {
  return (
    <p role="alert" className="field-error" id={id}>
      {text}
    </p>
  );
}

interface TextFieldProps {
  id: string;
  label: string;
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
}

function TextField({ id, label, value, disabled, onChange }: TextFieldProps) {
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        type={id === URL_ID ? 'url' : 'text'}
        value={value}
        autoComplete="off"
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
      />
    </div>
  );
}

function KeyHelp({ template }: { template: ConnectorTemplate | undefined }) {
  return (
    <p id={KEY_HELP_ID} className="settings-help">
      {template ? template.tokenHelp + ' ' : ''}
      {KEY_HELP}
      {template && (
        <>
          {' '}
          <a href={template.docsUrl} target="_blank" rel="noopener noreferrer">
            {template.name + ' setup guide (opens in a new tab)'}
          </a>
        </>
      )}
    </p>
  );
}

/** Moves focus to the key when it was refused, so the person lands where the problem is. */
function useFocusRefusedKey(refusals: number) {
  useEffect(() => {
    if (refusals > 0) document.getElementById(KEY_ID)?.focus();
  }, [refusals]);
}

const keyLabel = (template: ConnectorTemplate | undefined): string =>
  template ? `${template.tokenLabel} (required)` : 'API key (optional)';

function KeyField({ form }: { form: ConnectorForm }) {
  const { fields, set, request, keyRefusals } = form;
  const template = findTemplate(fields.template);
  const refused = keyRefusals > 0;
  useFocusRefusedKey(keyRefusals);
  return (
    <div className="field">
      <label htmlFor={KEY_ID}>{keyLabel(template)}</label>
      <input
        id={KEY_ID}
        type="password"
        value={fields.key}
        autoComplete="off"
        spellCheck={false}
        disabled={request.busy}
        aria-required={template !== undefined}
        aria-invalid={refused}
        aria-describedby={refused ? `${KEY_ERROR_ID} ${KEY_HELP_ID}` : KEY_HELP_ID}
        onChange={(event) => set('key')(event.target.value)}
      />
      <KeyHelp template={template} />
    </div>
  );
}

function TemplateField({ form }: { form: ConnectorForm }) {
  const { fields, startFrom, request } = form;
  return (
    <div className="field">
      <label htmlFor={TEMPLATE_ID}>Start from</label>
      <select
        id={TEMPLATE_ID}
        value={fields.template}
        disabled={request.busy}
        onChange={(event) => startFrom(event.target.value)}
      >
        <option value="">Any server</option>
        {CONNECTOR_TEMPLATES.map((template) => (
          <option key={template.id} value={template.id}>
            {template.label}
          </option>
        ))}
      </select>
    </div>
  );
}

interface DetailsFormProps {
  form: ConnectorForm;
  refocus: { current: boolean };
  onClose: () => void;
}

/** Gives the address focus when the details show again after Back. */
function useRefocus(refocus: { current: boolean }) {
  useEffect(() => {
    if (!refocus.current) return;
    refocus.current = false;
    document.getElementById(URL_ID)?.focus();
  }, [refocus]);
}

interface ActionsProps {
  busy: boolean;
  secondary: string;
  primary: string;
  busyText: string;
  onSecondary: () => void;
}

function Actions({ busy, secondary, primary, busyText, onSecondary }: ActionsProps) {
  return (
    <div className="new-agent-actions">
      <button type="button" className="button" disabled={busy} onClick={onSecondary}>
        {secondary}
      </button>
      <button type="submit" className="button button-primary" disabled={busy}>
        {busy ? busyText : primary}
      </button>
    </div>
  );
}

function AddressFields({ form }: { form: ConnectorForm }) {
  const { fields, set, request } = form;
  return (
    <>
      <TextField
        id={URL_ID}
        label="Server address"
        value={fields.url}
        disabled={request.busy}
        onChange={set('url')}
      />
      <TextField
        id={NAME_ID}
        label="Name"
        value={fields.name}
        disabled={request.busy}
        onChange={set('name')}
      />
    </>
  );
}

function DetailsForm({ form, refocus, onClose }: DetailsFormProps) {
  const { request } = form;
  useRefocus(refocus);
  return (
    <form className="new-agent" onSubmit={onSubmit(form.submitDetails)} aria-busy={request.busy}>
      <TemplateField form={form} />
      <AddressFields form={form} />
      <KeyField form={form} />
      <FormError text={request.error} id={form.keyRefusals > 0 ? KEY_ERROR_ID : undefined} />
      <Actions
        busy={request.busy}
        secondary="Cancel"
        primary="Preview tools"
        busyText="Reading tools…"
        onSecondary={onClose}
      />
    </form>
  );
}

function ReviewIntro({ form }: { form: ConnectorForm }) {
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => title.current?.focus(), []);
  return (
    <>
      <h3 id={REVIEW_TITLE_ID} ref={title} tabIndex={-1} className="system-card-title">
        Review the tools
      </h3>
      <p className="settings-help">
        {`Check what each tool says it does and pick how risky it is. Tool prefix: ${prefixFrom(form.fields.name)}.`}
      </p>
    </>
  );
}

interface ReviewFormProps {
  form: ConnectorForm;
  register: () => void;
  back: () => void;
}

function ReviewTools({ form }: { form: ConnectorForm }) {
  const { preview, classes, setClasses, request } = form;
  const change = (name: string, risk: ToolRisk): void =>
    setClasses((all) => ({ ...all, [name]: risk }));
  return (
    <ToolReviewList
      tools={preview?.tools ?? []}
      classes={classes}
      disabled={request.busy}
      onChange={change}
    />
  );
}

function ReviewForm({ form, register, back }: ReviewFormProps) {
  const { request } = form;
  return (
    <form
      className="new-agent"
      onSubmit={onSubmit(register)}
      aria-busy={request.busy}
      aria-labelledby={REVIEW_TITLE_ID}
    >
      <ReviewIntro form={form} />
      <ReviewTools form={form} />
      <FormError text={request.error} />
      <Actions
        busy={request.busy}
        secondary="Back"
        primary="Register"
        busyText="Registering…"
        onSecondary={back}
      />
    </form>
  );
}

/**
 * Modal to add a custom MCP connector: address, name and an optional pasted key, then a preview of
 * the server's tools to review, then register against the reviewed schema hash.
 * @param props - the client and the close, registered and expiry callbacks.
 * @returns the modal.
 */
export function CustomConnectorDialog(props: CustomConnectorDialogProps) {
  const form = useConnectorForm(props);
  const register = useRegister(form, props);
  const { refocus, back } = useBack(form);
  return (
    <SettingsModal
      title="Add a custom connector"
      closeLabel="Close"
      className="new-agent-modal"
      initialFocus={`#${TEMPLATE_ID}`}
      onClose={props.onClose}
    >
      {form.preview ? (
        <ReviewForm form={form} register={register} back={back} />
      ) : (
        <DetailsForm form={form} refocus={refocus} onClose={props.onClose} />
      )}
    </SettingsModal>
  );
}
