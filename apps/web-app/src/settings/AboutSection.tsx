import { useSyncExternalStore } from 'react';
import { CopyButton } from '../license/CopyButton';
import { getSkew, getWebBuild, subscribeSkew } from '../version/skewState';
import type { Skew } from '../version/skew';

const UPDATE_COMMAND = 'docker compose up -d --build';

const SKEW_LABELS: Record<Skew, string> = {
  none: 'Up to date',
  web_older: 'Update available (reload to update)',
  server_older: 'Server update available',
};

function formatBuiltAt(raw: string | null | undefined): string {
  if (!raw || raw === 'unknown') return 'Not reported';
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return raw;
  return date.toLocaleString(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
  });
}

function BuildDetails() {
  const skew = useSyncExternalStore(subscribeSkew, getSkew, getSkew);
  const build = getWebBuild();
  return (
    <dl className="about-meta">
      <div className="about-meta-item">
        <dt>Version</dt>
        <dd>{build.version ?? 'Development'}</dd>
      </div>
      <div className="about-meta-item">
        <dt>Built</dt>
        <dd>{formatBuiltAt(build.builtAt)}</dd>
      </div>
      <div className="about-meta-item">
        <dt>Status</dt>
        <dd>{SKEW_LABELS[skew]}</dd>
      </div>
    </dl>
  );
}

export function AboutSection() {
  return (
    <>
      <section id="about-app" className="settings-section" aria-labelledby="about-heading">
        <h2 id="about-heading">About Magnet</h2>
        <p className="settings-help">
          Chat with your agents, approve their actions and manage how they reach you.
        </p>
        <BuildDetails />
      </section>
      <UpdateSteps />
    </>
  );
}

function UpdateSteps() {
  return (
    <section id="about-update" className="settings-section" aria-labelledby="about-update-heading">
      <h2 id="about-update-heading">How to update</h2>
      <p className="settings-help">With Docker Compose, from your Magnet checkout:</p>
      <ol className="settings-help">
        <li>Pull the new code, for example with git pull.</li>
        <li>
          Rebuild and restart with <code>{UPDATE_COMMAND}</code>.
        </li>
      </ol>
      <div className="about-update-cmd">
        <CopyButton text={UPDATE_COMMAND} label="Copy update command" />
      </div>
      <p className="settings-help">With Kubernetes, redeploy the new image.</p>
    </section>
  );
}
