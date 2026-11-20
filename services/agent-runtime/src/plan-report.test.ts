import { describe, expect, it } from 'vitest';
import { readTestReport } from './plan-report.js';

const enc = (text: string): Uint8Array => new TextEncoder().encode(text);
const read = (text: string, truncated = false) => readTestReport(enc(text), truncated);

const MAX_RESULTS = 2000;
const MAX_BYTES = 131072;
const MAX_NAME = 300;
const MAX_MS = 86_400_000;

describe('readTestReport', () => {
  it('reads passed, failed, errored and skipped cases', () => {
    const out = read(
      `<testsuite>
        <testcase classname="a.B" name="ok" time="0.5"/>
        <testcase classname="a.B" name="bad" time="1.25"><failure message="x">trace</failure></testcase>
        <testcase classname="a.B" name="boom" time="2"><error/></testcase>
        <testcase classname="a.B" name="later" time="0"><skipped/></testcase>
      </testsuite>`,
    );
    const byName = Object.fromEntries(out.map((t) => [t.name, t]));
    expect(byName['a.B > ok']).toEqual({ name: 'a.B > ok', durationMs: 500, outcome: 'passed' });
    expect(byName['a.B > bad']).toEqual({ name: 'a.B > bad', durationMs: 1250, outcome: 'failed' });
    expect(byName['a.B > boom']?.outcome).toBe('failed');
    expect(byName['a.B > later']?.outcome).toBe('skipped');
    expect(out).toHaveLength(4);
  });

  it('accepts both quote styles and a name without classname', () => {
    const out = read(`<testcase name='single' time='0.001'></testcase><testcase name="dbl"/>`);
    expect(out).toEqual(
      expect.arrayContaining([
        { name: 'single', durationMs: 1, outcome: 'passed' },
        { name: 'dbl', durationMs: 0, outcome: 'passed' },
      ]),
    );
  });

  it('unescapes entities and numeric references', () => {
    const out = read(
      `<testcase classname="c" name="a &amp; b &lt;x&gt; &quot;q&quot; &apos;s&apos; &#65;&#x42;" time="1"/>`,
    );
    expect(out[0]?.name).toBe(`c > a & b <x> "q" 's' AB`);
  });

  it('replaces control characters with spaces and cuts long names', () => {
    const out = read(`<testcase name="a&#10;b&#0;c"/><testcase name="${'n'.repeat(500)}"/>`);
    const names = out.map((t) => t.name);
    expect(names).toContain('a b c');
    expect(names.find((n) => n.startsWith('nnn'))).toHaveLength(MAX_NAME);
  });

  it('never cuts a name inside an emoji and never keeps a lone surrogate', () => {
    const name = `${'n'.repeat(MAX_NAME - 1)}😀`;
    const out = read(`<testcase name="${name}"/><testcase name="a&#xD800;b"/>`);
    expect(out[0]?.name).toBe('n'.repeat(MAX_NAME - 1));
    expect(() => out.forEach((t) => encodeURIComponent(t.name))).not.toThrow();
    expect(out[1]?.name).toBe('a\ufffdb');
  });

  it('clamps and defaults durations', () => {
    const out = read(
      `<testcase name="big" time="999999999"/><testcase name="neg" time="-3"/><testcase name="nan" time="abc"/>`,
    );
    const ms = Object.fromEntries(out.map((t) => [t.name, t.durationMs]));
    expect(ms).toEqual({ big: MAX_MS, neg: 0, nan: 0 });
  });

  it('keeps only complete cases of a cut report', () => {
    const text = `<testcase name="one" time="1"></testcase><testcase name="two" time="2"><failu`;
    expect(read(text, true).map((t) => t.name)).toEqual(['one']);
    expect(
      read(`<testcase name="one" time="1"></testcase><testcase name="two" ti`, true),
    ).toHaveLength(1);
  });

  it('keeps 2000 of 2500 cases: every failure, then the slowest', () => {
    let text = '<testsuite>';
    for (let i = 0; i < 2500; i += 1) {
      const failed = i < 10 ? '<failure/>' : '';
      text += `<testcase name="t${i}" time="${i === 0 ? 0 : i / 1000}">${failed}</testcase>`;
    }
    const out = read(`${text}</testsuite>`);
    expect(out).toHaveLength(MAX_RESULTS);
    expect(out.slice(0, 10).every((t) => t.outcome === 'failed')).toBe(true);
    expect(out.map((t) => t.name)).toContain('t0');
    expect(out.map((t) => t.name)).toContain('t2499');
    expect(out.map((t) => t.name)).not.toContain('t10');
  });

  it('returns [] for text that is not a report and for empty input', () => {
    expect(read('hello world, not xml')).toEqual([]);
    expect(read('{"tests": []}')).toEqual([]);
    expect(read('<testcases><testcase')).toEqual([]);
    expect(readTestReport(new Uint8Array(0), false)).toEqual([]);
  });

  it('survives invalid bytes', () => {
    const bytes = new Uint8Array([0xff, 0xfe, ...enc('<testcase name="x"/>')]);
    expect(readTestReport(bytes, false).map((t) => t.name)).toEqual(['x']);
  });

  it('finishes on a 131072-byte hostile input', () => {
    const unit = '<testcase name="a" <testcase "';
    const text = unit.repeat(Math.ceil(MAX_BYTES / unit.length)).slice(0, MAX_BYTES);
    expect(read(text, true)).toEqual([]);
    const many = '<testcase name="a"/>'.repeat(Math.floor(MAX_BYTES / 20));
    expect(read(many, true)).toHaveLength(MAX_RESULTS);
  });
});
