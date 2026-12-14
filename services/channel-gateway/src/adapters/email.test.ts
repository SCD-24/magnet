import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createEmailAdapter, stripQuotedText } from './email.js';
import { WebhookRejected } from './types.js';

const NOW_MS = 1_700_000_000_000;
const NOW_S = NOW_MS / 1000;
const KEY = 'key';
const LATER_MS = 1_200_000;
const sendMail = vi.fn(() => Promise.resolve({}));
const adapter = createEmailAdapter({
  signingKey: KEY,
  smtpUrl: 'smtp://x',
  from: 'bot@x.io',
  transport: { sendMail },
  now: () => NOW_MS,
});
const req = { headers: { 'content-type': 'application/x-www-form-urlencoded' } };

function form(
  fields: Record<string, string>,
  token = 'tok',
  ts = NOW_S,
  signature?: string,
): Buffer {
  const sig =
    signature ??
    createHmac('sha256', KEY)
      .update(String(ts) + token)
      .digest('hex');
  return Buffer.from(
    new URLSearchParams({ timestamp: String(ts), token, signature: sig, ...fields }).toString(),
  );
}

const mail = {
  from: 'Ann <ann@x.io>',
  sender: 'bounce@mail.x.io',
  'X-Mailgun-Spf': 'Pass',
  'Message-Id': '<m2@x>',
  'stripped-text': 'hello',
  subject: 'Hi',
};

describe('email', () => {
  it('rejects forged signatures and replayed tokens', () => {
    expect(adapter.verify(req, form(mail, 't1', NOW_S, 'bad'))).toBe(false);
    expect(adapter.verify(req, form(mail, 't2'))).toBe(true);
    expect(adapter.verify(req, form(mail, 't2'))).toBe(false);
  });

  it('drops mail failing SPF and DKIM', () => {
    expect(adapter.parse(req, form({ ...mail, 'X-Mailgun-Spf': 'Fail' }))).toBeNull();
  });

  it('requires DKIM / SPF alignment with the From domain', () => {
    expect(adapter.parse(req, form({ ...mail, sender: 'a@evil.io' }))).toBeNull();
    const dkim = (d: string) =>
      JSON.stringify([['DKIM-Signature', `v=1; a=rsa-sha256; d=${d}; s=k`]]);
    const signed = {
      ...mail,
      sender: 'a@evil.io',
      'X-Mailgun-Spf': 'Fail',
      'X-Mailgun-Dkim-Check-Result': 'Pass',
    };
    expect(adapter.parse(req, form({ ...signed, 'message-headers': dkim('evil.io') }))).toBeNull();
    expect(adapter.parse(req, form({ ...signed, 'message-headers': dkim('x.io') }))).toMatchObject({
      type: 'message',
    });
    expect(adapter.parse(req, form({ ...signed, 'message-headers': dkim('sub.x.io') }))).toBeNull();
  });

  it('fails closed with 429 when the replay cache is full of live tokens', () => {
    let nowMs = NOW_MS;
    const small = createEmailAdapter({
      signingKey: KEY,
      smtpUrl: 'smtp://x',
      from: 'b@x.io',
      transport: { sendMail },
      now: () => nowMs,
      maxSeenTokens: 2,
    });
    const at = (token: string) => form(mail, token, nowMs / 1000);
    expect(small.verify(req, at('a'))).toBe(true);
    expect(small.verify(req, at('b'))).toBe(true);
    expect(() => small.verify(req, at('c'))).toThrow(WebhookRejected);
    expect(small.verify(req, at('a'))).toBe(false);
    nowMs += LATER_MS;
    expect(small.verify(req, at('c'))).toBe(true);
  });

  it('threads on the root message id', () => {
    const raw = form({ ...mail, References: '<root@x> <m1@x>', 'In-Reply-To': '<m1@x>' });
    expect(adapter.parse(req, raw)).toMatchObject({
      type: 'message',
      conversationKey: '<root@x>',
      text: 'hello',
      externalUserId: 'ann@x.io',
    });
  });

  it('strips quoted history and signatures', () => {
    const body = 'thanks\n> old\n-- \nsig';
    expect(stripQuotedText(body)).toBe('thanks');
    expect(stripQuotedText('ok\nOn Mon, Ann wrote:\n> x')).toBe('ok');
  });

  it('falls back to HTML text', () => {
    const rest: Record<string, string> = { ...mail };
    delete rest['stripped-text'];
    const parsed = adapter.parse(req, form({ ...rest, 'body-html': '<p>Hi <b>there</b></p>' }));
    expect(parsed).toMatchObject({ text: 'Hi there' });
  });

  describe('HTML fallback fidelity', () => {
    const htmlText = (html: string) => {
      const rest: Record<string, string> = { ...mail };
      delete rest['stripped-text'];
      return (adapter.parse(req, form({ ...rest, 'body-html': html })) as { text: string }).text;
    };

    it('decodes each entity exactly once', () => {
      expect(htmlText('&amp;lt;b&amp;gt;')).toBe('&lt;b&gt;');
    });

    it('drops a comment containing ">" without leaking its tail', () => {
      expect(htmlText('<!-- a > b -->')).toBe('');
    });

    it('keeps text between two comments', () => {
      expect(htmlText('<!-- one -->kept<!-- two -->')).toBe('kept');
    });

    it('still decodes single-encoded entities and strips tags', () => {
      expect(htmlText('<p>a&nbsp;b &amp; &lt;c&gt;</p>')).toBe('a b & <c>');
    });
  });

  it('parses APPROVE / REJECT commands', () => {
    expect(
      adapter.parse(req, form({ ...mail, 'stripped-text': 'approve ABC123\nthanks' })),
    ).toMatchObject({ type: 'approval', approve: true, code: 'ABC123' });
    expect(adapter.parse(req, form({ ...mail, 'stripped-text': 'REJECT x9' }))).toMatchObject({
      type: 'approval',
      approve: false,
    });
  });

  it('rejects multi-DKIM mail when any DKIM-Signature domain does not align with From', () => {
    const spoofed = {
      ...mail,
      'X-Mailgun-Spf': 'Fail',
      'X-Mailgun-Dkim-Check-Result': 'Pass',
      'message-headers': JSON.stringify([
        ['DKIM-Signature', 'v=1; a=rsa-sha256; d=attacker.evil; s=s1'],
        ['DKIM-Signature', 'v=1; a=rsa-sha256; d=x.io; s=s2'],
      ]),
    };
    expect(adapter.parse(req, form(spoofed))).toBeNull();
  });

  it('renders prompts and sends threaded replies', async () => {
    const approval = { approvalId: 'A', riskClass: 'r', summary: 's', expiresAt: 'x', code: 'C1' };
    expect(adapter.render([{ kind: 'approval', text: 't', approval }])).toContain('APPROVE C1');
    expect(
      adapter.render([
        { kind: 'approval', text: 't', approval: { ...approval, webLink: 'https://w' } },
      ]),
    ).not.toContain('APPROVE');
    const ref = JSON.stringify({
      address: 'ann@x.io',
      messageId: '<m2@x>',
      references: ['<root@x>'],
      subject: 'Hi',
    });
    await adapter.send({ kind: 'email', conversationRef: ref, externalUserId: 'ann@x.io' }, 'body');
    expect(sendMail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'ann@x.io',
        inReplyTo: '<m2@x>',
        references: ['<root@x>', '<m2@x>'],
        subject: 'Re: Hi',
      }),
    );
  });
});
