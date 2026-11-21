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

function Probed({ api }: { api?: DevelopmentApi }) {
  const probe = useDevelopmentProbe(api);
  return (
    <DevelopmentProvider client={api} probe={probe}>
      <Show />
      <p>{`loaded ${String(probe.loaded)}`}</p>
    </DevelopmentProvider>
  );
}

async function shown(api?: DevelopmentApi): Promise<string[]> {
  render(<Probed api={api} />);
  await act(async () => undefined);
  return screen.getAllByText(/^(on|loaded) /).map((el) => el.textContent ?? '');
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

  it('is off outside a provider', () => {
    render(<Show />);
    expect(screen.getByText('on false')).toBeInTheDocument();
  });
});
