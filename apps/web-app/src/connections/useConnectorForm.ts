import type {
  ConnectFailureBody,
  ConnectionStep,
  PreviewConnectorResponse,
} from '@magnet/api-contract';
import type { ToolRisk } from '@magnet/api-contract/tool-catalog';
import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { ApiError, isUnauthorized } from '../api';
import { connectFailureOf, type ConnectionsApi } from './connectionsApi';
import { findTemplate } from './connectorTemplates';
import { strictestClasses } from './ToolReviewList';

const PREFIX_MAX = 24;
const NAME_MAX = 128;
/** A pasted key: printable ASCII without spaces, as the contract allows. */
const KEY_PATTERN = /^[\x21-\x7e]{1,4096}$/;

const PREVIEW_FAILED = 'Could not read the tools of that server. Check the address and try again.';
const REGISTER_FAILED = 'Could not register the connector. Try again.';
const TOOLS_CHANGED =
  "The server's tools changed since you reviewed them. Go back and preview again.";
const NOTHING_TO_REGISTER = 'No tool can be registered: every tool has lint findings.';
const KEY_REJECTED = 'The key can only use printable characters without spaces.';
const KEY_REQUIRED = 'Paste the key to continue. This server does not work without one.';

/** Plain-language name of each connect or disconnect step. */
export const STEP_LABELS: Record<ConnectionStep, string> = {
  put_api_key: 'store the key',
  preview_server: 'read the server tools',
  register_server: 'register the server',
  delete_credential: 'delete the stored key',
  disconnect_server: 'disconnect the server',
  revoke_connection: 'revoke the connection',
};

/** What the connector form needs: the client and the expiry and registered callbacks. */
export interface ConnectorFormProps {
  api: Pick<ConnectionsApi, 'previewConnector' | 'registerConnector' | 'deleteConnection'>;
  onUnauthorized: () => void;
  /** Called once the connector is registered. */
  onRegistered: () => void;
}

interface Fields {
  /** Id of the vendor template the form started from; empty for a blank form. */
  template: string;
  url: string;
  name: string;
  key: string;
}

/**
 * The tool prefix a connector name gives: lowercase letters, digits and `_`, starting with a letter.
 * @param name - the connector name.
 * @returns the prefix.
 */
export function prefixFrom(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  const lead = /^[a-z]/.test(slug) ? slug : `c_${slug}`;
  return lead.slice(0, PREFIX_MAX).replace(/_+$/, '');
}

function detailsProblem(fields: Fields): string {
  if (!/^https:\/\/\S+$/.test(fields.url.trim())) return 'Enter an https:// address.';
  const name = fields.name.trim();
  if (name.length === 0 || name.length > NAME_MAX) return 'Enter a name of up to 128 characters.';
  return '';
}

/** A template's vendor server has no sign-in but a token, so the key is required for it. */
function keyProblem(key: string, template: string): string {
  if (key !== '' && !KEY_PATTERN.test(key)) return KEY_REJECTED;
  return key === '' && findTemplate(template) ? KEY_REQUIRED : '';
}

function connectFailureText(failure: ConnectFailureBody): string {
  const stopped = `Connecting stopped: could not ${STEP_LABELS[failure.failed_step]}.`;
  if (failure.cleanup_failed.length === 0) return stopped;
  const left = failure.cleanup_failed.map((step) => STEP_LABELS[step]).join(', ');
  return `${stopped} Cleanup also failed (${left}); remove the connection to finish.`;
}

function previewFailure(error: unknown): string {
  const failure = connectFailureOf(error);
  return failure ? connectFailureText(failure) : PREVIEW_FAILED;
}

function registerFailure(error: unknown): string {
  const failure = connectFailureOf(error);
  if (failure) return connectFailureText(failure);
  if (error instanceof ApiError && error.code === 'conflict') return TOOLS_CHANGED;
  return REGISTER_FAILED;
}

/** Busy flag, form-level error and a runner that sends one request at a time. */
function useRequest(onUnauthorized: () => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const sending = useRef(false);
  const run = async (action: () => Promise<void>, describe: (e: unknown) => string) => {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (e) {
      if (isUnauthorized(e)) onUnauthorized();
      else setError(describe(e));
    }
    sending.current = false;
    setBusy(false);
  };
  return { busy, error, setError, run };
}

/**
 * The connection a keyed preview created: it holds the pasted key until the connector is
 * registered, so it is deleted when the form goes back, previews again or closes.
 */
function useCreatedConnection(api: ConnectorFormProps['api']) {
  const id = useRef<string | null>(null);
  const closed = useRef(false);
  const live = useRef(api);
  live.current = api;
  const discard = (): void => {
    const doomed = id.current;
    id.current = null;
    if (doomed) live.current.deleteConnection(doomed).catch(() => undefined);
  };
  useEffect(() => {
    closed.current = false;
    return () => {
      closed.current = true;
      discard();
    };
  }, []);
  const adopt = (created: string | undefined): void => {
    id.current = created ?? null;
    if (closed.current) discard();
  };
  return { id, discard, adopt };
}

interface SubmitParts {
  fields: Fields;
  setFields: Dispatch<SetStateAction<Fields>>;
  request: ReturnType<typeof useRequest>;
  connection: ReturnType<typeof useCreatedConnection>;
  props: ConnectorFormProps;
  done: (result: PreviewConnectorResponse) => void;
  /** Called each time the key is refused before anything is sent. */
  keyRefused: () => void;
}

