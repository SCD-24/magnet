import { describe, expect, it } from 'vitest';
import { BAD_REPO_PATH_TEXT, BAD_REPO_STANDARDS_TEXT, BAD_REPO_TEXT, planArgs } from './args.js';

const AGENT = '01HZZZZZZZZZZZZZZZZZZZZZZZ';
const scope = { agentId: AGENT };

describe('planArgs', () => {
  it('replaces repo by its key and label for create, map and show', () => {
    for (const action of ['create', 'map', 'show']) {
      const out = planArgs(action, { repo: 'https://git.example.org/team/app.git', x: 1 }, scope);
      expect(out).toEqual({
        ok: true,
        args: { x: 1, repo_key: 'git.example.org/team/app', repo_label: 'team/app' },
      });
    }
  });

  it('keys a ~/ path to the agent', () => {
    expect(planArgs('create', { repo: '~/src/app' }, scope)).toEqual({
      ok: true,
      args: { repo_key: `local:${AGENT}:~/src/app`, repo_label: 'app' },
    });
  });

  it('adds the key of remote for update and keeps remote', () => {
    const input = { plan: 'p', remote: 'git@git.example.org:team/app.git' };
    expect(planArgs('update', input, scope)).toEqual({
      ok: true,
      args: { ...input, repo_key: 'git.example.org/team/app', repo_label: 'team/app' },
    });
  });

  it('refuses a repo or remote that is neither a remote URL nor a ~/ path', () => {
    const refused = { ok: false, text: BAD_REPO_TEXT };
    expect(planArgs('create', { repo: '/etc/app' }, scope)).toEqual(refused);
    expect(planArgs('show', { repo: 'ftp://h/x' }, scope)).toEqual(refused);
    expect(planArgs('update', { plan: 'p', remote: '~/' }, scope)).toEqual(refused);
  });

  it('leaves args without a repo as they are', () => {
    expect(planArgs('show', { plan: 'p' }, scope)).toEqual({ ok: true, args: { plan: 'p' } });
  });

  it('reports a pull-request tool only on a tool whose role is open_pr', () => {
    const role = [{ toolId: 'code_host', action: 'open', devRole: 'open_pr' }];
    const named = [{ toolId: 'code_host', action: 'create_pull_request' }];
    const merge = [{ toolId: 'code_host', action: 'merge', devRole: 'merge_pr' }];
    const firstParty = [{ toolId: 'files', action: 'create_pull_request' }];
    const ship = (tools: { toolId: string; action: string; devRole?: string }[]) =>
      planArgs('ship', { plan: 'p' }, { agentId: AGENT, tools });
    expect(ship(role)).toEqual({ ok: true, args: { plan: 'p', has_pr_tool: true } });
    expect(ship(named)).toEqual({ ok: true, args: { plan: 'p', has_pr_tool: false } });
    expect(ship(merge)).toEqual({ ok: true, args: { plan: 'p', has_pr_tool: false } });
    expect(ship(firstParty)).toEqual({ ok: true, args: { plan: 'p', has_pr_tool: false } });
    expect(planArgs('ship', { plan: 'p' }, scope)).toEqual({
      ok: true,
      args: { plan: 'p', has_pr_tool: false },
    });
  });

  it('marks a note and moves a decision kind to decision_kind', () => {
    expect(planArgs('note', { plan: 'p', text: 't' }, scope)).toEqual({
      ok: true,
      args: { plan: 'p', text: 't', kind: 'note' },
    });
    expect(planArgs('decision', { plan: 'p', kind: 'design', text: 't' }, scope)).toEqual({
      ok: true,
      args: { plan: 'p', text: 't', kind: 'decision', decision_kind: 'design' },
    });
  });

  it.each(['verify', 'checks', 'ship'])('passes a ~/ repo_path of %s on as given', (action) => {
    const input = { plan: 'p', repo_path: '~/src/app' };
    const out = planArgs(action, input, scope);
    expect(out).toMatchObject({ ok: true, args: { repo_path: '~/src/app' } });
  });

  it.each(['verify', 'checks', 'ship'])('refuses a repo_path of %s that is no ~/ path', (a) => {
    for (const repo_path of ['/etc/app', '~/../x', 'https://git.example.org/a.git', 5]) {
      expect(planArgs(a, { plan: 'p', repo_path }, scope)).toEqual({
        ok: false,
        text: BAD_REPO_PATH_TEXT,
      });
    }
  });

  it('does not check a repo_path of another action', () => {
    expect(planArgs('note', { plan: 'p', repo_path: '/x' }, scope)).toMatchObject({ ok: true });
  });

  it('passes repo_standards of an update through unchanged', () => {
    const repo_standards = { version: 1, groups: { testing: { coverage: 80 } }, x: [1] };
    expect(planArgs('update', { plan: 'p', repo_standards }, scope)).toEqual({
      ok: true,
      args: { plan: 'p', repo_standards },
    });
  });

  it('refuses repo_standards over 16000 bytes and takes exactly 16000', () => {
    const wrap = (n: number) => ({ plan: 'p', repo_standards: { n: 'x'.repeat(n) } });
    const overhead = JSON.stringify(wrap(0).repo_standards).length;
    expect(planArgs('update', wrap(16_000 - overhead), scope).ok).toBe(true);
    expect(planArgs('update', wrap(16_001 - overhead), scope)).toEqual({
      ok: false,
      text: BAD_REPO_STANDARDS_TEXT,
    });
  });

  it('counts the bytes of repo_standards, not its characters', () => {
    const wrap = (n: number) => ({ plan: 'p', repo_standards: { n: '\u20ac'.repeat(n) } });
    const overhead = JSON.stringify(wrap(0).repo_standards).length;
    const fits = Math.floor((16_000 - overhead) / 3);
    const over = fits + 1;
    expect(JSON.stringify(wrap(over).repo_standards).length).toBeLessThan(16_000);
    expect(Buffer.byteLength(JSON.stringify(wrap(over).repo_standards))).toBeGreaterThan(16_000);
    expect(planArgs('update', wrap(over), scope)).toEqual({
      ok: false,
      text: BAD_REPO_STANDARDS_TEXT,
    });
    expect(Buffer.byteLength(JSON.stringify(wrap(fits).repo_standards))).toBeLessThanOrEqual(
      16_000,
    );
    expect(planArgs('update', wrap(fits), scope).ok).toBe(true);
  });
});
