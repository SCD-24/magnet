import { useState, type FormEvent } from 'react';
import type { StepUpState } from '../auth';
import type { AllowEntry, Bundle, GateApi } from '../gateApi';
import { VERIFIED_TEXT } from './gateErrors';
import { useGateWrite } from './useGateWrite';
import { WriteStatus } from './WriteStatus';

const BUNDLES_HELP =
  'A name for a list of sites. Turn one on to allow all its sites for all your agents.';
const WEB_REACH = 'web-reach';

/** Props of BundlesSection. */
export interface BundlesSectionProps {
  gate: GateApi;
  bundles: Bundle[];
  entries: AllowEntry[];
  reload: () => Promise<void>;
  /** Turning a bundle on, or adding sites to one that is on, may need a step-up. */
  stepUp: (state: StepUpState) => Promise<void>;
  onUnauthorized: () => void;
  /** Back from the step-up a bundle asked for: the section says so; the user makes the change again. */
  resumeBundleId?: string | undefined;
}

/** Runs a write; a step-up refusal offers the redirect back to this bundle. */
type Run = (call: () => Promise<unknown>, done: string, bundleId?: string) => Promise<boolean>;

/** The hosts of a one-per-line text box. */
function hostLines(text: string): string[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
}

interface FormProps {
  /** Id prefix, unique per form. */
  id: string;
  nameLabel: string;
  sitesLabel: string;
  submit: string;
  submitLabel?: string;
  initial?: Bundle;
  onSubmit: (name: string, hosts: string[]) => Promise<boolean>;
}

function useBundleForm({ initial, onSubmit }: Pick<FormProps, 'initial' | 'onSubmit'>) {
  const [name, setName] = useState(initial?.name ?? '');
  const [sites, setSites] = useState(initial?.hosts.join('\n') ?? '');
  const send = (event: FormEvent): void => {
    event.preventDefault();
    void onSubmit(name.trim(), hostLines(sites)).then((ok) => {
      if (!ok || initial) return;
      setName('');
      setSites('');
    });
  };
  const blank = name.trim() === '' || hostLines(sites).length === 0;
  return { name, setName, sites, setSites, send, blank };
}

function BundleForm(props: FormProps) {
  const { id, nameLabel, sitesLabel, submit, submitLabel } = props;
  const { name, setName, sites, setSites, send, blank } = useBundleForm(props);
  return (
    <form className="gate-form" onSubmit={send}>
      <label htmlFor={`${id}-name`}>{nameLabel}</label>
      <input id={`${id}-name`} type="text" value={name} onChange={(e) => setName(e.target.value)} />
      <label htmlFor={`${id}-sites`}>{sitesLabel}</label>
      <textarea
        id={`${id}-sites`}
        rows={3}
        value={sites}
        spellCheck={false}
        onChange={(e) => setSites(e.target.value)}
      />
      <button type="submit" className="button" aria-label={submitLabel} disabled={blank}>
        {submit}
      </button>
    </form>
  );
}

interface RowProps {
  bundle: Bundle;
  gate: GateApi;
  run: Run;
}

/** Sites of a bundle that is on but no longer allowed: the user removed them from the allowlist. */
function RemovedSites({ bundle, entries }: { bundle: Bundle; entries: AllowEntry[] }) {
  const held = entries.filter((entry) => entry.agentId === null).map((entry) => entry.host);
  const removed = bundle.hosts.filter((host) => !held.includes(host));
  if (!bundle.allowed || removed.length === 0) return null;
  return (
    <span className="settings-help">{`Removed from allowed sites: ${removed.join(', ')}`}</span>
  );
}

function AllowedToggle({ bundle, gate, run }: RowProps) {
  const { id, name, allowed } = bundle;
  const toggle = (next: boolean): Promise<boolean> =>
    run(
      () => gate.setBundleAllowed(id, next),
      next ? `Allowed ${name}.` : `Took back ${name}.`,
      next ? id : undefined,
    );
  return (
    <label className="gate-check">
      <input
        type="checkbox"
        aria-label={`Allow ${name}`}
        checked={allowed}
        onChange={(event) => void toggle(event.target.checked)}
      />
      Allowed
    </label>
  );
}

interface EditProps extends RowProps {
  onDone: () => void;
}

