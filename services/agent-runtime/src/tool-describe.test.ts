import { Code, ConnectError } from '@connectrpc/connect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { describeOrSkip } from './tool-describe.js';
import type { ToolCatalog, ToolRef } from './tool-describe.js';

const REFS: ToolRef[] = [
  { toolId: 'MAIL', version: 1, actions: ['send'] },
  { toolId: 'COMPUTER', version: 2, actions: ['run'] },
];

const catalogFailing = (err: unknown): ToolCatalog => ({
  describeTools: vi.fn().mockRejectedValue(err),
});

const fullLogger = () => ({ warn: vi.fn(), error: vi.fn() });

afterEach(() => {
  vi.restoreAllMocks();
});

describe('describeOrSkip', () => {
  it('logs an error-level tool_catalog.rejected for InvalidArgument and returns undefined', async () => {
    const logger = fullLogger();
    const err = new ConnectError('bad ref COMPUTER', Code.InvalidArgument);
    expect(await describeOrSkip(catalogFailing(err), 'u1', REFS, logger)).toBeUndefined();
    expect(logger.error).toHaveBeenCalledWith(
      { event: 'tool_catalog.rejected', refCount: 2, error: 'bad ref COMPUTER' },
      expect.stringContaining('buildContext: tool catalog unavailable; skipped 2 tool(s)'),
    );
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('logs a warn-level tool_catalog.unavailable for other failures, without an error call', async () => {
    const logger = fullLogger();
    const err = new ConnectError('down', Code.Unavailable);
    expect(await describeOrSkip(catalogFailing(err), 'u1', REFS, logger)).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(
      { event: 'tool_catalog.unavailable', refCount: 2 },
      expect.stringContaining('tool catalog unavailable'),
    );
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('logs nothing on success', async () => {
    const logger = fullLogger();
    const catalog: ToolCatalog = { describeTools: vi.fn().mockResolvedValue({ tools: [] }) };
    expect(await describeOrSkip(catalog, 'u1', REFS, logger)).toEqual([]);
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('logs a rejected request at warn level with the rejected event when the logger has no error', async () => {
    const logger = { warn: vi.fn() };
    const err = new ConnectError('bad', Code.InvalidArgument);
    await describeOrSkip(catalogFailing(err), 'u1', REFS, logger);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'tool_catalog.rejected', refCount: 2 }),
      expect.any(String),
    );
  });

  it('falls back to console.warn when no logger is given', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await describeOrSkip(catalogFailing(new Error('down')), 'u1', REFS);
    expect(warn).toHaveBeenCalledWith(
      'buildContext: tool catalog unavailable; skipped 2 tool(s): down',
    );
  });
});
