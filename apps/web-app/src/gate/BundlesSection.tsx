import { useState, type FormEvent } from 'react';
import type { StepUpState } from '../auth';
import type { AllowEntry, Bundle, GateApi } from '../gateApi';
import { SettingsFilterBar } from '../settings/SettingsFilterBar';
import { VERIFIED_TEXT } from './gateErrors';
import { useGateWrite } from './useGateWrite';
import { WriteStatus } from './WriteStatus';

const BUNDLES_HELP =
  'A name for a list of sites. Turn one on to allow all its sites for all your agents.';
const WEB_REACH = 'web-reach';
const BUNDLE_SEARCH_THRESHOLD = 3;

export interface BundlesSectionProps {
  gate: GateApi;
  bundles: Bundle[];
  entries: AllowEntry[];
  reload: () => Promise<void>;
  stepUp: (state: StepUpState) => Promise<void>;
  onUnauthorized: () => void;
  resumeBundleId?: string | undefined;
}

type Run = (call: () => Promise<unknown>, done: string, bundleId?: string) => Promise<boolean>;

function hostLines(text: string): string[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
}

interface FormProps {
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
  const [query, setQuery] = useState('');
  if (bundles.length === 0) return <p className="settings-empty">No bundles yet.</p>;
  const trimmed = query.trim().toLowerCase();
  const visible = trimmed
    ? bundles.filter((b) => `${b.name} ${b.hosts.join(' ')}`.toLowerCase().includes(trimmed))
    : bundles;
  return (
    <>
      {bundles.length >= BUNDLE_SEARCH_THRESHOLD && (
        <SettingsFilterBar
          searchLabel="Search site bundles"
          searchPlaceholder="Search by bundle name or site…"
          query={query}
          onQueryChange={setQuery}
          summary={trimmed ? `Showing ${visible.length} of ${bundles.length} bundles` : undefined}
        />
      )}
      {visible.length === 0 ? (
        <p className="settings-empty">No bundles match your search.</p>
      ) : (
        <ul className="gate-list" aria-label="Site bundles">
          {visible.map((bundle) => (
            <BundleRow key={bundle.id} {...{ bundle, entries, gate, run }} />
          ))}
        </ul>
      )}
    </>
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
