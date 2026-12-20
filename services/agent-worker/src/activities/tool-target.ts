import type { FirstPartyToolId } from '@magnet/api-contract';
import type { ToolTarget } from '@magnet/runtime-contracts';
import { ELLIPSIS, maskSecrets, maskUrlUserinfo } from './tool-mask.js';

export const PATH_MAX_CHARS = 1024;
export const PATTERN_MAX_CHARS = 1000;
export const COMMAND_MAX_CHARS = 120;
export const QUERY_MAX_CHARS = 120;
export const URL_MAX_CHARS = 200;
export const KEYS_MAX_CHARS = 100;

const TOOL_REF = /^(\w+)@\d+:(\w+)$/;
const DIRECTIONS: ReadonlySet<unknown> = new Set(['up', 'down', 'left', 'right']);
const BUTTONS: ReadonlySet<unknown> = new Set(['1', '2', '3']);
const WEB_PROTOCOLS: ReadonlySet<string> = new Set(['http:', 'https:']);

type Input = Record<string, unknown>;
type Summarizer = (input: Input) => ToolTarget | undefined;

function cutTo(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = text.slice(0, max - ELLIPSIS.length).replace(/[\uD800-\uDBFF]$/, '');
  return `${head}${ELLIPSIS}`;
}

function textArg(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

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

const pathTarget = (field: string): Summarizer =>
  textTarget('path', field, (path) => cutTo(path, PATH_MAX_CHARS));

const movePathTarget: Summarizer = (input) => {
  const from = textArg(input.from);
  const to = textArg(input.to);
  if (from === undefined || to === undefined) return undefined;
  return { kind: 'path', value: cutTo(`${from} -> ${to}`, PATH_MAX_CHARS) };
};

const searchTarget: Summarizer = (input) => {
  const pattern = textArg(input.pattern);
  if (pattern === undefined) return undefined;
  const path = textArg(input.path);
  const where = path === undefined ? '' : ` in ${cutTo(path, PATH_MAX_CHARS)}`;
  return { kind: 'query', value: `${cutTo(pattern, PATTERN_MAX_CHARS)}${where}` };
};

function pointOf({ x, y }: Input): string | undefined {
  return Number.isSafeInteger(x) && Number.isSafeInteger(y) ? `${x},${y}` : undefined;
}

const moveTarget: Summarizer = (input) => {
  const point = pointOf(input);
  return point === undefined ? undefined : { kind: 'point', value: point };
};

const clickTarget: Summarizer = (input) => {
  const point = pointOf(input);
  if (point === undefined) return undefined;
  const button = BUTTONS.has(input.button) ? ` button ${String(input.button)}` : '';
  return { kind: 'point', value: `${point}${button}` };
};

const scrollTarget: Summarizer = (input) => {
  if (!DIRECTIONS.has(input.direction)) return undefined;
  const amount = Number.isSafeInteger(input.amount) ? ` ${String(input.amount)}` : '';
  const point = pointOf(input);
  const at = point === undefined ? '' : ` at ${point}`;
  return { kind: 'scroll', value: `${String(input.direction)}${amount}${at}` };
};

const typedTarget: Summarizer = ({ text }) =>
  typeof text === 'string'
    ? { kind: 'text_length', value: `${text.length} characters` }
    : undefined;

const commandTarget = textTarget('command', 'command', (command) =>
  cutTo(maskSecrets(command), COMMAND_MAX_CHARS),
);

const urlTarget: Summarizer = ({ url }) => {
  if (typeof url !== 'string' || !URL.canParse(url)) return undefined;
  const { protocol, host, pathname } = new URL(url);
  if (!WEB_PROTOCOLS.has(protocol)) return undefined;
  return { kind: 'url', value: cutTo(`${protocol}//${host}${pathname}`, URL_MAX_CHARS) };
};

const queryTarget = textTarget('query', 'query', (query) =>
  cutTo(maskUrlUserinfo(query), QUERY_MAX_CHARS),
);

const SUMMARIZERS: Partial<Record<FirstPartyToolId, Readonly<Record<string, Summarizer>>>> = {
  files: {
    read: pathTarget('path'),
    view: pathTarget('path'),
    write: pathTarget('path'),
    edit: pathTarget('path'),
    delete: pathTarget('path'),
    delete_folder: pathTarget('path'),
    move: movePathTarget,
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

function own<T>(record: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

export function toolTargetOf(toolRef: string, input: unknown): ToolTarget | undefined {
  const [, toolId = '', action = ''] = TOOL_REF.exec(toolRef) ?? [];
  const actions = own<Readonly<Record<string, Summarizer>>>(SUMMARIZERS, toolId);
  const summarize = actions && own(actions, action);
  if (!summarize || typeof input !== 'object' || input === null) return undefined;
  return summarize(input as Input);
}
