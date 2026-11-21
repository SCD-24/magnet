import { act, render, screen } from '@testing-library/react';
import type { DevelopmentApi } from './developmentApi';
import { DevelopmentProvider, useDevelopment, useDevelopmentProbe } from './DevelopmentContext';

const VIEW = { values: {} };

function client(get: jest.Mock): DevelopmentApi {
  return {
    get,
    put: jest.fn(),
    getAgent: jest.fn(),
    putAgent: jest.fn(),
    getStandards: jest.fn().mockResolvedValue({}),
    putStandards: jest.fn(),
    getAgentStandards: jest.fn().mockResolvedValue({}),
    putAgentStandards: jest.fn(),
  };
}

function Show() {
  const { on } = useDevelopment();
  return <p>{`on ${String(on)}`}</p>;
}

function Probed({ api, ready = true }: { api?: DevelopmentApi; ready?: boolean }) {
  const probe = useDevelopmentProbe(api, ready);
  return (
    <DevelopmentProvider client={api} probe={probe}>
      <Show />
      <p>{`loaded ${String(probe.loaded)}`}</p>
    </DevelopmentProvider>
  );
}

async function settle(): Promise<string[]> {
  await act(async () => undefined);
  return screen.getAllByText(/^(on|loaded) /).map((el) => el.textContent ?? '');
}

async function shown(api?: DevelopmentApi): Promise<string[]> {
  render(<Probed api={api} />);
  return settle();
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('the development feature the web app knows', () => {
  it('is on when the read answers settings, with one request', async () => {
    const get = jest.fn().mockResolvedValue(VIEW);
    expect(await shown(client(get))).toEqual(['on true', 'loaded true']);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('is off when the read answers null (feature off)', async () => {
    expect(await shown(client(jest.fn().mockResolvedValue(null)))).toEqual([
      'on false',
      'loaded true',
    ]);
  });

  it('is off when the read fails', async () => {
    expect(await shown(client(jest.fn().mockRejectedValue(new Error('down'))))).toEqual([
      'on false',
      'loaded true',
    ]);
  });

  it('is off without a client', async () => {
    expect(await shown()).toEqual(['on false', 'loaded false']);
  });

  it('does not call the client while the session is not ready', async () => {
    const get = jest.fn().mockResolvedValue(VIEW);
    render(<Probed api={client(get)} ready={false} />);
    expect(await settle()).toEqual(['on false', 'loaded false']);
    expect(get).not.toHaveBeenCalled();
  });

  it('reads once when the session becomes ready and again on each later ready', async () => {
    const get = jest.fn().mockResolvedValue(VIEW);
    const api = client(get);
    const { rerender } = render(<Probed api={api} ready={false} />);
    rerender(<Probed api={api} ready />);
    expect(await settle()).toEqual(['on true', 'loaded true']);
    expect(get).toHaveBeenCalledTimes(1);
    rerender(<Probed api={api} ready={false} />);
    expect(await settle()).toEqual(['on true', 'loaded true']);
    expect(get).toHaveBeenCalledTimes(1);
    rerender(<Probed api={api} ready />);
    await settle();
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('keeps the newer read when the older read answers last', async () => {
    const older = deferred<null>();
    const newer = deferred<typeof VIEW>();
    const get = jest.fn().mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
    const api = client(get);
    const { rerender } = render(<Probed api={api} ready />);
    rerender(<Probed api={api} ready={false} />);
    rerender(<Probed api={api} ready />);
    expect(get).toHaveBeenCalledTimes(2);
    await act(async () => newer.resolve(VIEW));
    await act(async () => older.resolve(null));
    expect(await settle()).toEqual(['on true', 'loaded true']);
  });

  it('keeps the newer read when the older read fails last', async () => {
    const older = deferred<null>();
    const newer = deferred<typeof VIEW>();
    const get = jest.fn().mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
    const api = client(get);
    const { rerender } = render(<Probed api={api} ready />);
    rerender(<Probed api={api} ready={false} />);
    rerender(<Probed api={api} ready />);
    await act(async () => newer.resolve(VIEW));
    await act(async () => older.reject(new Error('down')));
    expect(await settle()).toEqual(['on true', 'loaded true']);
  });

  it('is off outside a provider', () => {
    render(<Show />);
    expect(screen.getByText('on false')).toBeInTheDocument();
  });
});