/** The details submit: clears the key input, then previews with the key when one was pasted. */
function useSubmitDetails(parts: SubmitParts) {
  const { fields, setFields, request, connection, props, done, keyRefused } = parts;
  return (): void => {
    const { key } = fields;
    // The key never stays in the input once the form is submitted.
    setFields((all) => ({ ...all, key: '' }));
    const keyIssue = keyProblem(key, fields.template);
    // A refused key marks the key field invalid and moves focus to it (see CustomConnectorDialog).
    if (keyIssue) keyRefused();
    const problem = keyIssue || detailsProblem(fields);
    if (problem) return request.setError(problem);
    const url = fields.url.trim();
    const body = key ? { url, api_key: key, name: fields.name.trim() } : { url };
    void request.run(async () => {
      connection.discard();
      const result = await props.api.previewConnector(body);
      connection.adopt(result.connection_id);
      done(result);
    }, previewFailure);
  };
}

/**
 * The value a field has after the template changes: the new template's value, or empty for the
 * blank form. A value the user typed is kept; only an empty one or the previous template's own
 * value is replaced.
 */
function afterTemplate(current: string, previous: string | undefined, next: string): string {
  return current === '' || current === previous ? next : current;
}

/**
 * The field setters: `set` changes one field; `startFrom` picks a vendor template, which fills its
 * address and name unless the user typed their own, and clears a key typed for another server.
 */
function useSetters(setFields: Dispatch<SetStateAction<Fields>>, clearKeyRefusal: () => void) {
  const set = (field: keyof Fields) => (value: string) => {
    if (field === 'key') clearKeyRefusal();
    setFields((all) => ({ ...all, [field]: value }));
  };
  const startFrom = (id: string): void => {
    clearKeyRefusal();
    const picked = findTemplate(id);
    setFields((all) => {
      const before = findTemplate(all.template);
      return {
        ...all,
        url: afterTemplate(all.url, before?.url, picked?.url ?? ''),
        name: afterTemplate(all.name, before?.name, picked?.name ?? ''),
        template: id,
        key: '',
      };
    });
  };
  return { set, startFrom };
}

/** The tool preview and the risk class chosen for each tool; `done` fills both from a preview. */
function usePreview() {
  const [preview, setPreview] = useState<PreviewConnectorResponse | null>(null);
  const [classes, setClasses] = useState<Record<string, ToolRisk>>({});
  const done = (result: PreviewConnectorResponse): void => {
    setClasses(strictestClasses(result.tools));
    setPreview(result);
  };
  return { preview, setPreview, classes, setClasses, done };
}

/** How many times the key was refused since it was last edited; above zero marks the field invalid. */
function useKeyRefusals() {
  const [count, setCount] = useState(0);
  return { count, add: () => setCount((n) => n + 1), clear: () => setCount(0) };
}

/**
 * State of the connector form: the fields, the preview, the chosen risk classes and the details
 * submit, which clears the key input and previews the server. A pasted key goes in the preview
 * request, which creates the connection that holds it.
 * @param props - the client and the callbacks.
 * @returns the form.
 */
export function useConnectorForm(props: ConnectorFormProps) {
  const [fields, setFields] = useState<Fields>({ template: '', url: '', name: '', key: '' });
  const { preview, setPreview, classes, setClasses, done } = usePreview();
  const request = useRequest(props.onUnauthorized);
  const connection = useCreatedConnection(props.api);
  const refusal = useKeyRefusals();
  const { set, startFrom } = useSetters(setFields, refusal.clear);
  const submitDetails = useSubmitDetails({
    ...{ fields, setFields, request, connection, props, done },
    keyRefused: refusal.add,
  });
  return {
    fields,
    set,
    startFrom,
    preview,
    setPreview,
    classes,
    setClasses,
    request,
    connection,
    submitDetails,
    keyRefusals: refusal.count,
  };
}

/** State and actions of the connector form. */
export type ConnectorForm = ReturnType<typeof useConnectorForm>;

/**
 * Back to the details; `refocus` tells the details to give the address focus once they show again.
 * The connection a keyed preview created is deleted, so the key is typed again.
 * @param form - the connector form.
 * @returns the refocus flag and the back handler.
 */
export function useBack(form: ConnectorForm) {
  const refocus = useRef(false);
  const back = (): void => {
    refocus.current = true;
    form.request.setError('');
    form.connection.discard();
    form.setPreview(null);
  };
  return { refocus, back };
}

/**
 * The register submit: carries the reviewed schema hash and the chosen risk classes, and the id of
 * the connection a keyed preview created.
 * @param form - the connector form.
 * @param props - the client and the callbacks.
 * @returns the submit handler.
 */
export function useRegister(form: ConnectorForm, props: ConnectorFormProps) {
  return (): void => {
    const { preview, classes, fields, connection, request } = form;
    if (!preview) return;
    if (Object.keys(classes).length === 0) return request.setError(NOTHING_TO_REGISTER);
    const body = {
      url: fields.url.trim(),
      prefix: prefixFrom(fields.name),
      credential_handle: '',
      expected_schema_hash: preview.schema_hash,
      risk_classes: classes,
      ...(connection.id.current ? { connection_id: connection.id.current } : {}),
    };
    void request.run(async () => {
      await props.api.registerConnector(body);
      connection.id.current = null;
      props.onRegistered();
    }, registerFailure);
  };
}
