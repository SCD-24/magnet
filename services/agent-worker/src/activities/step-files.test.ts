import { describe, expect, it } from 'vitest';
import { Code, ConnectError } from '@connectrpc/connect';
import { Outcome } from '@magnet/guard-proto';
import type { AgentTool } from '@magnet/runtime-contracts';
import type { ComputerClient, ExecuteInput } from '../computer/client.js';
import { ask, base, decided, harness, textRes, useRes, ID } from './step-harness.js';
import { MAX_COMPUTER_TEXT_CHARS } from './tools.js';

const filesTool: AgentTool = {
  modelName: 'files_write',
  toolRef: 'files@1:write',
  toolId: 'f',
  version: 1,
  action: 'write',
  description: 'writes a file',
  inputSchema: { type: 'object' },
  destination: 'internal:files',
  credentialHandle: '',
};
const input = { ...base, tools: [filesTool] };
const readTool: AgentTool = {
  ...filesTool,
  modelName: 'files_read',
  toolRef: 'files@1:read',
  action: 'read',
};
const listTool: AgentTool = {
  ...filesTool,
  modelName: 'files_list',
  toolRef: 'files@1:list',
  action: 'list',
};
const grepTool: AgentTool = {
  ...filesTool,
  modelName: 'files_grep',
  toolRef: 'files@1:grep',
  action: 'grep',
};
const globTool: AgentTool = {
  ...filesTool,
  modelName: 'files_glob',
  toolRef: 'files@1:glob',
  action: 'glob',
};
const editTool: AgentTool = {
  ...filesTool,
  modelName: 'files_edit',
  toolRef: 'files@1:edit',
  action: 'edit',
};
const sharedInput = {
  ...base,
  tools: [filesTool, readTool, listTool, grepTool, globTool, editTool],
};
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

function fake(result: string | ConnectError) {
  const files: ExecuteInput[] = [];
  const computer: ExecuteInput[] = [];
  const client: ComputerClient = {
    executeComputerAction: (i) => {
      computer.push(i);
      return Promise.reject(new Error('unexpected executeComputerAction'));
    },
    executeFileAction: (i) => {
      files.push(i);
      if (typeof result !== 'string') return Promise.reject(result);
      return Promise.resolve({
        status: 'executed',
        result: new TextEncoder().encode(result),
        alreadyExecuted: false,
      });
    },
  };
  return { client, files, computer };
}

function toolResult(h: ReturnType<typeof harness>) {
  return h.requests[1]?.messages.at(-1)?.blocks?.[0]?.block.value as {
    content: string;
    isError: boolean;
  };
}

/** A model reply calling `name` with the given raw input JSON. */
function useWith(name: string, inputJson: string) {
  const res = useRes(name);
  (res.blocks?.[0]?.block.value as { inputJson: string }).inputJson = inputJson;
  return res;
}