function EditForm({ bundle, gate, run, onDone }: EditProps) {
  const { id, name } = bundle;
  const save = async (nextName: string, hosts: string[]): Promise<boolean> => {
    const ok = await run(() => gate.editBundle(id, nextName, hosts), `Saved ${nextName}.`, id);
    if (ok) onDone();
    return ok;
  };
  return (
    <BundleForm
      id={`gate-bundle-${id}`}
      nameLabel={`Name of ${name}`}
      sitesLabel={`Sites of ${name}, one per line`}
      submit="Save"
      submitLabel={`Save ${name}`}
      initial={bundle}
      onSubmit={save}
    />
  );
}

function BundleRow({ bundle, gate, run, entries }: RowProps & { entries: AllowEntry[] }) {
  const [editing, setEditing] = useState(false);
  const { id, name, hosts } = bundle;
  const remove = (): Promise<boolean> => run(() => gate.removeBundle(id), `Removed ${name}.`);
  const common = { type: 'button', className: 'button' } as const;
  return (
    <li className="gate-row">
      <span className="gate-host">{name}</span>
      <span className="settings-help">{hosts.join(', ')}</span>
      <RemovedSites bundle={bundle} entries={entries} />
      <AllowedToggle {...{ bundle, gate, run }} />
      <button {...common} aria-label={`Edit ${name}`} onClick={() => setEditing(!editing)}>
        Edit
      </button>
      <button {...common} aria-label={`Remove ${name}`} onClick={() => void remove()}>
        Remove
      </button>
      {editing && <EditForm {...{ bundle, gate, run }} onDone={() => setEditing(false)} />}
    </li>
  );
}

interface BundlesProps {
  bundles: Bundle[];
  entries: AllowEntry[];
  gate: GateApi;
  run: Run;
}

function Bundles({ bundles, entries, gate, run }: BundlesProps) {
  if (bundles.length === 0) return <p className="settings-empty">No bundles yet.</p>;
  return (
    <ul className="gate-list" aria-label="Site bundles">
      {bundles.map((bundle) => (
        <BundleRow key={bundle.id} {...{ bundle, entries, gate, run }} />
      ))}
    </ul>
  );
}

function AddFromTemplate({ gate, run }: { gate: GateApi; run: Run }) {
  const add = (): Promise<boolean> =>
    run(() => gate.addBundleFromTemplate(WEB_REACH), `Added ${WEB_REACH}.`);
  return (
    <button type="button" className="button" onClick={() => void add()}>
      Add from template
    </button>
  );
}

/** The section's writes; one naming a bundle offers the step-up back to settings when refused. */
function useBundleWrite(props: BundlesSectionProps) {
  const { reload, onUnauthorized, resumeBundleId, stepUp } = props;
  const write = useGateWrite(reload, onUnauthorized, resumeBundleId ? VERIFIED_TEXT : '');
  const run: Run = (call, done, bundleId) => {
    const toStepUp = (): void =>
      void stepUp({ approvalId: '', threadId: '', returnTo: 'settings', bundleId });
    return write.run(call, done, bundleId ? toStepUp : undefined);
  };
  return { message: write.message, verify: write.verify, run };
}

/**
 * The user's named lists of sites. A bundle allows nothing until it is turned on; turning it off or
 * removing it takes back only the entries it wrote. None is shipped.
 * @param props - client, rows and callbacks.
 * @returns the section.
 */
export function BundlesSection(props: BundlesSectionProps) {
  const { gate, bundles, entries } = props;
  const { message, run, verify } = useBundleWrite(props);
  const add = (name: string, hosts: string[]): Promise<boolean> =>
    run(() => gate.addBundle(name, hosts), `Added ${name}.`);
  const headingId = 'destination-bundles-heading';
  return (
    <section id="destination-bundles" className="settings-section" aria-labelledby={headingId}>
      <h3 id={headingId}>Site bundles</h3>
      <p className="settings-help">{BUNDLES_HELP}</p>
      <Bundles {...{ bundles, entries, gate, run }} />
      <BundleForm
        id="gate-bundle-new"
        nameLabel="Bundle name"
        sitesLabel="Sites, one per line"
        submit="Add bundle"
        onSubmit={add}
      />
      <AddFromTemplate gate={gate} run={run} />
      <WriteStatus {...{ message, verify }} verifyLabel="Verify to change this bundle" />
    </section>
  );
}
