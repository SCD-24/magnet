import { describe, expect, it } from 'vitest';
import { htmlToText } from './html-text.js';

const BASE = 'https://example.test/a/b';
const MIB = 1_048_576;
const PAYLOAD_BYTES = 2 * MIB;
const TIME_BUDGET_MS = 2000;

function timed(html: string): number {
  const start = performance.now();
  htmlToText(html, BASE);
  return performance.now() - start;
}

describe('htmlToText', () => {
  it('drops script/style/comments, keeps title, renders links and blocks', () => {
    const html =
      '<title> T &amp; U </title><!-- c --><script>x<1</script><STYLE>a{}</STYLE>' +
      '<p>One <a href="../x">link <b>bold</b></a></p><div>Two</div><br/>Three &lt;3';
    expect(htmlToText(html, BASE)).toEqual({
      title: 'T & U',
      text: 'One link bold (https://example.test/x)\nTwo\nThree <3',
    });
  });

  it.each([
    [
      '<a href="/x">go<script>document.write("</a>");track(1)</script></a>',
      'go (https://example.test/x)',
    ],
    ['<a href="/x">x<!-- </a> old nav --></a>', 'x (https://example.test/x)'],
    [
      '<a href="/m">M<template><a href="/s">S</a>HIDDEN</template></a>',
      'M (https://example.test/m)',
    ],
    ['<a name="top">T<script>var s="</a>";hid()</script> end', 'T end'],
  ])('does not leak dropped content inside anchors: %s', (html, text) => {
    expect(htmlToText(html, BASE).text).toBe(text);
  });

  it('decodes entities exactly once', () => {
    expect(htmlToText('<a name="d">&amp;lt;p&amp;gt;</a>', BASE).text).toBe('&lt;p&gt;');
    expect(htmlToText('<a href="/q?a=1&amp;copy;=2">l</a>', BASE).text).toBe(
      'l (https://example.test/q?a=1&copy;=2)',
    );
  });

  it('keeps text after an unclosed tag-like "<"', () => {
    expect(htmlToText('a < b and <c', BASE).text).toBe('a < b and <c');
  });

  it.each([
    ['<', '<'],
    ['<a ', '<a '],
    ['<a>', '<a>'],
    ['<!--', '<!--'],
    ['<script>', '<script>'],
    ['<title>', '<title>'],
    ['<a href="x">y</a', '<a href="x">y</a'],
    ['<p', '<p'],
  ])('handles a 2 MiB payload of %s in linear time', (_label, unit) => {
    const html = unit.repeat(Math.ceil(PAYLOAD_BYTES / unit.length));
    expect(timed(html)).toBeLessThan(TIME_BUDGET_MS);
  });

  it('handles many nested/unmatched anchors quickly', () => {
    expect(timed('<a href="/x">text'.repeat(100_000))).toBeLessThan(TIME_BUDGET_MS);
    expect(timed('<a href="/x"></a>'.repeat(100_000))).toBeLessThan(TIME_BUDGET_MS);
  });
});