describe('files tool execution after ALLOW', () => {
  it('executes via executeFileAction and returns its wrapped result, not the Guard result', async () => {
    const { client, files, computer } = fake('{"ok":true}');
    const h = harness([useRes('files_write'), textRes('done')], [decided('guard')], client);
    const res = await h.acts.runAgentStep(input);
    expect(res.kind).toBe('replied');
    expect(computer).toHaveLength(0);
    expect(files).toEqual([
      {
        decisionId: 'dec1',
        requestId: expect.stringMatching(ULID) as unknown,
        taskId: ID,
        userId: ID,
        agentId: ID,
        toolRef: 'files@1:write',
        arguments: { a: 1 },
        destination: 'internal:files',
        credentialHandle: '',
        executionToken: 'tok1',
      },
    ]);
    const v = toolResult(h);
    expect(v.isError).toBe(false);
    expect(v.content).toContain('untrusted');
    expect(v.content).toContain('{"ok":true}');
    expect(v.content).not.toContain('guard');
  });

  it('does not call the runtime on ASK or DENY', async () => {
    const { client, files } = fake('x');
    await harness([useRes('files_write')], [ask('ap1')], client).acts.runAgentStep(input);
    await harness(
      [useRes('files_write'), textRes('ok')],
      [{ outcome: Outcome.DENY, reason: 'no' }],
      client,
    ).acts.runAgentStep(input);
    expect(files).toHaveLength(0);
  });

  it('derives the same request id when retried, a different one per action', async () => {
    const ids: string[] = [];
    for (const args of ['{"a":1}', '{"a":1}', '{"a":2}']) {
      const { client, files } = fake('x');
      const res = useRes('files_write');
      const use = res.blocks?.[0]?.block.value as { inputJson: string };
      use.inputJson = args;
      const h = harness([res, textRes('done')], [decided('g')], client);
      await h.acts.runAgentStep(input);
      ids.push(files[0]?.requestId ?? '');
    }
    expect(ids[0]).toMatch(ULID);
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[0]);
  });

  it('maps each runtime refusal to its own tool error', async () => {
    const seen = new Set<string>();
    for (const reason of ['decision_not_found', 'decision_used']) {
      const { client } = fake(new ConnectError(reason, Code.FailedPrecondition));
      const h = harness([useRes('files_write'), textRes('done')], [decided('g')], client);
      await h.acts.runAgentStep(input);
      const v = toolResult(h);
      expect(v.isError).toBe(true);
      expect(v.content).toContain(`files action refused: ${reason}`);
      seen.add(v.content);
    }
    expect(seen.size).toBe(2);
  });

  it('turns a token refusal into a tool error without re-proposing or showing the token', async () => {
    for (const reason of ['token_missing', 'token_invalid', 'token_mismatch']) {
      const { client, files } = fake(new ConnectError(reason, Code.FailedPrecondition));
      const h = harness([useRes('files_write'), textRes('done')], [decided('g')], client);
      await h.acts.runAgentStep(input);
      const v = toolResult(h);
      expect(v.isError).toBe(true);
      expect(v.content).toContain(`files action refused: ${reason}`);
      expect(v.content).toContain('nothing ran');
      expect(v.content).not.toContain('tok1');
      expect(h.proposed).toHaveLength(1);
      expect(files).toHaveLength(1);
    }
  });

  it('re-proposes an expired decision once under the same request id, then executes', async () => {
    let n = 0;
    const calls: ExecuteInput[] = [];
    const client: ComputerClient = {
      executeComputerAction: () => Promise.reject(new Error('unexpected')),
      executeFileAction: (i) => {
        calls.push(i);
        n += 1;
        if (n === 1) {
          return Promise.reject(new ConnectError('decision_expired', Code.FailedPrecondition));
        }
        return Promise.resolve({
          status: 'executed',
          result: new TextEncoder().encode('ok'),
          alreadyExecuted: false,
        });
      },
    };
    const h = harness(
      [useRes('files_write'), textRes('done')],
      [decided('first'), { ...decided('second'), decisionId: 'dec2', executionToken: 'tok2' }],
      client,
    );
    await h.acts.runAgentStep(input);
    expect(h.proposed).toHaveLength(2);
    expect(h.proposed[1]?.requestId).toBe(h.proposed[0]?.requestId);
    expect(calls.map((c) => c.decisionId)).toEqual(['dec1', 'dec2']);
    expect(calls.map((c) => c.executionToken)).toEqual(['tok1', 'tok2']);
    expect(toolResult(h).isError).toBe(false);
  });

  it('returns the recorded summary of an already executed action as a success', async () => {
    const client: ComputerClient = {
      executeComputerAction: () => Promise.reject(new Error('unexpected')),
      executeFileAction: () =>
        Promise.resolve({
          status: 'executed',
          result: new TextEncoder().encode('recorded summary'),
          alreadyExecuted: true,
        }),
    };
    const h = harness([useRes('files_write'), textRes('done')], [decided('g')], client);
    await h.acts.runAgentStep(input);
    const v = toolResult(h);
    expect(v.isError).toBe(false);
    expect(v.content).toContain('recorded summary');
  });

  it('propagates an unavailable runtime so the activity retries', async () => {
    const { client } = fake(new ConnectError('down', Code.Unavailable));
    const h = harness([useRes('files_write')], [decided('g')], client);
    await expect(h.acts.runAgentStep(input)).rejects.toThrow(/down/);
  });

  it('returns the files_not_configured tool error when the runtime is not configured', async () => {
    const h = harness([useRes('files_write'), textRes('done')], [decided('g')]);
    const res = await h.acts.runAgentStep(input);
    expect(res.kind).toBe('replied');
    const v = toolResult(h);
    expect(v.isError).toBe(true);
    expect(v.content).toBe('files_not_configured');
  });

  it('treats a control_held_by_user refusal as a plain refusal (files never wait for the lock)', async () => {
    const { client } = fake(new ConnectError('control_held_by_user', Code.FailedPrecondition));
    const h = harness([useRes('files_write'), textRes('done')], [decided('g')], client);
    const res = await h.acts.runAgentStep(input);
    expect(res.kind).toBe('replied');
    expect(toolResult(h).isError).toBe(true);
  });
});

