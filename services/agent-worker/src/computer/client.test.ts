import { describe, expect, it, vi } from 'vitest';
import { createRouterTransport } from '@connectrpc/connect';
import { createGrpcTransport } from '@connectrpc/connect-node';
import { Computer } from '@magnet/guard-proto';
import { createLogger, startGrpcServer } from '@magnet/service-kit';
import {
  createComputerClient,
  EXEC_DEADLINE_MARGIN_MS,
  formatComputerResult,
  INSTALL_DEADLINE_EXTRA_MS,
} from './client.js';
import type { ExecuteInput } from './client.js';

const input: ExecuteInput = {
  decisionId: 'dec',
  requestId: '01HZ0000000000000000000000',
  taskId: 'task',
  userId: 'user',
  agentId: 'agent',
  toolRef: 'computer@1:click',
  arguments: { x: 1 },
  destination: 'vm',
  credentialHandle: 'cred',
  executionToken: 'tok',
};

/** A client whose runtime always succeeds, recording each call's deadline. */
function harness(actionTimeoutMs?: number) {
  const timeouts: (number | undefined)[] = [];
  const reply = (ctx: { timeoutMs(): number | undefined }) => {
    timeouts.push(ctx.timeoutMs());
    return { status: 'ok' };
  };
  const transport = createRouterTransport(({ service }) => {
    service(Computer, {
      executeComputerAction: (_req, ctx) => reply(ctx),
      executeFileAction: (_req, ctx) => reply(ctx),
    });
  });
  const client = createComputerClient({
    url: 'unused',
    transport,
    ...(actionTimeoutMs !== undefined && { actionTimeoutMs }),
  });
  return { client, timeouts };
}

/** The transport reports the time left, which is a few ms under the deadline set. */
function expectDeadline(timeouts: (number | undefined)[], ms: number) {
  expect(timeouts).toHaveLength(1);
  expect(timeouts[0]).toBeGreaterThan(ms - 1000);
  expect(timeouts[0]).toBeLessThanOrEqual(ms);
}

describe('computer client wire request', () => {
  it('sends the execution token on both RPCs', async () => {
    const seen: string[] = [];
    const transport = createRouterTransport(({ service }) => {
      service(Computer, {
        executeComputerAction: (req) => {
          seen.push(`computer:${req.executionToken}`);
          return { status: 'ok' };
        },
        executeFileAction: (req) => {
          seen.push(`files:${req.executionToken}`);
          return { status: 'ok' };
        },
      });
    });
    const client = createComputerClient({ url: 'unused', transport });
    await client.executeComputerAction(input);
    await client.executeFileAction(input);
    expect(seen).toEqual(['computer:tok', 'files:tok']);
  });
});

describe('computer client result mapping', () => {
  it('passes the result bytes and content type through on both RPCs', async () => {
    const result = new Uint8Array([1, 2, 3]);
    const transport = createRouterTransport(({ service }) => {
      service(Computer, {
        executeComputerAction: () => ({ status: 'ok', result, contentType: 'image/png' }),
        executeFileAction: () => ({ status: 'ok' }),
      });
    });
    const client = createComputerClient({ url: 'unused', transport });
    const shot = await client.executeComputerAction(input);
    expect(shot.contentType).toBe('image/png');
    expect(Array.from(shot.result)).toEqual([1, 2, 3]);
    expect((await client.executeFileAction(input)).contentType).toBeUndefined();
  });
});

describe('computer client new actions', () => {
  it('sends wait_for, set_value and scroll arguments unchanged', async () => {
    const seen: [string, string][] = [];
    const transport = createRouterTransport(({ service }) => {
      service(Computer, {
        executeComputerAction: (req) => {
          seen.push([req.toolRef, new TextDecoder().decode(req.arguments)]);
          return { status: 'ok' };
        },
        executeFileAction: () => ({ status: 'ok' }),
      });
    });
    const client = createComputerClient({ url: 'unused', transport });
    const calls: [string, unknown][] = [
      ['wait_for', { text: 'Saved', timeout_s: 5, gone: true }],
      ['set_value', { x: 10, y: 20, value: '42' }],
      ['scroll', { direction: 'down', amount: 3, x: 5, y: 6 }],
    ];
    for (const [action, args] of calls) {
      await client.executeComputerAction({
        ...input,
        toolRef: `computer@1:${action}`,
        arguments: args,
      });
    }
    expect(seen).toEqual([
      ['computer@1:wait_for', '{"gone":true,"text":"Saved","timeout_s":5}'],
      ['computer@1:set_value', '{"value":"42","x":10,"y":20}'],
      ['computer@1:scroll', '{"amount":3,"direction":"down","x":5,"y":6}'],
    ]);
  });

  it('gives wait_for its timeout_s (default 10) and the exec margin on top', async () => {
    const a = harness();
    await a.client.executeComputerAction({ ...input, toolRef: 'computer@1:wait_for' });
    expectDeadline(a.timeouts, 420_000 + 10_000 + EXEC_DEADLINE_MARGIN_MS);
    const withTimeout = { ...input, toolRef: 'computer@1:wait_for', arguments: { timeout_s: 20 } };
    const b = harness();
    await b.client.executeComputerAction(withTimeout);
    expectDeadline(b.timeouts, 420_000 + 20_000 + EXEC_DEADLINE_MARGIN_MS);
  });
});

