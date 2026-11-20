import { useState, type FormEvent } from 'react';
import type { Agent } from '../api';
import { formatHandle } from '../chat/handle';
import type { AgentPin } from './knowledgeApi';
import { usePins, type Pins, type PinsApi } from './usePins';

/** Props of PinsSection. */
export interface PinsSectionProps {
  api: PinsApi;
  agent: Agent;
  onUnauthorized: () => void;
}

const COUNT = new Intl.NumberFormat('en-US');

const TRUST_HELP =
  'Untrusted: the agent treats it as outside content and asks before acting on it. Trusted: you vouch for every word.';

function PinChanged({ pin, pins }: { pin: AgentPin; pins: Pins }) {
  if (!pin.changed) return null;
  return (
    <p className="pin-changed">
      Changed since pinned.{' '}
      <button
        type="button"
        className="button button-sm"
        disabled={pins.busy}
        aria-label={`Refresh ${pin.title}`}
        onClick={() => void pins.refresh(pin.id)}
      >
        Refresh
      </button>
    </p>
  );
}

function PinTrust({ pin, pins }: { pin: AgentPin; pins: Pins }) {
  const helpId = `pin-trust-${pin.id}`;
  return (
    <>
      <label className="pin-trust">
        <input
          type="checkbox"
          checked={pin.trusted}
          disabled={pins.busy}
          aria-label={`I trust this text: ${pin.title}`}
          aria-describedby={helpId}
          onChange={(event) => void pins.setTrusted(pin.id, event.target.checked)}
        />
        I trust this text
      </label>
      <p id={helpId} className="pin-help">
        {TRUST_HELP}
      </p>
    </>
  );
}

function PinRow({ pin, pins }: { pin: AgentPin; pins: Pins }) {
  const source = pin.sourcePath ? `from ${pin.sourcePath}` : 'typed';
  return (
    <li className="pin-row">
      <div className="pin-head">
        <span className="pin-title">{pin.title}</span>
        <span className="pin-meta">
          {COUNT.format(pin.chars)} characters, {source}
        </span>
      </div>
      <PinChanged pin={pin} pins={pins} />
      <PinTrust pin={pin} pins={pins} />
      <button
        type="button"
        className="button button-sm"
        disabled={pins.busy}
        aria-label={`Remove ${pin.title}`}
        onClick={() => void pins.remove(pin.id)}
      >
        Remove
      </button>
    </li>
  );
}

function PinFileForm({ pins }: { pins: Pins }) {
  const [path, setPath] = useState('');
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (await pins.add({ path: path.trim() })) setPath('');
  };
  return (
    <form className="pin-form" onSubmit={(event) => void submit(event)}>
      <label className="field">
        Shared file path
        <input
          type="text"
          value={path}
          placeholder="notes/style.md"
          disabled={pins.busy}
          onChange={(event) => setPath(event.target.value)}
        />
      </label>
      <button type="submit" className="button button-sm" disabled={pins.busy || path.trim() === ''}>
        Pin file
      </button>
    </form>
  );
}

interface TextFieldProps {
  label: string;
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
  /** Renders a text area instead of a single line. */
  multiline?: boolean;
}

function TextField({ label, value, disabled, onChange, multiline }: TextFieldProps) {
  const shared = { value, disabled };
  return (
    <label className="field">
      {label}
      {multiline ? (
        <textarea {...shared} rows={4} onChange={(event) => onChange(event.target.value)} />
      ) : (
        <input {...shared} type="text" onChange={(event) => onChange(event.target.value)} />
      )}
    </label>
  );
}

function PinTextForm({ pins }: { pins: Pins }) {
  const [title, setTitle] = useState('');
  const [text, setText] = useState('');
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (await pins.add({ title: title.trim(), text })) {
      setTitle('');
      setText('');
    }
  };
  const empty = title.trim() === '' || text.trim() === '';
  return (
    <form className="pin-form" onSubmit={(event) => void submit(event)}>
      <TextField label="Title" value={title} disabled={pins.busy} onChange={setTitle} />
      <TextField label="Text" value={text} disabled={pins.busy} onChange={setText} multiline />
      <button type="submit" className="button button-sm" disabled={pins.busy || empty}>
        Pin text
      </button>
    </form>
  );
}

function PinList({ list, pins }: { list: AgentPin[]; pins: Pins }) {
  return (
    <>
      <ul className="pin-list">
        {list.map((pin) => (
          <PinRow key={pin.id} pin={pin} pins={pins} />
        ))}
      </ul>
      {pins.error && (
        <p className="field-error" role="alert">
          {pins.error}
        </p>
      )}
    </>
  );
}

/**
 * Pinned documents of the agent: the list with its size meter, a trust switch, refresh and remove
 * per pin, and two ways to add one. Pin titles are shown as plain text. Renders nothing while the
 * pins load and when the deployment has no pinned knowledge.
 * @param props - the pin calls, the agent and the unauthorized handler.
 * @returns the section, or nothing.
 */
export function PinsSection({ api, agent, onUnauthorized }: PinsSectionProps) {
  const pins = usePins(api, agent.id, onUnauthorized);
  if (!pins.pins) return null;
  const { usedChars, maxChars } = pins.pins;
  return (
    <section className="settings-section pins-section" aria-labelledby="pins-heading">
      <h3 id="pins-heading">Pinned knowledge for {formatHandle(agent.handle)}</h3>
      <p>Pinned documents are given to this agent whole, in every task.</p>
      <p className="pin-meter">
        {COUNT.format(usedChars)} of {COUNT.format(maxChars)} characters
      </p>
      <PinList list={pins.pins.pins} pins={pins} />
      <PinFileForm pins={pins} />
      <PinTextForm pins={pins} />
    </section>
  );
}