describe('files@1 read and list outside the own folder', () => {
  // The gateway block drops `taint`, so the taint is read where it acts: the next proposal.
  it('wraps a read of a /path and taints the next proposal web', async () => {
    const { client } = fake('shared text');
    const h = harness(
      [
        useWith('files_read', '{"path":"/test-upload.txt"}'),
        useRes('files_write'),
        textRes('done'),
      ],
      [decided('g'), decided('h')],
      client,
    );
    await h.acts.runAgentStep(sharedInput);
    expect(toolResult(h).content).toContain('<untrusted_tool_output');
    expect(toolResult(h).content).toContain('shared text');
    expect(h.proposed[1]?.taint).toEqual(['web']);
  });

  it('wraps a list of a /prefix and taints the next proposal web', async () => {
    const { client } = fake('a.txt\nb.txt');
    const h = harness(
      [useWith('files_list', '{"prefix":"/"}'), useRes('files_write'), textRes('done')],
      [decided('g'), decided('h')],
      client,
    );
    await h.acts.runAgentStep(sharedInput);
    expect(toolResult(h).content).toContain('a.txt');
    expect(h.proposed[1]?.taint).toEqual(['web']);
  });

  it('wraps a full read page of computer text without cutting it', async () => {
    const page = 'r'.repeat(MAX_COMPUTER_TEXT_CHARS);
    const { client } = fake(page);
    const reply = useWith('files_read', '{"path":"notes.txt"}');
    const h = harness([reply, textRes('done')], [decided('g')], client);
    await h.acts.runAgentStep(sharedInput);
    expect(toolResult(h).content).toContain(page);
    expect(toolResult(h).content).not.toContain('[truncated]');
  });

  it('leaves a relative read or list untainted', async () => {
    for (const [name, args] of [
      ['files_read', '{"path":"notes.txt"}'],
      ['files_list', '{"prefix":"notes/"}'],
    ] as const) {
      const { client } = fake('own text');
      const h = harness(
        [useWith(name, args), useRes('files_write'), textRes('done')],
        [decided('g'), decided('h')],
        client,
      );
      await h.acts.runAgentStep(sharedInput);
      expect(toolResult(h).content).toContain('own text');
      expect(h.proposed[1]?.taint).toEqual([]);
    }
  });

  it('does not taint an {error} body read from a /path', async () => {
    const { client } = fake('{"error":"not_found"}');
    const h = harness(
      [useWith('files_read', '{"path":"/missing.txt"}'), useRes('files_write'), textRes('done')],
      [decided('g'), decided('h')],
      client,
    );
    await h.acts.runAgentStep(sharedInput);
    expect(toolResult(h).content).toContain('not_found');
    expect(h.proposed[1]?.taint).toEqual([]);
  });
});

describe('files@1 grep, glob and edit', () => {
  it.each([
    ['files_grep', '{"path":"/notes","pattern":"x"}', ['web']],
    ['files_grep', '{"path":"notes","pattern":"x"}', []],
    ['files_glob', '{"path":"/notes","pattern":"*.txt"}', ['web']],
    ['files_glob', '{"path":"notes","pattern":"*.txt"}', []],
  ])('%s with %s leaves the next proposal taint %j', async (name, args, taint) => {
    const { client } = fake('match text');
    const h = harness(
      [useWith(name, args), useRes('files_write'), textRes('done')],
      [decided('g'), decided('h')],
      client,
    );
    await h.acts.runAgentStep(sharedInput);
    expect(toolResult(h).content).toContain('match text');
    expect(h.proposed[1]?.taint).toEqual(taint);
  });

  const SHARED_EDIT = '{"path":"/page.txt","old_string":"x","new_string":"y"}';
  const OWN_EDIT = '{"path":"notes/a.txt","old_string":"x","new_string":"y"}';
  // Bodies as the runtime's edit answers them: the changed lines, or lines of the file around a miss.
  const EDITED =
    '{"path":"/page.txt","version":2,"size_bytes":9,"start_line":1,"end_line":1,"lines":["page line"]}';
  const NOT_FOUND = '{"error":"edit_not_found","line":3,"message":"closest match:\\n3: page line"}';
  const AMBIGUOUS = '{"error":"edit_ambiguous","count":2,"lines":[1,3],"message":"page line"}';
  it.each([
    ['a shared-root edit', ['web'], SHARED_EDIT, EDITED],
    ['its edit_not_found', ['web'], SHARED_EDIT, NOT_FOUND],
    ['its edit_ambiguous', ['web'], SHARED_EDIT, AMBIGUOUS],
    ['another error of it', [], SHARED_EDIT, '{"error":"not_found"}'],
    ['an own-folder edit', [], OWN_EDIT, EDITED],
    ['an own-folder edit_not_found', [], OWN_EDIT, NOT_FOUND],
  ])('%s leaves the next proposal taint %j', async (_name, taint, args, result) => {
    const { client } = fake(result);
    const h = harness(
      [useWith('files_edit', args), useRes('files_write'), textRes('done')],
      [decided('g'), decided('h')],
      client,
    );
    await h.acts.runAgentStep(sharedInput);
    expect(h.proposed[1]?.taint).toEqual(taint);
  });
});