describe('formatComputerResult', () => {
  const json = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));

  it('formats wait_for as one line, with and without a match', () => {
    const match = { role: 'button', name: 'OK', bounds: [1, 2, 3, 4] };
    expect(
      formatComputerResult('application/json', json({ found: true, waited_ms: 250, match })),
    ).toBe('found=true waited_ms=250 button "OK" at [1,2,3,4]');
    expect(formatComputerResult('application/json', json({ found: false, waited_ms: 10000 }))).toBe(
      'found=false waited_ms=10000',
    );
  });

  it('formats an input observation, including null and the fallback', () => {
    const focused = { window_title: 'Calc', role: 'text', name: 'Display', value: '7' };
    expect(formatComputerResult('application/json', json({ changed: true, focused }))).toBe(
      'changed=yes focused="text" "Display" "7" in "Calc"',
    );
    expect(formatComputerResult('application/json', json({ changed: null, focused: null }))).toBe(
      'changed=unknown focused=none',
    );
    expect(
      formatComputerResult(
        'application/json',
        json({ changed: false, focused: null, observation_error: 'tree_unavailable' }),
      ),
    ).toBe('changed=no focused=none (tree_unavailable)');
  });

  it('adds the set_value outcome', () => {
    const body = {
      ok: true,
      role: 'slider',
      name: 'Vol',
      value_after: '42',
      changed: true,
      focused: null,
    };
    expect(formatComputerResult('application/json', json(body))).toBe(
      'ok=true role="slider" name="Vol" value_after="42" changed=yes focused=none',
    );
  });

  it('renders a focused window with no role or name as just the window', () => {
    const focused = { window_title: 'Terminal', role: '', name: '' };
    expect(formatComputerResult('application/json', json({ changed: true, focused }))).toBe(
      'changed=yes focused=window "Terminal"',
    );
  });

  const exec = (over: Record<string, unknown>) =>
    json({
      exit_code: 0,
      stderr: '',
      stderr_truncated: false,
      stdout: '',
      stdout_truncated: false,
      timed_out: false,
      ...over,
    });

  it('renders a timed-out exec with TIMED OUT first, then both tails', () => {
    const body = exec({ exit_code: null, stdout: 'partial', stderr: 'warn', timed_out: true });
    expect(formatComputerResult('application/json', body)).toBe(
      'TIMED OUT: the command was stopped at its timeout_s and everything it started was killed. ' +
        'It did not finish. Do not run it again unchanged.\n' +
        'stdout (last part):\npartial\nstderr (last part):\nwarn',
    );
  });

  it('renders a finished exec with its exit code, stdout before stderr', () => {
    const body = exec({ exit_code: 2, stdout: 'out', stderr: 'err' });
    expect(formatComputerResult('application/json', body)).toBe(
      'exit_code=2\nstdout:\nout\nstderr:\nerr',
    );
  });

  it('keeps the tail of long exec output behind the cut marker, and shows the daemon cut', () => {
    const stdout = 'a'.repeat(13000) + 'END';
    const stderr = 'b'.repeat(5000) + 'LAST';
    const text = formatComputerResult(
      'application/json',
      exec({ stdout, stderr, stdout_truncated: true }),
    );
    expect(text).toBe(
      'exit_code=0\nstdout:\n[earlier output cut]\n' +
        stdout.slice(-12000) +
        '\nstderr:\n[earlier output cut]\n' +
        stderr.slice(-4000),
    );
    const daemonCut = exec({ stdout: 'tail', stdout_truncated: true });
    expect(formatComputerResult('application/json', daemonCut)).toBe(
      'exit_code=0\nstdout:\n[earlier output cut]\ntail\nstderr:\n',
    );
  });

  const heading =
    'discarded writes (the command changed these paths in the working folder; the changes were thrown away):';

  it('lists discarded writes after stderr, in order, with the cut line when truncated', () => {
    const discarded_writes = { paths: ['target/a.o', 'src/b.rs'], truncated: false };
    expect(formatComputerResult('application/json', exec({ stderr: 'e', discarded_writes }))).toBe(
      `exit_code=0\nstdout:\n\nstderr:\ne\n${heading}\ntarget/a.o\nsrc/b.rs`,
    );
    const cut = exec({ discarded_writes: { paths: ['x'], truncated: true } });
    expect(formatComputerResult('application/json', cut)).toBe(
      `exit_code=0\nstdout:\n\nstderr:\n\n${heading}\nx\n[more paths were changed; the list is cut]`,
    );
  });

  it('renders nothing for an empty or malformed discarded-writes field', () => {
    for (const discarded_writes of [{ paths: [] }, { paths: [1] }, 'x', null, ['a']]) {
      expect(formatComputerResult('application/json', exec({ discarded_writes }))).toBe(
        'exit_code=0\nstdout:\n\nstderr:\n',
      );
    }
  });

  it('lists discarded writes after a timed-out exec too', () => {
    const body = exec({ exit_code: null, timed_out: true, discarded_writes: { paths: ['f'] } });
    const text = formatComputerResult('application/json', body) ?? '';
    expect(text.startsWith('TIMED OUT')).toBe(true);
    expect(text.endsWith(`stderr (last part):\n\n${heading}\nf`)).toBe(true);
  });

  it('leaves images, malformed JSON and unrecognised objects alone', () => {
    expect(formatComputerResult('image/png', json({ changed: true }))).toBeUndefined();
    expect(formatComputerResult('application/json', new TextEncoder().encode('{'))).toBeUndefined();
    expect(formatComputerResult('application/json', json({ other: 1 }))).toBeUndefined();
    expect(formatComputerResult('application/json', json([1]))).toBeUndefined();
  });
});

