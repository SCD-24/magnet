import type { MouseEvent, ReactNode } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { parseAgentHref } from '../agentOpener';
import { parseSettingsHref } from '../settingsLink';
import type { SettingsTarget } from '../settingsLink';
import { useSettingsOpener } from '../settingsOpener';
import { AgentPill } from './AgentPill';
import { ATTACH_HREF, AttachInline } from './AttachInline';
import { CodeBlock } from './CodeBlock';
import { SHARED_SRC_PREFIX, SharedImage } from './SharedImage';

/** Props of Markdown. */
export interface MarkdownProps {
  /** An agent reply's markdown source. */
  text: string;
}

const ALLOWED_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);

/** Parses an absolute URL whose scheme is http, https or mailto; anything else is undefined. */
function safeUrl(value: string | undefined): URL | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return ALLOWED_PROTOCOLS.has(url.protocol) ? url : undefined;
  } catch {
    return undefined;
  }
}

/** Empty string drops the URL: the link or image then renders as its plain text. */
function urlTransform(value: string, key: string, node: { tagName?: string }): string {
  const sharedImage =
    key === 'src' && node.tagName === 'img' && value.startsWith(SHARED_SRC_PREFIX);
  return sharedImage ||
    safeUrl(value) ||
    parseSettingsHref(value) ||
    (key === 'href' && (value === ATTACH_HREF || parseAgentHref(value)))
    ? value
    : '';
}

interface MdNode {
  type: string;
  value?: string;
  children?: MdNode[];
}

const BLOCK_PARENTS = new Set(['root', 'blockquote', 'listItem']);

function htmlToText(node: MdNode): void {
  if (!node.children) return;
  node.children = node.children.map((child) => {
    if (child.type !== 'html') {
      htmlToText(child);
      return child;
    }
    const text: MdNode = { type: 'text', value: child.value };
    return BLOCK_PARENTS.has(node.type) ? { type: 'paragraph', children: [text] } : text;
  });
}

/** Raw HTML is never an element: it is shown as the literal text the model wrote. */
function remarkHtmlAsText() {
  return (tree: MdNode) => htmlToText(tree);
}

const NEW_TAB = <span className="visually-hidden"> (opens in a new tab)</span>;

function ExternalLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer nofollow">
      {children}
      {NEW_TAB}
    </a>
  );
}

/** A link to this app's Settings: opens the in-app Settings at the row on a plain click. */
function SettingsLink({
  href,
  target,
  children,
}: {
  href: string;
  target: SettingsTarget;
  children: ReactNode;
}) {
  const open = useSettingsOpener();
  const onClick = (event: MouseEvent<HTMLAnchorElement>): void => {
    const plain = !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
    if (!open || !plain || event.button !== 0) return;
    event.preventDefault();
    open(target);
  };
  return (
    <a href={href} onClick={onClick}>
      {children}
    </a>
  );
}

interface HastNode {
  type: string;
  value?: string;
  tagName?: string;
  properties?: { className?: unknown };
  children?: HastNode[];
}

function textOf(node: HastNode): string {
  if (node.type === 'text') return node.value ?? '';
  return (node.children ?? []).map(textOf).join('');
}

/** Language from the fence info string (react-markdown puts it in a language-x class). */
function languageOf(code: HastNode | undefined): string | undefined {
  const classes = code?.properties?.className;
  if (!Array.isArray(classes)) return undefined;
  const match = classes.find((name) => typeof name === 'string' && name.startsWith('language-'));
  return typeof match === 'string' ? match.slice('language-'.length) || undefined : undefined;
}

function heading(tag: 'h3' | 'h4' | 'h5' | 'h6') {
  const Tag = tag;
  return function Heading({ children }: { children?: ReactNode }) {
    return <Tag className="md-heading">{children}</Tag>;
  };
}

const components: Components = {
  // Page h1/h2 are app chrome: markdown # ## ### become h3 h4 h5 and deeper ones h6.
  h1: heading('h3'),
  h2: heading('h4'),
  h3: heading('h5'),
  h4: heading('h6'),
  h5: heading('h6'),
  h6: heading('h6'),
  a({ href, children }) {
    if (!href) return <>{children}</>;
    // The pill shows the current handle, never the link text the agent wrote.
    if (href === ATTACH_HREF) return <AttachInline>{children}</AttachInline>;
    const agentId = parseAgentHref(href);
    if (agentId) return <AgentPill agentId={agentId} />;
    const target = parseSettingsHref(href);
    if (target)
      return (
        <SettingsLink href={href} target={target}>
          {children}
        </SettingsLink>
      );
    return <ExternalLink href={href}>{children}</ExternalLink>;
  },
  // Images are never loaded (tracking pixels, data exfiltration): a link to the URL instead.
  // The one exception is the user's own /shared/<path> file, loaded via the authenticated API.
  img({ src, alt }) {
    if (typeof src === 'string' && src.startsWith(SHARED_SRC_PREFIX))
      return <SharedImage src={src} alt={alt} />;
    const url = safeUrl(typeof src === 'string' ? src : undefined);
    const name = alt || url?.host || '';
    if (!url) return <>{`Image: ${name || 'unavailable'}`}</>;
    return <ExternalLink href={url.href}>{`Image: ${name || url.href}`}</ExternalLink>;
  },
  pre({ node }) {
    const code = (node as HastNode | undefined)?.children?.find(
      (child) => child.tagName === 'code',
    );
    const text = code ? textOf(code) : '';
    return <CodeBlock code={text.replace(/\n$/, '')} language={languageOf(code)} />;
  },
  code({ children }) {
    return <code className="turn-code-inline">{children}</code>;
  },
  table({ children }) {
    return (
      // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
      <div className="md-table" role="region" aria-label="Table" tabIndex={0}>
        <table>{children}</table>
      </div>
    );
  },
  input({ type, checked }) {
    if (type !== 'checkbox') return null;
    return (
      <>
        <input type="checkbox" checked={Boolean(checked)} disabled aria-hidden="true" />
        <span className="visually-hidden">{checked ? 'Done: ' : 'Not done: '}</span>
      </>
    );
  },
};

/**
 * Renders an agent reply's markdown as safe React elements: no raw HTML, only
 * http/https/mailto links (opening in a new tab), and images shown as links, never loaded
 * (except the user's own `/shared/<path>` files).
 * @param props - the markdown source.
 * @returns the rendered reply.
 */
export function Markdown({ text }: MarkdownProps) {
  return (
    <div className="md">
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkHtmlAsText]}
        components={components}
        urlTransform={urlTransform}
        skipHtml
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}
