import ts from 'typescript';

const IDENT = /[A-Za-z0-9_]/;
const WS = /\s/;

function lineEnd(text, i) {
  const n = text.indexOf('\n', i);
  return n === -1 ? text.length : n;
}

function tsLineEnd(text, i) {
  for (let j = i; j < text.length; j++) {
    const c = text[j];
    if (c === '\n' || c === '\u2028' || c === '\u2029') return j;
    if (c === '\r' && text[j + 1] !== '\n') return j;
  }
  return text.length;
}

function make(kind, start, end, text) {
  return { kind, start, end, text: text.slice(start, end) };
}

function skipQuoted(text, i, quote, escapes) {
  let j = i;
  while (j < text.length) {
    if (escapes && text[j] === '\\') j += 2;
    else if (text[j] === quote) {
      if (!escapes && text[j + 1] === quote) j += 2;
      else return j + 1;
    } else j++;
  }
  return text.length;
}

function skipBlock(text, i, nested) {
  let depth = 1;
  let j = i + 2;
  while (j < text.length && depth > 0) {
    if (nested && text.startsWith('/*', j)) {
      depth++;
      j += 2;
    } else if (text.startsWith('*/', j)) {
      depth--;
      j += 2;
    } else j++;
  }
  return j;
}

function skipRawString(text, i, hashes) {
  const close = `"${'#'.repeat(hashes)}`;
  const at = text.indexOf(close, i);
  return at === -1 ? text.length : at + close.length;
}

function skipRustChar(text, i) {
  if (text[i + 1] === '\\') return skipQuoted(text, i + 3, "'", true);
  const cp = String.fromCodePoint(text.codePointAt(i + 1));
  if (text[i + 1 + cp.length] === "'") return i + 2 + cp.length;
  return i + 1;
}

