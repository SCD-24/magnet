import { describe, expect, it } from 'vitest';
import { FIRST_PARTY_ACTIONS_EVER } from './first-party-actions-ever.js';
import { DEFAULT_AGENT_TOOLS, FIRST_PARTY_TOOL_SEEDS } from './first-party-tools.js';
import { SECRETS_SEND_TOOL_REF } from './first-party-tools-secrets.js';

interface Action {
  description: string;
  destination?: string;
  destination_arg?: string;
  max_redirects?: number;
  credential_handle?: string;
  input_schema: Record<string, unknown>;
}

const seed = FIRST_PARTY_TOOL_SEEDS.find((s) => s.id === 'secrets');
const schema = seed?.schema as { allowed_domains: string[]; actions: Record<string, Action> };
const send = schema.actions['send'] as Action;

describe('secrets send action (#45)', () => {
  it('is dispatched by url: no fixed destination, no credential handle, no redirects', () => {
    expect(SECRETS_SEND_TOOL_REF).toBe('secrets@1:send');
    expect(send.destination_arg).toBe('url');
    expect(send).not.toHaveProperty('destination');
    expect(send).not.toHaveProperty('credential_handle');
    expect(send).not.toHaveProperty('max_redirects');
    expect(schema.allowed_domains).toEqual(['internal:secrets']);
  });

  it('takes a secret name, GET or POST, a bounded url and an optional JSON body', () => {
    expect(send.input_schema).toEqual({
      type: 'object',
      properties: {
        secret: expect.objectContaining({ type: 'string', pattern: '^[a-z0-9-]{1,40}$' }),
        method: expect.objectContaining({ type: 'string', enum: ['GET', 'POST'] }),
        url: expect.objectContaining({ type: 'string', maxLength: 2048 }),
        body: expect.objectContaining({ type: 'object' }),
      },
      required: ['secret', 'method', 'url'],
      additionalProperties: false,
    });
  });

  it('tells the model the url is https on port 443 only, as the Guard enforces (F4-new)', () => {
    const url = (send.input_schema as { properties: { url: { description: string } } }).properties
      .url;
    expect(url.description).toBe("Absolute https URL (port 443) on the secret's host.");
    expect(url.description).not.toMatch(/http or https/);
  });

  it('is write-irreversible in the seed and in the history of actions', () => {
    expect(seed?.riskClasses['send']).toBe('write-irreversible');
    expect(FIRST_PARTY_ACTIONS_EVER['secrets']?.['send']).toBe('write-irreversible');
  });

  it('tells the model it never sees the value, the host rule, untrusted output and no redirects', () => {
    expect(send.description).toMatch(/never see the value/);
    expect(send.description).toMatch(/host must be the secret's host/);
    expect(send.description).toMatch(/path prefixes/);
    expect(send.description).toMatch(/untrusted/);
    expect(send.description).toMatch(/No redirects/);
  });

  it('says every send is refused unattended and an ask-each-time secret is not auto-attached (#45)', () => {
    expect(send.description).toContain('Every send is refused in an unattended run');
    const request = schema.actions['request'] as Action;
    expect(request.description).toContain('except a secret the user sets to "ask me each time"');
    expect(seed?.description).toContain('except one the user set to "ask me each time"');
  });

  it('is in the default allowlist, so path 1 works without a definition edit (#45 Q7)', () => {
    const grant = DEFAULT_AGENT_TOOLS.find((t) => t.tool_id === 'secrets');
    expect(grant?.actions).toContain('send');
  });
});
