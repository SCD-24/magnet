import { kindLabel } from './labels';
import { useLinkFlow, type LinkFlow, type LinkFlowProps } from './useLinkFlow';

function PreviewDetails({ flow }: { flow: LinkFlow }) {
  const { preview } = flow;
  if (!preview) return null;
  return (
    <dl className="settings-preview">
      <div>
        <dt>Channel</dt>
        <dd>{kindLabel(preview.kind)}</dd>
      </div>
      <div>
        <dt>Account</dt>
        <dd>{preview.display}</dd>
      </div>
      <div>
        <dt>Identity</dt>
        <dd>{preview.address}</dd>
      </div>
    </dl>
  );
}

function CodeField({ flow }: { flow: LinkFlow }) {
  return (
    <div>
      <label className="field">
        Link code
        <input
          type="text"
          value={flow.code}
          autoComplete="off"
          aria-invalid={Boolean(flow.error)}
          aria-describedby={flow.error ? 'code-error' : undefined}
          onChange={(event) => flow.setCode(event.target.value)}
        />
      </label>
      {flow.error && (
        <p id="code-error" className="field-error" role="alert">
          {flow.error}
        </p>
      )}
    </div>
  );
}

function LinkActions({ flow }: { flow: LinkFlow }) {
  const checkClass = flow.preview ? 'button' : 'button button-primary';
  return (
    <div className="settings-actions">
      <button type="submit" className={checkClass} disabled={flow.busy}>
        Link channel
      </button>
      {flow.preview && (
        <button
          type="button"
          className="button button-primary"
          disabled={flow.busy}
          onClick={flow.confirm}
        >
          Confirm link
        </button>
      )}
    </div>
  );
}

/**
 * Link a channel: enter the code, preview what it links, then confirm.
 * @param props - backend, step-up trigger and callbacks.
 * @returns the section.
 */
export function LinkSection(props: LinkFlowProps) {
  const flow = useLinkFlow(props);
  const submit = (event: { preventDefault: () => void }): void => {
    event.preventDefault();
    flow.check();
  };
  return (
    <section id="link-channel" className="settings-section" aria-labelledby="link-heading">
      <h3 id="link-heading">Link a channel</h3>
      <p className="settings-help">
        Send <code>link</code> to the bot, then enter the code it replies with.
      </p>
      <form onSubmit={submit}>
        <CodeField flow={flow} />
        <LinkActions flow={flow} />
      </form>
      <PreviewDetails flow={flow} />
      <p role="status" className="settings-status">
        {flow.status}
      </p>
    </section>
  );
}