const RUST_RAW = /^(?:b|c)?r(#*)"/;

function rustLiteralEnd(text, i) {
  const c = text[i];
  if (c === '"') return skipQuoted(text, i + 1, '"', true);
  if (c === "'") return skipRustChar(text, i);
  if ((c === 'r' || c === 'b' || c === 'c') && !IDENT.test(text[i - 1] ?? ' ')) {
    const raw = RUST_RAW.exec(text.slice(i, i + 40));
    if (raw) return skipRawString(text, i + raw[0].length, raw[1].length);
  }
  return -1;
}

function scanSlashLanguage(text, literalEnd, nested) {
  const comments = [];
  let firstCode = -1;
  let i = 0;
  while (i < text.length) {
    const two = text.slice(i, i + 2);
    if (two === '//') {
      const end = lineEnd(text, i);
      comments.push(make('line', i, end, text));
      i = end;
    } else if (two === '/*') {
      const end = skipBlock(text, i, nested);
      comments.push(make('block', i, end, text));
      i = end;
    } else {
      if (firstCode === -1 && !WS.test(text[i])) firstCode = i;
      const end = literalEnd(text, i);
      i = end === -1 ? i + 1 : end;
    }
  }
  return { comments, firstCode: firstCode === -1 ? text.length : firstCode };
}

export function scanRust(text) {
  return scanSlashLanguage(text, rustLiteralEnd, true);
}

function goLiteralEnd(text, i) {
  const c = text[i];
  if (c === '"') return skipQuoted(text, i + 1, '"', true);
  if (c === "'") return skipQuoted(text, i + 1, "'", true);
  if (c === '`') return skipQuoted(text, i + 1, '`', false);
  return -1;
}

export function scanGo(text) {
  return scanSlashLanguage(text, goLiteralEnd, false);
}

const DOLLAR_TAG = /^\$([A-Za-z_\u0080-\uffff][A-Za-z0-9_\u0080-\uffff]*)?\$/;

const CODE_BODY_OPENER = /(?:\bAS|\bDO(?:\s+LANGUAGE\s+[A-Za-z_]\w*)?)\s*$/i;
const CODE_LANGUAGES = new Set(['plpgsql', 'sql']);
const LANGUAGE_BEFORE = /\bLANGUAGE\s+([A-Za-z_]\w*)(?![\s\S]*\bLANGUAGE\b)/i;
const LANGUAGE_AFTER = /^\s*LANGUAGE\s+([A-Za-z_]\w*)/i;

function bodyLanguage(text, tagStart, bodyEnd) {
  const before = text.slice(Math.max(0, tagStart - 400), tagStart);
  const statement = before.slice(before.lastIndexOf(';') + 1);
  const opener = before.match(/\bDO\s+LANGUAGE\s+([A-Za-z_]\w*)\s*$/i);
  if (opener) return opener[1].toLowerCase();
  if (/\bDO\s*$/i.test(before)) return 'plpgsql';
  const named =
    LANGUAGE_BEFORE.exec(statement) ?? LANGUAGE_AFTER.exec(text.slice(bodyEnd, bodyEnd + 80));
  return named ? named[1].toLowerCase() : null;
}

function isCodeBody(text, tagStart, bodyEnd) {
  const before = text.slice(Math.max(0, tagStart - 80), tagStart);
  if (!CODE_BODY_OPENER.test(before)) return false;
  return CODE_LANGUAGES.has(bodyLanguage(text, tagStart, bodyEnd));
}

function sqlLiteralEnd(text, i, bodies) {
  const c = text[i];
  if (c === "'") {
    const prev = text[i - 1] ?? ' ';
    const escaped = (prev === 'E' || prev === 'e') && !IDENT.test(text[i - 2] ?? ' ');
    return skipSqlString(text, i + 1, escaped);
  }
  if (c === '"') return skipQuoted(text, i + 1, '"', false);
  if (c === '$' && !IDENT.test(text[i - 1] ?? ' ')) {
    const tag = DOLLAR_TAG.exec(text.slice(i, i + 80));
    if (!tag) return -1;
    const bodyStart = i + tag[0].length;
    const close = text.indexOf(tag[0], bodyStart);
    if (close === -1) return text.length;
    if (isCodeBody(text, i, close + tag[0].length)) bodies.push({ start: bodyStart, end: close });
    return close + tag[0].length;
  }
  return -1;
}

function skipSqlString(text, i, backslashEscapes) {
  let j = i;
  while (j < text.length) {
    if (backslashEscapes && text[j] === '\\') j += 2;
    else if (text[j] === "'") {
      if (text[j + 1] === "'") j += 2;
      else return j + 1;
    } else j++;
  }
  return text.length;
}

export function scanSql(text) {
  const comments = [];
  let firstCode = -1;
  let i = 0;
  while (i < text.length) {
    if (text.startsWith('--', i)) {
      const end = lineEnd(text, i);
      comments.push(make('line', i, end, text));
      i = end;
    } else if (text.startsWith('/*', i)) {
      const end = skipBlock(text, i, true);
      comments.push(make('block', i, end, text));
      i = end;
    } else {
      if (firstCode === -1 && !WS.test(text[i])) firstCode = i;
      const bodies = [];
      const end = sqlLiteralEnd(text, i, bodies);
      for (const body of bodies) {
        for (const inner of scanSql(text.slice(body.start, body.end)).comments) {
          comments.push({
            ...inner,
            start: inner.start + body.start,
            end: inner.end + body.start,
          });
        }
      }
      i = end === -1 ? i + 1 : end;
    }
  }
  return { comments, firstCode: firstCode === -1 ? text.length : firstCode };
}

const HEREDOC = /^<<(-?)[ \t]*(?:'([^']*)'|"([^"]*)"|\\?([A-Za-z_][A-Za-z0-9_]*))/;
const SPECIAL_PARAM = /[#?!@*$\-0-9]/;

class ShellScanner {
  constructor(text) {
    this.text = text;
    this.comments = [];
    this.heredocs = [];
    this.firstCode = -1;
  }

  skipHeredocBodies(from) {
    let i = from;
    for (const { word, dash } of this.heredocs) {
      while (i < this.text.length) {
        const end = lineEnd(this.text, i);
        const line = this.text.slice(i, end);
        i = Math.min(end + 1, this.text.length);
        if ((dash ? line.replace(/^\t+/, '') : line) === word) break;
      }
    }
    this.heredocs = [];
    return i;
  }

  skipDouble(from) {
    let i = from;
    while (i < this.text.length) {
      const c = this.text[i];
      if (c === '\\') i += 2;
      else if (c === '"') return i + 1;
      else if (c === '$') i = this.dollar(i);
      else if (c === '`') i = this.backtick(i);
      else i++;
    }
    return i;
  }

  backtick(from) {
    let i = from + 1;
    while (i < this.text.length && this.text[i] !== '`') i += this.text[i] === '\\' ? 2 : 1;
    return i + 1;
  }

  braceParam(from) {
    let i = from + 2;
    let depth = 1;
    while (i < this.text.length && depth > 0) {
      const c = this.text[i];
      if (c === '\\') i += 2;
      else if (c === "'") i = skipQuoted(this.text, i + 1, "'", false);
      else if (c === '"') i = this.skipDouble(i + 1);
      else if (c === '$') i = this.dollar(i);
      else {
        if (c === '{') depth++;
        if (c === '}') depth--;
        i++;
      }
    }
    return i;
  }

  dollar(from) {
    const next = this.text[from + 1];
    if (this.text.startsWith('$((', from)) return this.arithmetic(from);
    if (next === '(') return this.command(from + 2);
    if (next === '{') return this.braceParam(from);
    if (next === "'") return skipQuoted(this.text, from + 2, "'", true);
    if (next !== undefined && SPECIAL_PARAM.test(next)) return from + 2;
    return from + 1;
  }

  arithmetic(from) {
    let i = from + 3;
    let depth = 2;
    while (i < this.text.length && depth > 0) {
      if (this.text[i] === '(') depth++;
      if (this.text[i] === ')') depth--;
      i++;
    }
    return i;
  }

  command(from, inSubshell = true) {
    const text = this.text;
    let i = from;
    let depth = 1;
    let wordStart = true;
    while (i < text.length) {
      const c = text[i];
      if (c === '\\') {
        i += 2;
        wordStart = false;
      } else if (c === "'") {
        i = skipQuoted(text, i + 1, "'", false);
        wordStart = false;
      } else if (c === '"') {
        i = this.skipDouble(i + 1);
        wordStart = false;
      } else if (c === '`') {
        i = this.backtick(i);
        wordStart = false;
      } else if (c === '$') {
        i = this.dollar(i);
        wordStart = false;
      } else if (c === '#' && wordStart) {
        const end = lineEnd(text, i);
        this.comments.push(make('line', i, end, text));
        i = end;
      } else if (c === '\n') {
        i = this.heredocs.length > 0 ? this.skipHeredocBodies(i + 1) : i + 1;
        wordStart = true;
      } else if (c === '(' && text[i + 1] === '(' && wordStart) {
        if (this.firstCode === -1 && !inSubshell) this.firstCode = i;
        i = this.arithmetic(i - 1);
        wordStart = false;
      } else if (c === '(' && /[<>=]/.test(text[i - 1] ?? '')) {
        if (this.firstCode === -1 && !inSubshell) this.firstCode = i;
        i = this.command(i + 1);
        wordStart = false;
      } else if (
        c === '<' &&
        text.startsWith('<<', i) &&
        text[i + 2] !== '<' &&
        text[i - 1] !== '<'
      ) {
        i = this.heredocStart(i);
        wordStart = true;
      } else {
        if (this.firstCode === -1 && !inSubshell && !WS.test(c)) this.firstCode = i;
        if (c === '(') depth++;
        if (c === ')' && inSubshell && --depth === 0) return i + 1;
        wordStart = /[\s;&|()<>]/.test(c);
        i++;
      }
    }
    return i;
  }

  heredocStart(i) {
    const m = HEREDOC.exec(this.text.slice(i, i + 200));
    if (!m) return i + 2;
    this.heredocs.push({ dash: m[1] === '-', word: m[2] ?? m[3] ?? m[4] });
    return i + m[0].length;
  }
}

export function scanShell(text) {
  const scanner = new ShellScanner(text);
  scanner.command(0, false);
  const firstLineIsShebang = text.startsWith('#!');
  const firstCode = scanner.firstCode === -1 ? text.length : scanner.firstCode;
  const comments = scanner.comments;
  if (firstLineIsShebang && comments[0]?.start === 0) comments.shift();
  return { comments, firstCode };
}

const DOCKER_DIRECTIVE = /^#\s*(syntax|escape|check)\s*=\s*(\S*)/i;
const DOCKER_HEREDOC = /<<(-?)(?:"([^"\n]+)"|'([^'\n]+)'|([A-Za-z_][A-Za-z0-9_]*))/g;
const DOCKER_HEREDOC_INSTRUCTION = /^(?:RUN|COPY|ADD)\s/i;

