import { createVncPacer, INLINE_FBU_INTERVAL_MS, isIncrementalFbu } from './vncPacer';

const INCREMENTAL_FBU = new Uint8Array([3, 1, 0, 0, 0, 0, 5, 0, 3, 32]);
const FULL_FBU = new Uint8Array([3, 0, 0, 0, 0, 0, 5, 0, 3, 32]);
const KEY_EVENT = new Uint8Array([4, 1, 0, 0, 0, 0, 0, 65]);

function fakeSocket() {
  const sent: unknown[] = [];
  const send = jest.fn((data: unknown) => sent.push(data));
  const ws = { send, readyState: 1 } as unknown as WebSocket;
  return { ws, sent, send };
}

beforeEach(() => {
  jest.useFakeTimers();
  jest.spyOn(performance, 'now').mockImplementation(() => Date.now());
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('isIncrementalFbu', () => {
  it('matches only 10-byte incremental FramebufferUpdateRequest messages', () => {
    expect(isIncrementalFbu(INCREMENTAL_FBU)).toBe(true);
    expect(isIncrementalFbu(INCREMENTAL_FBU.buffer)).toBe(true);
    expect(isIncrementalFbu(FULL_FBU)).toBe(false);
    expect(isIncrementalFbu(KEY_EVENT)).toBe(false);
    expect(isIncrementalFbu('text')).toBe(false);
  });
});

describe('createVncPacer', () => {
  it('paces incremental FBU requests in inline mode and flushes immediately when expanded', () => {
    const { ws, sent } = fakeSocket();
    let fast = false;
    const pacer = createVncPacer(ws, document.createElement('div'), () => fast);

    ws.send(INCREMENTAL_FBU);
    expect(sent).toHaveLength(1);
    ws.send(INCREMENTAL_FBU);
    expect(sent).toHaveLength(1);

    jest.advanceTimersByTime(INLINE_FBU_INTERVAL_MS - 10);
    expect(sent).toHaveLength(1);
    jest.advanceTimersByTime(10);
    expect(sent).toHaveLength(2);

    ws.send(INCREMENTAL_FBU);
    expect(sent).toHaveLength(2);
    fast = true;
    pacer.update();
    expect(sent).toHaveLength(3);

    ws.send(INCREMENTAL_FBU);
    expect(sent).toHaveLength(4);
    pacer.stop();
  });

  it('pauses incremental FBU while document is hidden and flushes on return', () => {
    const { ws, sent } = fakeSocket();
    let hidden = true;
    jest.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
    const pacer = createVncPacer(ws, document.createElement('div'), () => false);

    ws.send(INCREMENTAL_FBU);
    jest.advanceTimersByTime(INLINE_FBU_INTERVAL_MS * 3);
    expect(sent).toHaveLength(0);

    hidden = false;
    document.dispatchEvent(new Event('visibilitychange'));
    expect(sent).toHaveLength(1);
    pacer.stop();
  });

  it('preserves protocol order by flushing held FBU before non-FBU messages and restores ws.send on stop', () => {
    const { ws, sent, send } = fakeSocket();
    const pacer = createVncPacer(ws, document.createElement('div'), () => false);

    ws.send(INCREMENTAL_FBU);
    ws.send(INCREMENTAL_FBU);
    expect(sent).toHaveLength(1);
    ws.send(KEY_EVENT);
    expect(sent).toEqual([INCREMENTAL_FBU, INCREMENTAL_FBU, KEY_EVENT]);

    pacer.stop();
    ws.send(INCREMENTAL_FBU);
    expect(send).toHaveBeenCalledTimes(4);
  });
});
