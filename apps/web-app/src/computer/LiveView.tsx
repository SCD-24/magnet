import { useEffect, useRef } from 'react';

/** Props of LiveView. */
export interface LiveViewProps {
  /** The element noVNC draws into (owned by useLiveView). */
  host: HTMLElement;
  /** Accessible name of the view. */
  label?: string;
  /** The agent's handle with its leading @, for the accessible names. */
  handle?: string;
  /** The agent's @handle when it is really known, shown in the chip: a screenshot of the frame says whose desktop it is. */
  owner?: string;
  /** True while this window drives the computer: the frame takes keyboard input. */
  interactive?: boolean;
  /** True while the VNC/RFB handshake is still in progress (before the first live frame). */
  connecting?: boolean;
}

/** Mounts the shared host element into the frame, taking turns with the other view. */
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

/** The chip's words: LIVE (or Connecting…), the agent's handle when known, and who holds the keyboard. */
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

/**
 * Frame that shows the live desktop. It adopts the shared host element, so the inline view and the
 * expanded viewer take turns showing the same connection. Watching, the frame is a view-only image;
 * driving, it is an application that takes the keyboard and says how to leave it.
 * @param props - the host element, the names and whether input is on.
 * @returns the frame.
 */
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