function dockerHeredocs(logical) {
  if (!DOCKER_HEREDOC_INSTRUCTION.test(logical.trimStart())) return [];
  return [...logical.matchAll(DOCKER_HEREDOC)].map((m) => ({
    dash: m[1] === '-',
    word: m[2] ?? m[3] ?? m[4],
  }));
}

function endsHeredoc(line, heredoc) {
  const bare = line.replace(/\r$/, '');
  return (heredoc.dash ? bare.replace(/^\t+/, '') : bare) === heredoc.word;
}

export function scanDockerfile(text) {
  const comments = [];
  let firstCode = -1;
  let directives = true;
  let escape = '\\';
  let logical = '';
  let heredocs = [];
  let i = 0;
  while (i < text.length) {
    const end = lineEnd(text, i);
    const line = text.slice(i, end);
    const trimmed = line.trimStart();
    const at = i + (line.length - trimmed.length);
    i = end + 1;
    if (heredocs.length > 0) {
      if (endsHeredoc(line, heredocs[0])) heredocs.shift();
    } else if (trimmed.startsWith('#')) {
      const directive = directives ? DOCKER_DIRECTIVE.exec(trimmed) : null;
      if (directive) {
        if (directive[1].toLowerCase() === 'escape' && directive[2]) escape = directive[2];
      } else {
        directives = false;
        comments.push(make('line', at, end, text));
      }
    } else if (trimmed.trim() === '') {
      directives = false;
    } else {
      directives = false;
      if (firstCode === -1) firstCode = at;
      logical += `${line}\n`;
      if (!line.replace(/\s+$/, '').endsWith(escape)) {
        heredocs = dockerHeredocs(logical);
        logical = '';
      }
    }
  }
  return { comments, firstCode: firstCode === -1 ? text.length : firstCode };
}

