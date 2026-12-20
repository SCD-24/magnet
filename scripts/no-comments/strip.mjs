import {
  helpHeaderEnd,
  isDirective,
  isProvenance,
  isSafetyGroup,
  languageOf,
  pinnedHeaderEnd,
} from './allowlist.mjs';
import {
  scanCss,
  scanDockerfile,
  scanDockerignore,
  scanGo,
  scanHcl,
  scanRust,
  scanShell,
  scanSql,
  scanToml,
  scanTs,
} from './scanners.mjs';

const SAFETY_LINE = /^\/\/\s*SAFETY:/;

function scan(language, text, ext) {
  if (language === 'ts') return scanTs(text, ext);
  if (language === 'rust') return scanRust(text);
  if (language === 'go') return scanGo(text);
  if (language === 'sql') return scanSql(text);
  if (language === 'dockerfile') return scanDockerfile(text);
  if (language === 'dockerignore') return scanDockerignore(text);
  if (language === 'hcl') return scanHcl(text);
  if (language === 'css') return scanCss(text);
  if (language === 'toml') return scanToml(text);
  return scanShell(text);
}

function lineStartOf(text, i) {
  return text.lastIndexOf('\n', i - 1) + 1;
}

function lineEndOf(text, i) {
  const n = text.indexOf('\n', i);
  return n === -1 ? text.length : n;
}

function ownLine(text, comment) {
  return /^[ \t]*$/.test(text.slice(lineStartOf(text, comment.start), comment.start));
}

function adjacent(text, a, b, language) {
  if (a.kind !== 'line' || b.kind !== 'line') return false;
  if (!/^\n[ \t]*$/.test(text.slice(a.end, b.start))) return false;
  if (!ownLine(text, a) || !ownLine(text, b)) return false;
  return !(language === 'rust' && SAFETY_LINE.test(b.text));
}

function groupComments(text, comments, language) {
  const groups = [];
  for (const comment of comments) {
    const last = groups.at(-1);
    if (last && adjacent(text, last.at(-1), comment, language)) last.push(comment);
    else groups.push([comment]);
  }
  return groups;
}

function groupText(group) {
  return group.map((c) => c.text).join('\n');
}

function keepGroup(ctx, group) {
  const first = group[0];
  const joined = groupText(group);
  if (first.start < ctx.helpEnd) return true;
  if (ctx.pinned) return false;
  if (first.start < ctx.firstCode && isProvenance(joined)) return true;
  const after = ctx.text.slice(group.at(-1).end).replace(/^\s*\n/, '');
  return isSafetyGroup(ctx.language, joined, after) && ownLine(ctx.text, first);
}

export function analyse(path, text) {
  const language = languageOf(path);
  if (!language) return null;
  const ext = path.includes('.') ? path.slice(path.lastIndexOf('.')) : '';
  const { comments, firstCode } = scan(language, text, ext);
  const helpEnd = language === 'shell' ? helpHeaderEnd(text) : -1;
  const pinnedEnd = pinnedHeaderEnd(path, text);
  const ctx = { text, language, firstCode, helpEnd, pinned: pinnedEnd >= 0 };
  const stripped = [];
  for (const group of groupComments(text, comments, language)) {
    const keepAll = keepGroup(ctx, group);
    const doomed = group.filter(
      (c) => !keepAll && c.end > pinnedEnd && !isDirective(language, c.text),
    );
    stripped.push(...doomed);
  }
  return { language, comments, stripped };
}

function lineOf(text, index) {
  let line = 1;
  for (let i = text.indexOf('\n'); i !== -1 && i < index; i = text.indexOf('\n', i + 1)) line++;
  return line;
}

export function violations(path, text) {
  const result = analyse(path, text);
  if (!result) return [];
  return result.stripped.map((c) => ({ line: lineOf(text, c.start), text: c.text.split('\n')[0] }));
}

function removalRange(text, comment) {
  const start = comment.jsxBraces?.start ?? comment.start;
  const end = comment.jsxBraces?.end ?? comment.end;
  return { start, end, jsx: Boolean(comment.jsxBraces) };
}

function mergeRanges(ranges) {
  const sorted = [...ranges].sort((a, b) => a.start - b.start);
  const merged = [];
  for (const r of sorted) {
    const last = merged.at(-1);
    if (last && r.start <= last.end) {
      last.end = Math.max(last.end, r.end);
      last.jsx = last.jsx && r.jsx;
    } else merged.push({ ...r });
  }
  return merged;
}

function protectedJsx(comments, stripped) {
  const doomed = new Set(stripped);
  const blocked = new Set();
  for (const c of comments) {
    if (c.jsxBraces && !doomed.has(c)) blocked.add(c.jsxBraces.start);
  }
  return blocked;
}

function cutKeepingBreak(text, range, before) {
  let from = range.start;
  let to = range.end;
  while (from > 0 && /[ \t]/.test(text[from - 1])) from--;
  while (/[ \t]/.test(text[to] ?? '')) to++;
  return { from, to, insert: /^[ \t]*$/.test(before) ? '' : '\n' };
}

const LINE_BREAKS = { ts: /[\n\r\u2028\u2029]/, go: /\n/ };

function cutRange(text, range, lineBreak) {
  const ls = lineStartOf(text, range.start);
  const le = lineEndOf(text, range.end);
  const before = text.slice(ls, range.start);
  const after = text.slice(range.end, le);
  if (/^[ \t]*$/.test(before) && /^[ \t\r]*$/.test(after)) {
    let from = ls;
    let to = Math.min(le + 1, text.length);
    const prevBlank = from === 0 || text[from - 2] === '\n' || (from === 1 && text[0] === '\n');
    if (prevBlank && text[to] === '\n') to++;
    return { from, to, insert: '' };
  }
  let from = range.start;
  let to = range.end;
  if (/^[ \t\r]*$/.test(after)) {
    while (from > 0 && /[ \t]/.test(text[from - 1])) from--;
    return { from, to, insert: '' };
  }
  if (lineBreak?.test(text.slice(range.start, range.end))) {
    return cutKeepingBreak(text, range, before);
  }
  const spaceBefore = /\s/.test(text[from - 1] ?? ' ');
  if (spaceBefore) while (/[ \t]/.test(text[to] ?? '')) to++;
  const emptyBraces = text[from - 1] === '{' && text[to] === '}';
  const needsSpace = !spaceBefore && !emptyBraces && !range.jsx && !/\s/.test(text[to] ?? ' ');
  return { from, to, insert: needsSpace ? ' ' : '' };
}

export function strip(path, text) {
  const result = analyse(path, text);
  if (!result || result.stripped.length === 0) return text;
  const blocked = protectedJsx(result.comments, result.stripped);
  const ranges = result.stripped.map((c) => {
    const r = removalRange(text, c);
    return c.jsxBraces && blocked.has(c.jsxBraces.start)
      ? { start: c.start, end: c.end, jsx: false }
      : r;
  });
  const lineBreak = LINE_BREAKS[result.language];
  let out = text;
  for (const range of mergeRanges(ranges).reverse()) {
    const cut = cutRange(out, range, lineBreak);
    out = out.slice(0, cut.from) + cut.insert + out.slice(cut.to);
  }
  return out;
}