describe('computer client deadlines', () => {
  it('sends the default, configured and file deadlines', async () => {
    const a = harness();
    await a.client.executeComputerAction(input);
    expectDeadline(a.timeouts, 420_000);
    const b = harness(500_000);
    await b.client.executeComputerAction(input);
    expectDeadline(b.timeouts, 500_000);
    const c = harness(500_000);
    await c.client.executeFileAction(input);
    expectDeadline(c.timeouts, 60_000);
  });

  it('gives a files action on a ~/ path the computer deadline, others the file deadline', async () => {
    const file = (args: unknown, toolRef = 'files@1:read') => ({
      ...input,
      toolRef,
      arguments: args,
    });
    const cases: [ExecuteInput, number][] = [
      [file({ path: '~/a.txt' }), 420_000],
      [file({ prefix: '~/' }, 'files@1:list'), 420_000],
      [file({ path: 'a.txt' }), 60_000],
      [file({ prefix: 'a/', path: '~/x' }, 'files@1:list'), 60_000],
      [file({ path: '/shared/a.txt' }), 60_000],
    ];
    for (const [call, ms] of cases) {
      const h = harness();
      await h.client.executeFileAction(call);
      expectDeadline(h.timeouts, ms);
    }
    const custom = harness(500_000);
    await custom.client.executeFileAction(file({ path: '~/a.txt' }));
    expectDeadline(custom.timeouts, 500_000);
  });

  it('extends the deadline of exec by its timeout_s plus a margin', async () => {
    const exec = {
      ...input,
      toolRef: 'computer@1:exec',
      arguments: { command: 'x', timeout_s: 500 },
    };
    const a = harness();
    await a.client.executeComputerAction(exec);
    expectDeadline(a.timeouts, 420_000 + 500_000 + EXEC_DEADLINE_MARGIN_MS);
    const b = harness();
    await b.client.executeComputerAction({ ...exec, toolRef: 'computer@1:click' });
    expectDeadline(b.timeouts, 420_000);
    const c = harness();
    await c.client.executeComputerAction({ ...exec, toolRef: 'computer@1:exec_root' });
    expectDeadline(c.timeouts, 420_000 + 500_000 + EXEC_DEADLINE_MARGIN_MS);
  });

  it('extends the deadline of install_packages past the install chain, unlike a default action', async () => {
    const a = harness();
    await a.client.executeComputerAction({ ...input, toolRef: 'computer@1:install_packages' });
    expectDeadline(a.timeouts, 420_000 + INSTALL_DEADLINE_EXTRA_MS);
    expect(INSTALL_DEADLINE_EXTRA_MS).toBeGreaterThan(600_000 + 110_000);
    const b = harness();
    await b.client.executeComputerAction({ ...input, toolRef: 'computer@1:screenshot' });
    expectDeadline(b.timeouts, 420_000);
  });
});

describe('computer client transport limits', () => {
  it('receives a view result at the 5 MiB base64 image cap over the real gRPC transport', async () => {
    vi.stubEnv('MAGNET_INSECURE_DEV_AUTH', '1');
    const body = JSON.stringify({ media_type: 'image/png', data_base64: 'A'.repeat(5_242_880) });
    const server = await startGrpcServer({
      service: 'computer-test',
      port: 0,
      host: '127.0.0.1',
      logger: createLogger('computer-test', 'silent'),
      routes: (r) =>
        r.service(Computer, {
          executeFileAction: () => ({
            status: 'executed',
            result: new TextEncoder().encode(body),
          }),
        }),
    });
    try {
      const transport = createGrpcTransport({ baseUrl: `http://127.0.0.1:${server.port}` });
      const client = createComputerClient({ url: 'unused', transport });
      const res = await client.executeFileAction(input);
      expect(res.result.length).toBe(body.length);
    } finally {
      await server.close();
      vi.unstubAllEnvs();
    }
  });
});