export function scanDockerignore(text) {
  const comments = [];
  let firstCode = -1;
  let i = 0;
  while (i < text.length) {
    const end = lineEnd(text, i);
    const trimmed = text.slice(i, end).trimStart();
    const at = end - trimmed.length;
    if (trimmed.startsWith('#')) comments.push(make('line', at, end, text));
    else if (trimmed.trim() !== '' && firstCode === -1) firstCode = at;
    i = end + 1;
  }
  return { comments, firstCode: firstCode === -1 ? text.length : firstCode };
}

const HCL_HEREDOC = /^<<-?([A-Za-z_][A-Za-z0-9_-]*)[ \t]*\r?\n/;

function skipHclTemplate(text, i) {
  let depth = 1;
  let j = i;
  while (j < text.length && depth > 0) {
    if (text[j] === '"') j = skipHclString(text, j + 1);
    else if (text[j] === '{') {
      depth++;
      j++;
    } else if (text[j] === '}') {
      depth--;
      j++;
    } else j++;
  }
  return j;
}

function skipHclString(text, i) {
  let j = i;
  while (j < text.length) {
    if (text[j] === '\\') j += 2;
    else if (text[j] === '"') return j + 1;
    else if ((text[j] === '$' || text[j] === '%') && text[j + 1] === '{') {
      if (text[j - 1] === text[j]) j += 2;
      else j = skipHclTemplate(text, j + 2);
    } else j++;
  }
  return text.length;
}

