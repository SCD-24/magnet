import { canonicalize } from '@magnet/runtime-contracts';
import { describe, expect, it } from 'vitest';
import { guardArguments } from './sub-agent.js';
import { sha256 } from './sub-agent-types.js';

const call = {
  name: 'scout',
  brief: 'secret brief',
  tools: [
    { tool_id: 'web', actions: ['search', 'read'] },
    { tool_id: 'files', actions: ['read'] },
  ],
  skills: ['s2', 's1'],
};

describe('spawn Guard arguments', () => {
  it('are canonical JSON: a granted tool has its keys in code-point order', () => {
    const sent = new TextDecoder().decode(guardArguments(call));
    // The Guard refuses arguments that are not canonical byte for byte ("actions" < "tool_id").
    expect(sent).toContain(
      '"tools":[{"actions":["read"],"tool_id":"files"},{"actions":["read","search"],"tool_id":"web"}]',
    );
    expect(sent).toBe(new TextDecoder().decode(canonicalize(JSON.parse(sent))));
  });

  it('carry hashes of the brief and the name, never their text', () => {
    const sent = new TextDecoder().decode(guardArguments(call));
    expect(sent).not.toContain('secret brief');
    expect(sent).not.toContain('scout');
  });

  it('carry a named plan task, and leave a call without one byte for byte as before', () => {
    const plan_task = { plan: '01HZY3N8V6Q2W4E5R7T9Y0ABCD', task: 'n1-build' };
    const without = new TextDecoder().decode(guardArguments(call));
    const named = new TextDecoder().decode(guardArguments({ ...call, plan_task }));
    expect(named).toContain(
      `"name_sha256":"${sha256('scout')}",` +
        '"plan_task":{"plan":"01HZY3N8V6Q2W4E5R7T9Y0ABCD","task":"n1-build"},"skills":',
    );
    expect(named).toBe(new TextDecoder().decode(canonicalize(JSON.parse(named))));
    expect(without).not.toContain('plan_task');
    expect(without).toBe(
      '{"brief_sha256":"' +
        `${sha256('secret brief')}","isolation":null,"name_sha256":"${sha256('scout')}",` +
        '"skills":["s1","s2"],"tools":[{"actions":["read"],"tool_id":"files"},' +
        '{"actions":["read","search"],"tool_id":"web"}]}',
    );
  });

  it('carry the review of a review spawn, and leave any other spawn byte for byte as before', () => {
    const reviewId = '01HZY3N8V6Q2W4E5R7T9Y0ABCD';
    const without = new TextDecoder().decode(guardArguments(call));
    const review = new TextDecoder().decode(guardArguments(call, { reviewId }));
    expect(review).toContain(`"name_sha256":"${sha256('scout')}","review_id":"${reviewId}",`);
    expect(review).toBe(new TextDecoder().decode(canonicalize(JSON.parse(review))));
    expect(without).not.toContain('review_id');
    expect(review.replace(`"review_id":"${reviewId}",`, '')).toBe(without);
  });

  it('carry a named repo, and leave a call without one byte for byte as before', () => {
    const without = new TextDecoder().decode(guardArguments(call));
    const named = new TextDecoder().decode(
      guardArguments({ ...call, repo: '~/code/app', isolation: 'workspace' }),
    );
    expect(named).toContain(
      `"isolation":"workspace","name_sha256":"${sha256('scout')}","repo":"~/code/app","skills":`,
    );
    expect(named).toBe(new TextDecoder().decode(canonicalize(JSON.parse(named))));
    expect(without).not.toContain('repo');
    expect(
      named
        .replace('"repo":"~/code/app",', '')
        .replace('"isolation":"workspace"', '"isolation":null'),
    ).toBe(without);
  });
});
