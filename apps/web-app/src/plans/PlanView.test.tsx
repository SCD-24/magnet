import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ApiError } from '../api';
import type { PlanDetail } from './plansApi';
import { PlanView, SHIPPED_TEXT } from './PlanView';
import { PLAN_CHANGED_TEXT } from './usePlans';

const PLAN = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const SHA = 'a'.repeat(40);
const HOSTILE = '<img src=x onerror=alert(1)> and [click](https://evil.example)';

const DETAIL: PlanDetail = {
  id: PLAN,
  agent_id: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
  repo_key: 'repo-web',
  repo_label: 'web',
  status: 'open',
  status_reason: null,
  question: null,
  request: 'Add a button',
  goal: 'A button',
  out_of_scope: '',
  assumptions: '',
  impact: '',
  base_ref: null,
  base_sha: null,
  branch: null,
  risk: { deletes_data: true, changes_public_contract: false, changes_stored_format: true },
  approval_required: true,
  approved_at: null,
  ship_mode: null,
  pr_url: null,
  pr_number: null,
  pushed_sha: null,
  tainted: false,
  version: 'v1',
  needs: 'approval',
  stalled: false,
  thread_ids: [],
  created_at: '2026-11-17T09:00:00Z',
  updated_at: '2026-11-17T10:00:00Z',
  tasks: [],
  checks: [],
  reviews: [],
  findings: [],
  notes: [],
  map: null,
  usage: {
    rounds: 2,
    input_tokens: 10,
    output_tokens: 5,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
  },
};

const APPROVED: PlanDetail = {
  ...DETAIL,
  needs: null,
  approved_at: DETAIL.updated_at,
  version: 'v2',
};

function task(id: string, wave: number, title: string): PlanDetail['tasks'][number] {
  return {
    id,
    wave,
    title,
    brief: '',
    files: ['src/a.ts'],
    shared_files: [],
    complexity: 'low',
    done_when: 'tests pass',
    status: 'open',
    block_reason: null,
    branch: null,
    verify_failures: 0,
  };
}

function plansApi(plan: PlanDetail = DETAIL) {
  return {
    listPlans: jest.fn().mockResolvedValue([]),
    getPlan: jest.fn().mockResolvedValue(plan),
    approvePlan: jest.fn().mockResolvedValue(APPROVED),
    clearPlanRisk: jest.fn().mockResolvedValue(DETAIL),
    acknowledgeFinding: jest.fn().mockResolvedValue(DETAIL),
    decideChecks: jest.fn(),
    decideStandards: jest.fn(),
    setCheck: jest.fn(),
    removeCheck: jest.fn(),
    setRepoChecks: jest.fn(),
    acknowledgeGate: jest.fn().mockResolvedValue({ state: 'passed', commit: SHA, acked_at: 'x' }),
    getDevGate: jest.fn(),
    setDevGate: jest.fn(),
  };
}

async function renderView(api: ReturnType<typeof plansApi>) {
  render(<PlanView api={api} planId={PLAN} onUnauthorized={jest.fn()} />);
  await screen.findByRole('heading', { name: 'web' });
}