function skipHclHeredoc(text, i, heredoc) {
  let j = i + heredoc[0].length;
  while (j < text.length) {
    const end = lineEnd(text, j);
    const line = text.slice(j, end).replace(/\r$/, '');
    j = end + 1;
    if (line.trimStart() === heredoc[1]) return Math.min(j, text.length);
  }
  return text.length;
}

function hclLiteralEnd(text, i) {
  if (text[i] === '"') return skipHclString(text, i + 1);
  if (text[i] !== '<' || text[i + 1] !== '<') return -1;
  const heredoc = HCL_HEREDOC.exec(text.slice(i, i + 80));
  return heredoc ? skipHclHeredoc(text, i, heredoc) : -1;
}

export function scanHcl(text) {
  const comments = [];
  let firstCode = -1;
  let i = 0;
  while (i < text.length) {
    if (text[i] === '#' || text.startsWith('//', i)) {
      const end = lineEnd(text, i);
      comments.push(make('line', i, end, text));
      i = end;
    } else if (text.startsWith('/*', i)) {
      const end = skipBlock(text, i, false);
      comments.push(make('block', i, end, text));
      i = end;
    } else {
      if (firstCode === -1 && !WS.test(text[i])) firstCode = i;
      const end = hclLiteralEnd(text, i);
      i = end === -1 ? i + 1 : end;
    }
  }
  return { comments, firstCode: firstCode === -1 ? text.length : firstCode };
}

