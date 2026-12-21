import { useEffect, useRef } from 'react';

export interface LiveViewProps {
  host: HTMLElement;
  label?: string;
  handle?: string;
  owner?: string;
  interactive?: boolean;
  connecting?: boolean;
  describedBy?: string;
}

function useAdopt(host: HTMLElement) {
  const mount = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const target = mount.current;
    target?.appendChild(host);
    return () => {
      if (host.parentElement === target) target?.removeChild(host);
    };
  }, [host]);
  return mount;
}

function frameLabel({ label, handle, interactive }: LiveViewProps): string {
  if (interactive) {
    const owner = handle ? `${handle}'s computer` : 'The computer';
    return `${owner}. You're in control. Press Shift+F12 to leave the remote keyboard.`;
  }
  const name =
    label ?? (handle ? `Live view of ${handle}'s computer` : 'Live view of the computer');
  return `${name} (view only)`;
}

interface ChipProps {
  owner: string | undefined;
  interactive: boolean;
  connecting: boolean;
}

function ChipText({ owner, interactive, connecting }: ChipProps) {
  if (connecting) {
    return owner ? (
      <>
        <span>Connecting ·</span>
        <span className="computer-chip-name">{owner}</span>
      </>
    ) : (
      <>Connecting…</>
    );
  }
  const state = interactive ? "You're in control" : 'View only';
  if (!owner) return <>{'LIVE · ' + state}</>;
  return (
    <>
      <span>LIVE ·</span>
      <span className="computer-chip-name">{owner}</span>
      <span>· {state}</span>
    </>
  );
}

export function LiveView(props: LiveViewProps) {
  const interactive = props.interactive ?? false;
  const connecting = props.connecting ?? false;
  const mount = useAdopt(props.host);
  return (
    <div
      className="computer-frame"
      data-interactive={interactive ? 'true' : 'false'}
      role={interactive ? 'application' : 'img'}
      aria-label={frameLabel({ ...props, interactive })}
      aria-describedby={props.describedBy}
      tabIndex={interactive ? 0 : undefined}
    >
      <div className="computer-frame-mount" ref={mount} />
      <span className="computer-chip" aria-hidden="true">
        <span className="computer-chip-dot" />
        <ChipText owner={props.owner} interactive={interactive} connecting={connecting} />
      </span>
    </div>
  );
}

export function EmptyViewHint({ owner, id }: { owner: string | undefined; id: string }) {
  return (
    <p className="settings-help computer-black-hint" id={id}>
      {`A black view means ${owner ?? 'the agent'} has no window open yet.`}
    </p>
  );
}
