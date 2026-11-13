import { useState } from 'react';
import { Markdown } from '../chat/Markdown';
import type { ReadyView } from './useFileView';

const NO_PREVIEW = 'No preview for this file type';
const TOO_LARGE = 'Too large to preview';
const NO_PDF = "Your browser can't show this PDF here.";

/** Download button naming the file, for the places a preview is missing. */
export function DownloadButton({ name, onDownload }: { name: string; onDownload: () => void }) {
  return (
    <button type="button" className="button" aria-label={`Download ${name}`} onClick={onDownload}>
      Download
    </button>
  );
}

/**
 * No preview, only Download: for unknown types, text that is not UTF-8 and files over the limit.
 * @param props - why there is no preview, the file name and the download action.
 * @returns the note and the button.
 */
export function NoPreview(props: { tooLarge?: boolean; name: string; onDownload: () => void }) {
  return (
    <div className="file-view-none">
      <p>{props.tooLarge ? TOO_LARGE : NO_PREVIEW}</p>
      <DownloadButton name={props.name} onDownload={props.onDownload} />
    </div>
  );
}

/** Text in a scrollable monospace block; never parsed as HTML. */
function TextBlock({ name, text }: { name: string; text: string }) {
  return (
    // A scrollable region must be reachable by keyboard.
    // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
    <pre className="file-view-text" role="region" aria-label={`Contents of ${name}`} tabIndex={0}>
      {text}
    </pre>
  );
}

/** Rendered markdown with a Rendered/Source toggle. */
function MarkdownPreview({ name, text }: { name: string; text: string }) {
  const [source, setSource] = useState(false);
  return (
    <>
      <div className="file-view-toggle" role="group" aria-label="Markdown view">
        {[false, true].map((showSource) => (
          <button
            key={String(showSource)}
            type="button"
            className="button button-sm"
            aria-pressed={source === showSource}
            onClick={() => setSource(showSource)}
          >
            {showSource ? 'Source' : 'Rendered'}
          </button>
        ))}
      </div>
      {source ? <TextBlock name={name} text={text} /> : <RenderedMarkdown text={text} />}
    </>
  );
}

function RenderedMarkdown({ text }: { text: string }) {
  return (
    <div className="file-view-markdown">
      <Markdown text={text} />
    </div>
  );
}

/** A PDF in the browser's own viewer; browsers without one show the Download fallback. */
function PdfPreview(props: { url: string; name: string; onDownload: () => void }) {
  return (
    <object
      className="file-view-pdf"
      data={props.url}
      type="application/pdf"
      aria-label={props.name}
      data-testid="file-pdf"
    >
      <div className="file-view-none">
        <p>{NO_PDF}</p>
        <DownloadButton name={props.name} onDownload={props.onDownload} />
      </div>
    </object>
  );
}

/** Props of FilePreview. */
export interface FilePreviewProps {
  view: ReadyView;
  name: string;
  onDownload: () => void;
}

/**
 * The file's contents by type: text, rendered markdown, an image, a PDF, or no preview.
 * @param props - the loaded file, its name and the download action.
 * @returns the preview.
 */
export function FilePreview({ view, name, onDownload }: FilePreviewProps) {
  const { kind, text = '', url = '' } = view;
  if (kind === 'text') return <TextBlock name={name} text={text} />;
  if (kind === 'markdown') return <MarkdownPreview name={name} text={text} />;
  if (kind === 'image') return <img className="file-view-image" src={url} alt={name} />;
  if (kind === 'pdf') return <PdfPreview url={url} name={name} onDownload={onDownload} />;
  return <NoPreview name={name} onDownload={onDownload} />;
}