function skipCssUrl(text, i) {
  const open = /^url\([ \t\r\n]*(?!["'])/i.exec(text.slice(i, i + 40));
  if (!open) return -1;
  const close = text.indexOf(')', i + open[0].length);
  return close === -1 ? text.length : close + 1;
}

function cssLiteralEnd(text, i) {
  const c = text[i];
  if (c === '"' || c === "'") return skipQuoted(text, i + 1, c, true);
  if ((c === 'u' || c === 'U') && !IDENT.test(text[i - 1] ?? ' ')) return skipCssUrl(text, i);
  return -1;
}

export function scanCss(text) {
  const comments = [];
  let firstCode = -1;
  let i = 0;
  while (i < text.length) {
    if (text.startsWith('/*', i)) {
      const end = skipBlock(text, i, false);
      comments.push(make('block', i, end, text));
      i = end;
    } else {
      if (firstCode === -1 && !WS.test(text[i])) firstCode = i;
      const end = cssLiteralEnd(text, i);
      i = end === -1 ? i + 1 : end;
    }
  }
  return { comments, firstCode: firstCode === -1 ? text.length : firstCode };
}

function skipTomlMultiline(text, i, quote) {
  const close = quote.repeat(3);
  let j = i + 3;
  while (j < text.length) {
    if (quote === '"' && text[j] === '\\') j += 2;
    else if (text.startsWith(close, j)) {
      let end = j + 3;
      while (text[end] === quote && end < j + 5) end++;
      return end;
    } else j++;
  }
  return text.length;
}

function skipTomlString(text, i, quote) {
  let j = i + 1;
  while (j < text.length && text[j] !== '\n') {
    if (quote === '"' && text[j] === '\\') j += 2;
    else if (text[j] === quote) return j + 1;
    else j++;
  }
  return j;
}

function tomlLiteralEnd(text, i) {
  const c = text[i];
  if (c !== '"' && c !== "'") return -1;
  if (text.startsWith(c.repeat(3), i)) return skipTomlMultiline(text, i, c);
  return skipTomlString(text, i, c);
}

export function scanToml(text) {
  const comments = [];
  let firstCode = -1;
  let i = 0;
  while (i < text.length) {
    if (text[i] === '#') {
      const end = lineEnd(text, i);
      comments.push(make('line', i, end, text));
      i = end;
    } else {
      if (firstCode === -1 && !WS.test(text[i])) firstCode = i;
      const end = tomlLiteralEnd(text, i);
      i = end === -1 ? i + 1 : end;
    }
  }
  return { comments, firstCode: firstCode === -1 ? text.length : firstCode };
}

const SCRIPT_KINDS = {
  '.ts': ts.ScriptKind.TS,
  '.mts': ts.ScriptKind.TS,
  '.cts': ts.ScriptKind.TS,
  '.tsx': ts.ScriptKind.TSX,
  '.js': ts.ScriptKind.JSX,
  '.mjs': ts.ScriptKind.JS,
  '.cjs': ts.ScriptKind.JS,
};

function isJsDocNode(node) {
  return node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode;
}

function isJsxText(node) {
  return node.kind === ts.SyntaxKind.JsxText;
}

export function tsLeaves(sourceFile) {
  const leaves = [];
  const visit = (node) => {
    if (isJsDocNode(node)) return;
    const children = node.getChildren(sourceFile);
    if (children.length === 0 || isJsxText(node)) leaves.push(node);
    else children.forEach(visit);
  };
  visit(sourceFile);
  return leaves;
}

function triviaComments(text, from, to) {
  const comments = [];
  let i = from;
  if (from === 0 && text.startsWith('#!')) i = lineEnd(text, 0);
  while (i < to) {
    if (text.startsWith('//', i)) {
      const end = Math.min(tsLineEnd(text, i), to);
      comments.push(make('line', i, end, text));
      i = end;
    } else if (text.startsWith('/*', i)) {
      const end = Math.min(skipBlock(text, i, false), to);
      comments.push(make('block', i, end, text));
      i = end;
    } else i++;
  }
  return comments;
}

function isJsxContainer(node) {
  return node?.kind === ts.SyntaxKind.JsxElement || node?.kind === ts.SyntaxKind.JsxFragment;
}

function isLayoutOnlyText(node) {
  return /^\s*$/.test(node.text) && node.text.includes('\n');
}

function hasMeaningfulTextNeighbour(parent) {
  const siblings = parent.parent.children;
  const at = siblings.indexOf(parent);
  return [siblings[at - 1], siblings[at + 1]].some(
    (n) => n && isJsxText(n) && !isLayoutOnlyText(n),
  );
}

function emptyJsxBraces(leaf, sourceFile) {
  const parent = leaf.parent;
  if (leaf.kind !== ts.SyntaxKind.CloseBraceToken || parent?.kind !== ts.SyntaxKind.JsxExpression) {
    return null;
  }
  if (parent.expression || !isJsxContainer(parent.parent)) return null;
  if (hasMeaningfulTextNeighbour(parent)) return null;
  return { start: parent.getStart(sourceFile), end: parent.end };
}

export function parseTs(text, ext) {
  const kind = SCRIPT_KINDS[ext] ?? ts.ScriptKind.TS;
  return ts.createSourceFile(`file${ext}`, text, ts.ScriptTarget.Latest, true, kind);
}

export function scanTs(text, ext) {
  const sourceFile = parseTs(text, ext);
  const byStart = new Map();
  let firstCode = -1;
  for (const leaf of tsLeaves(sourceFile)) {
    if (isJsxText(leaf)) continue;
    const start = leaf.getStart(sourceFile);
    const emptyJsx = emptyJsxBraces(leaf, sourceFile);
    for (const c of triviaComments(text, leaf.pos, start)) {
      byStart.set(c.start, emptyJsx ? { ...c, jsxBraces: emptyJsx } : c);
    }
    if (firstCode === -1 && leaf.kind !== ts.SyntaxKind.EndOfFileToken) firstCode = start;
  }
  const comments = [...byStart.values()].sort((a, b) => a.start - b.start);
  return { comments, firstCode: firstCode === -1 ? text.length : firstCode };
}
