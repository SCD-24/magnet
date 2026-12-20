import type { ReactNode } from 'react';
import type { RailTooltipControl } from './RailTooltip';

function SharedFilesItem(props: { onOpen: () => void; tooltip?: RailTooltipControl }) {
  const { onOpen, tooltip } = props;
  return (
    <button
      type="button"
      className="rail-shared-files"
      data-shared-files-trigger=""
      onClick={onOpen}
      {...tooltip?.labelHandlers('shared-files', 'Shared files')}
    >
      <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false">
        <path
          d="M1.5 4.5a1 1 0 0 1 1-1h3.4l1.4 1.5h5.2a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-10a1 1 0 0 1-1-1z"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinejoin="round"
        />
      </svg>
      <span className="rail-shared-files-text">Shared files</span>
    </button>
  );
}

export interface BottomProps {
  onSharedFiles?: () => void;
  footer?: ReactNode;
  tooltip?: RailTooltipControl;
}

export function RailBottom({ onSharedFiles, footer, tooltip }: BottomProps) {
  return (
    <>
      {onSharedFiles && <SharedFilesItem onOpen={onSharedFiles} tooltip={tooltip} />}
      {footer && <div className="rail-footer">{footer}</div>}
    </>
  );
}