describe('PlanView', () => {
  it('approves at the shown version and the box disappears with the answer', async () => {
    const api = plansApi();
    await renderView(api);
    const box = screen.getByRole('region', { name: 'Your approval' });
    expect(within(box).getByText('This plan deletes data.')).toBeInTheDocument();
    expect(within(box).getByText('This plan changes a stored format.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Approve plan' }));
    expect(api.approvePlan).toHaveBeenCalledWith(PLAN, 'v1');
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Your approval' })).toBeNull());
  });

  it('clears the flag whose Does not apply was pressed', async () => {
    const api = plansApi();
    await renderView(api);
    fireEvent.click(screen.getByRole('button', { name: /does not apply: deletes data/i }));
    expect(api.clearPlanRisk).toHaveBeenCalledWith(PLAN, ['deletes_data'], 'v1');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve plan' })).toBeEnabled());
  });

  it('acknowledges a finding through the api with its id', async () => {
    const finding = {
      id: 'f1',
      review_id: 'r1',
      severity: 'major' as const,
      file: null,
      line: null,
      text: 'Check this',
      status: 'open' as const,
      resolution_reason: null,
      fix_task_id: null,
      ack_required: true,
      acked_at: null,
    };
    const api = plansApi({ ...DETAIL, needs: 'acknowledgement', findings: [finding] });
    await renderView(api);
    fireEvent.click(screen.getByRole('button', { name: /acknowledge/i }));
    expect(api.acknowledgeFinding).toHaveBeenCalledWith(PLAN, 'f1');
    await waitFor(() => expect(screen.queryByRole('button', { name: /acknowledge/i })).toBeNull());
  });

  it('shows the changed message after a 409 plan_changed', async () => {
    const api = plansApi();
    api.approvePlan.mockRejectedValue(new ApiError(409, 'conflict', 'plan_changed'));
    await renderView(api);
    fireEvent.click(screen.getByRole('button', { name: 'Approve plan' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(PLAN_CHANGED_TEXT);
  });

  it('shows the stored question for an answer', async () => {
    await renderView(plansApi({ ...DETAIL, needs: 'answer', question: 'Which branch?' }));
    expect(screen.getByText('Which branch?')).toBeInTheDocument();
    expect(screen.getByText('Answer in the conversation.')).toBeInTheDocument();
  });

  it('shows markup and markdown in plan text as the literal characters', async () => {
    await renderView(plansApi({ ...DETAIL, goal: HOSTILE, question: HOSTILE, needs: 'answer' }));
    expect(screen.getAllByText(HOSTILE)).toHaveLength(2);
    expect(document.querySelector('img')).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it.each(['javascript:alert(1)', 'http://example.com/pr/1'])(
    'renders no link for a pull request URL of %s',
    async (url) => {
      await renderView(plansApi({ ...DETAIL, ship_mode: 'pr', pr_url: url, pr_number: 1 }));
      expect(screen.getByText('pull request')).toBeInTheDocument();
      expect(screen.queryByRole('link')).toBeNull();
    },
  );

  it('links an https pull request in a new tab without opener or referrer', async () => {
    const url = 'https://example.com/pr/7';
    await renderView(
      plansApi({ ...DETAIL, status: 'shipped', pr_url: url, pr_number: 7, pushed_sha: SHA }),
    );
    const link = screen.getByRole('link', { name: /pull request #7/i });
    expect(link).toHaveAttribute('href', url);
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer nofollow');
    expect(screen.getByText(SHIPPED_TEXT)).toBeInTheDocument();
  });

  it('groups tasks by wave in order and labels checks by who ran them', async () => {
    const tasks = [task('t3', 2, 'Third'), task('t1', 1, 'First'), task('t2', 1, 'Second')];
    tasks[0] = { ...tasks[0], status: 'blocked', block_reason: 'no access', verify_failures: 2 };
    const check = {
      id: 'c1',
      scope: 'plan' as const,
      wave: null,
      commit_sha: SHA,
      command: 'pnpm test',
      exit_code: 0,
      summary: 'all green',
      at: DETAIL.updated_at,
    };
    const checks = [
      { ...check, source: 'self' as const },
      { ...check, id: 'c2', source: 'runtime' as const },
    ];
    await renderView(plansApi({ ...DETAIL, tasks, checks }));
    const waves = screen.getAllByRole('heading', { level: 5 }).map((h) => h.textContent);
    expect(waves).toEqual(['Wave 1', 'Wave 2']);
    const titles = screen.getAllByText(/^(First|Second|Third)$/).map((el) => el.textContent);
    expect(titles).toEqual(['First', 'Second', 'Third']);
    expect(screen.getByText('Blocked: no access')).toBeInTheDocument();
    expect(screen.getByText('failed verification 2 times')).toBeInTheDocument();
    expect(screen.getByText('self-run')).toBeInTheDocument();
    expect(screen.getByText('runtime-run')).toBeInTheDocument();
  });

  it('mounts the checks card only with check_setup and drops approved proposals from it', async () => {
    await renderView(plansApi());
    expect(screen.queryByRole('region', { name: 'Checks to approve' })).toBeNull();
    const hash = 'd'.repeat(64);
    const pending = {
      check_id: 'unit',
      approval_hash: hash,
      tier: 'fast' as const,
      command: 'pnpm test',
      script_text: 'vitest run',
      paths: [],
      affected_command: null,
      report_path: null,
      timeout_s: 600,
      source: 'proposed' as const,
      replaces: false,
      previous: null,
      script_bound: true,
      proposed_at: DETAIL.updated_at,
    };
    const empty = { repo_key: 'repo-web', no_checks: false, approved: [], pending: [], runs: [] };
    const api = plansApi({ ...DETAIL, check_setup: { ...empty, pending: [pending] } });
    api.decideChecks.mockResolvedValue({ ...empty, no_checks: true });
    cleanup();
    await renderView(api);
    fireEvent.click(screen.getByRole('button', { name: 'Approve selected' }));
    expect(api.decideChecks).toHaveBeenCalledWith(PLAN, { approve: [hash], reject: [] });
    await waitFor(() =>
      expect(screen.queryByRole('region', { name: 'Checks to approve' })).toBeNull(),
    );
    expect(screen.getByRole('switch', { name: 'This repository has no checks' })).toBeChecked();
  });

  it('mounts the gate after the checks only with a gate or gate settings', async () => {
    await renderView(plansApi());
    expect(screen.queryByRole('region', { name: 'Ship gate' })).toBeNull();
    cleanup();
    const gate = {
      commit_sha: SHA,
      state: 'needs_ack' as const,
      required: true,
      remote_base_sha: null,
      clauses: [],
      check_files: ['package.json'],
      computed_at: DETAIL.updated_at,
      acked_at: null,
    };
    const api = plansApi({ ...DETAIL, gate });
    await renderView(api);
    expect(screen.getByRole('region', { name: 'Ship gate' })).toBeInTheDocument();
    expect(screen.queryByRole('switch')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'I have looked at these changes' }));
    expect(api.acknowledgeGate).toHaveBeenCalledWith(PLAN, SHA);
    await waitFor(() => expect(api.getPlan).toHaveBeenCalledTimes(2));
  });

  it('mounts the gate for gate settings alone, with both switches', async () => {
    const dev_gate = { require_gate: false, force_with_lease: true };
    await renderView(plansApi({ ...DETAIL, dev_gate }));
    expect(
      screen.getByRole('switch', { name: 'Allow --force-with-lease on the plan branch' }),
    ).toBeChecked();
    expect(screen.queryByText(/Gate:/)).toBeNull();
  });

  describe('the pull request block', () => {
    const pr = {
      state: 'open' as const,
      ci_state: 'failed' as const,
      head_sha: SHA,
      summary: '<b>x</b> one check failed',
      checked_at: DETAIL.updated_at,
      follow_up: null,
    };

    it('mounts after Shipping, with the link only in Shipping', async () => {
      const url = 'https://example.org/pr/7';
      await renderView(plansApi({ ...DETAIL, pr_url: url, pr_number: 7, pr }));
      const shipping = screen.getByRole('region', { name: 'Shipping' });
      const status = screen.getByRole('region', { name: 'Pull request status' });
      expect(shipping.compareDocumentPosition(status)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
      expect(screen.getAllByRole('link')).toHaveLength(1);
      expect(within(shipping).getByRole('link')).toHaveAttribute('href', url);
      expect(within(status).getByText('<b>x</b> one check failed')).toBeInTheDocument();
    });

    it('renders no link for a javascript: pull request URL, and still shows the block', async () => {
      await renderView(plansApi({ ...DETAIL, pr_url: 'javascript:alert(1)', pr_number: 1, pr }));
      expect(screen.queryByRole('link')).toBeNull();
      expect(screen.getByRole('region', { name: 'Pull request status' })).toBeInTheDocument();
    });

    it.each([undefined, null])('shows nothing when pr is %s', async (absent) => {
      await renderView(plansApi({ ...DETAIL, pr: absent }));
      expect(screen.queryByRole('region', { name: 'Pull request status' })).toBeNull();
    });
  });

  describe('repository standards', () => {
    const repo = {
      sha256: 'b'.repeat(64),
      state: 'pending' as const,
      loosens: [{ group: 'coding' as const, key: 'max_nesting', user_value: 2, repo_value: 6 }],
      updated_at: DETAIL.updated_at,
    };

    it('shows the card after the checks and the gate, before the tasks', async () => {
      await renderView(
        plansApi({
          ...DETAIL,
          dev_gate: { require_gate: true, force_with_lease: false },
          standards: { merged: null, repo },
          tasks: [task('t1', 1, 'First task')],
        }),
      );
      const card = screen.getByRole('region', { name: 'Repository standards' });
      const ship = screen.getByRole('region', { name: 'Ship gate' });
      const tasks = screen.getByText('First task');
      expect(ship.compareDocumentPosition(card)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
      expect(card.compareDocumentPosition(tasks)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    });

    it.each([
      ['absent', undefined],
      ['null', null],
      ['without a file', { merged: null, repo: null }],
    ])('shows nothing when standards are %s', async (_name, standards) => {
      await renderView(plansApi({ ...DETAIL, standards }));
      expect(screen.queryByRole('region', { name: 'Repository standards' })).toBeNull();
      expect(screen.queryByText(/repository file/)).toBeNull();
    });
  });
});
