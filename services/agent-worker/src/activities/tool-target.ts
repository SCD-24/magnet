/**
 * The display target of a tool.started event: what a first-party call acts on, as one short
 * string. It holds a path, URL, query, pattern, key combination or command, never the content of
 * a file write or the text of a typing action. A command string may itself embed such content, and
 * the masking of secrets in it is best effort.
 */
import type { FirstPartyToolId } from '@magnet/api-contract';
import type { ToolTarget } from '@magnet/runtime-contracts';
import { ELLIPSIS, maskSecrets, maskUrlUserinfo } from './tool-mask.js';

/** Longest path or prefix shown. */
export const PATH_MAX_CHARS = 1024;
/** Longest grep or glob pattern shown; with a path it stays within the contract's value limit. */
export const PATTERN_MAX_CHARS = 1000;
/** Longest command shown. */
export const COMMAND_MAX_CHARS = 120;
/** Longest search query shown. */
export const QUERY_MAX_CHARS = 120;
/** Longest URL shown. */
export const URL_MAX_CHARS = 200;
/** Longest key combination shown. */
export const KEYS_MAX_CHARS = 100;

const TOOL_REF = /^(\w+)@\d+:(\w+)$/;
const DIRECTIONS: ReadonlySet<unknown> = new Set(['up', 'down', 'left', 'right']);
const BUTTONS: ReadonlySet<unknown> = new Set(['1', '2', '3']);
const WEB_PROTOCOLS: ReadonlySet<string> = new Set(['http:', 'https:']);

type Input = Record<string, unknown>;
type Summarizer = (input: Input) => ToolTarget | undefined;

/** Cut text to `max` characters, the last one an ellipsis, without splitting a surrogate pair. */
function cutTo(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = text.slice(0, max - ELLIPSIS.length).replace(/[\uD800-\uDBFF]$/, '');
  return `${head}${ELLIPSIS}`;
}

/** A non-empty string argument. */
function textArg(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/** A target of `kind` showing the named string argument, prepared by `show`. */
function textTarget(
  kind: ToolTarget['kind'],
  field: string,
  show: (text: string) => string,
): Summarizer {
  return (input) => {
    const text = textArg(input[field]);
    return text === undefined ? undefined : { kind, value: show(text) };
  };
}

/** The path in the named argument. */
const pathTarget = (field: string): Summarizer =>
  textTarget('path', field, (path) => cutTo(path, PATH_MAX_CHARS));

/** The pattern of a grep or glob, with the searched path when given. */
const searchTarget: Summarizer = (input) => {
  const pattern = textArg(input.pattern);
  if (pattern === undefined) return undefined;
  const path = textArg(input.path);
  const where = path === undefined ? '' : ` in ${cutTo(path, PATH_MAX_CHARS)}`;
  return { kind: 'query', value: `${cutTo(pattern, PATTERN_MAX_CHARS)}${where}` };
};

/** Screen coordinates as 'x,y', when both are integers. */
function pointOf({ x, y }: Input): string | undefined {
  return Number.isSafeInteger(x) && Number.isSafeInteger(y) ? `${x},${y}` : undefined;
}

/** The point the pointer moves to. */
const moveTarget: Summarizer = (input) => {
  const point = pointOf(input);
  return point === undefined ? undefined : { kind: 'point', value: point };
};

/** The clicked point and button; no target without coordinates. */
const clickTarget: Summarizer = (input) => {
  const point = pointOf(input);
  if (point === undefined) return undefined;
  const button = BUTTONS.has(input.button) ? ` button ${String(input.button)}` : '';
  return { kind: 'point', value: `${point}${button}` };
};

/** Direction, then the amount and position when given. */
const scrollTarget: Summarizer = (input) => {
  if (!DIRECTIONS.has(input.direction)) return undefined;
  const amount = Number.isSafeInteger(input.amount) ? ` ${String(input.amount)}` : '';
  const point = pointOf(input);
  const at = point === undefined ? '' : ` at ${point}`;
  return { kind: 'scroll', value: `${String(input.direction)}${amount}${at}` };
};

/** The length of typed text, never the text. */
const typedTarget: Summarizer = ({ text }) =>
  typeof text === 'string'
    ? { kind: 'text_length', value: `${text.length} characters` }
    : undefined;

/** The shell command, masked before it is cut. */
const commandTarget = textTarget('command', 'command', (command) =>
  cutTo(maskSecrets(command), COMMAND_MAX_CHARS),
);

/** Scheme, host and path of an http(s) URL; query, fragment and userinfo are dropped. */
const urlTarget: Summarizer = ({ url }) => {
  if (typeof url !== 'string' || !URL.canParse(url)) return undefined;
  const { protocol, host, pathname } = new URL(url);
  if (!WEB_PROTOCOLS.has(protocol)) return undefined;
  return { kind: 'url', value: cutTo(`${protocol}//${host}${pathname}`, URL_MAX_CHARS) };
};

/** The search query with URL userinfo masked. */
const queryTarget = textTarget('query', 'query', (query) =>
  cutTo(maskUrlUserinfo(query), QUERY_MAX_CHARS),
);

/** Summarizer per first-party tool id and action; anything absent has no target. */
const SUMMARIZERS: Partial<Record<FirstPartyToolId, Readonly<Record<string, Summarizer>>>> = {
  files: {
    read: pathTarget('path'),
    view: pathTarget('path'),
    write: pathTarget('path'),
    edit: pathTarget('path'),
    delete: pathTarget('path'),
    create: pathTarget('path'),
    list: pathTarget('prefix'),
    grep: searchTarget,
    glob: searchTarget,
  },
  computer: {
    move: moveTarget,
    click: clickTarget,
    scroll: scrollTarget,
    key: textTarget('keys', 'combo', (combo) => cutTo(combo, KEYS_MAX_CHARS)),
    type: typedTarget,
    exec: commandTarget,
    exec_root: commandTarget,
    start_program: commandTarget,
    run_job: commandTarget,
    read_page: urlTarget,
  },
  web_fetch: { fetch: urlTarget },
  resolve_link: { resolve: urlTarget },
  web_search: { search: queryTarget },
};

/** The value of an object's own property, so names such as 'constructor' match nothing. */
function own<T>(record: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

/**
 * The target of one tool call.
 * @param toolRef - pinned tool reference, '<tool_id>@<version>:<action>'.
 * @param input - the model-written tool input.
 * @returns the target, or undefined for other tools and unusable input; never throws.
 */
export function toolTargetOf(toolRef: string, input: unknown): ToolTarget | undefined {
  const [, toolId = '', action = ''] = TOOL_REF.exec(toolRef) ?? [];
  const actions = own<Readonly<Record<string, Summarizer>>>(SUMMARIZERS, toolId);
  const summarize = actions && own(actions, action);
  if (!summarize || typeof input !== 'object' || input === null) return undefined;
  return summarize(input as Input);
}
