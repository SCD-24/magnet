import { describe, expect, it } from 'vitest';
import { isAcceptableBaseUrl } from './provider-base-url.js';

const strict = { allowCustom: false };
const open = { allowCustom: true };
const google = { allowCustom: false, pinnedHost: 'generativelanguage.googleapis.com' };

describe('isAcceptableBaseUrl without the override', () => {
  it.each([
    'https://api.openai.com',
    'https://api.anthropic.com/',
    'https://openrouter.ai/api/v1',
    'https://chatgpt.com/backend-api',
    'https://8.8.8.8/v1',
    'https://llm.example.com:8443/v1',
  ])('accepts %s', (raw) => {
    expect(isAcceptableBaseUrl(raw, strict)).toBe(true);
  });

  it.each([
    ['plain http', 'http://api.openai.com'],
    ['loopback name', 'https://localhost'],
    ['loopback name with root dot', 'https://localhost./x'],
    ['subdomain of localhost', 'https://api.localhost'],
    ['loopback v4', 'https://127.0.0.1'],
    ['loopback v4 elsewhere in 127/8', 'https://127.1.2.3'],
    ['decimal loopback', 'https://2130706433'],
    ['hex loopback', 'https://0x7f.0.0.1'],
    ['zero address', 'https://0.0.0.0'],
    ['10/8', 'https://10.0.0.1'],
    ['172.16/12 low', 'https://172.16.0.1'],
    ['172.16/12 high', 'https://172.31.255.254'],
    ['192.168/16', 'https://192.168.1.1'],
    ['link-local / cloud metadata', 'https://169.254.169.254'],
    ['carrier-grade NAT', 'https://100.64.0.1'],
    ['multicast', 'https://224.0.0.1'],
    ['broadcast', 'https://255.255.255.255'],
    ['ipv6 loopback', 'https://[::1]'],
    ['ipv6 link-local', 'https://[fe80::1]'],
    ['ipv6 mapped v4', 'https://[::ffff:10.0.0.1]'],
    ['single-label name', 'https://vault'],
    ['.internal name', 'https://metadata.google.internal'],
    ['.local name', 'https://printer.local'],
    ['cluster service name', 'https://model.default.svc'],
    ['userinfo', 'https://user:pw@api.openai.com'],
    ['username only', 'https://user@api.openai.com'],
    ['userinfo trick', 'https://api.openai.com@evil.example.com'],
    ['query', 'https://api.openai.com/?k=1'],
    ['fragment', 'https://api.openai.com/#x'],
    ['other scheme', 'file:///etc/passwd'],
    ['not a url', 'not a url'],
    ['empty', ''],
  ])('refuses %s (%s)', (_label, raw) => {
    expect(isAcceptableBaseUrl(raw, strict)).toBe(false);
  });

  it('does not refuse a public name that merely contains a private word', () => {
    expect(isAcceptableBaseUrl('https://internal.example.com', strict)).toBe(true);
    expect(isAcceptableBaseUrl('https://10.example.com', strict)).toBe(true);
  });
});

describe('isAcceptableBaseUrl pinned to Google', () => {
  it.each([
    'https://generativelanguage.googleapis.com',
    'https://generativelanguage.googleapis.com/v1beta/openai',
    'https://GenerativeLanguage.GoogleAPIs.com/v1beta/openai/',
  ])('accepts %s', (raw) => {
    expect(isAcceptableBaseUrl(raw, google)).toBe(true);
  });

  it.each([
    'https://generativelanguage.googleapis.com.evil.example/v1beta/openai',
    'https://evil.example/generativelanguage.googleapis.com',
    'https://generativelanguage.googleapis.com@evil.example',
    'https://evil.example/@generativelanguage.googleapis.com',
    'https://sub.generativelanguage.googleapis.com',
    'https://generativelanguage.googleapis.com:8443',
    'http://generativelanguage.googleapis.com',
    'https://api.openai.com',
  ])('refuses %s', (raw) => {
    expect(isAcceptableBaseUrl(raw, google)).toBe(false);
  });

  it('stays pinned under the override: Google over https, or a loopback stub only', () => {
    const custom = { ...google, allowCustom: true };
    for (const ok of [
      'https://generativelanguage.googleapis.com/v1beta/openai',
      'http://127.0.0.1:4000/v1beta/openai',
      'http://localhost:4000',
      'https://localhost:8443',
      'http://[::1]:4000',
    ]) {
      expect(isAcceptableBaseUrl(ok, custom), ok).toBe(true);
    }
    for (const bad of [
      'https://gw.example.com',
      'http://vllm.internal:8000',
      'http://10.0.0.5:8000',
      'https://generativelanguage.googleapis.com.evil.example',
      'https://generativelanguage.googleapis.com:8443',
      'http://generativelanguage.googleapis.com',
      'http://127.0.0.1:4000/?k=1',
      'http://user:pw@127.0.0.1:4000',
    ]) {
      expect(isAcceptableBaseUrl(bad, custom), bad).toBe(false);
    }
  });
});

describe('isAcceptableBaseUrl with the override', () => {
  it.each([
    'https://gw.example.com',
    'https://localhost:8443',
    'http://127.0.0.1:4000',
    'http://localhost:4000/x',
    'http://[::1]:4000',
    'http://10.0.0.5:8000',
    'http://vllm.internal:8000',
    'http://vault:8200',
  ])('accepts %s', (raw) => {
    expect(isAcceptableBaseUrl(raw, open)).toBe(true);
  });

  it.each([
    ['http to a public name', 'http://api.openai.com'],
    ['http to a public address', 'http://8.8.8.8'],
    ['userinfo', 'https://user:pw@gw.example.com'],
    ['query', 'https://gw.example.com/?k=1'],
    ['fragment', 'https://gw.example.com/#x'],
    ['other scheme', 'ftp://127.0.0.1'],
    ['not a url', 'not a url'],
  ])('still refuses %s (%s)', (_label, raw) => {
    expect(isAcceptableBaseUrl(raw, open)).toBe(false);
  });
});
