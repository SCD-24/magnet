import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { VmState } from '@magnet/guard-proto';
import type { Computer } from '@magnet/guard-proto';

export const COMPUTER_RPC_TIMEOUT_MS = 5000;
export const COMPUTER_WAKE_BUDGET_MS = 120_000;
export const COMPUTER_WAKE_POLL_MS = 1000;

const VM_BUSY = 'vm_busy';

export interface WakeClock {
  now: () => number;
  sleep?: ((ms: number) => Promise<void>) | undefined;
}

const realSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

function isVmBusy(err: unknown): boolean {
  return err instanceof ConnectError && err.code === Code.Unavailable && err.rawMessage === VM_BUSY;
}

export async function awaitRunning(
  computer: Client<typeof Computer>,
  ids: { userId: string; agentId: string },
  { now, sleep = realSleep }: WakeClock,
): Promise<Awaited<ReturnType<Client<typeof Computer>['ensureRunning']>>> {
  const deadline = now() + COMPUTER_WAKE_BUDGET_MS;
  for (let remaining = deadline - now(); remaining > 0; remaining = deadline - now()) {
    try {
      const vm = await computer.ensureRunning(ids, { timeoutMs: remaining });
      if (vm.state === VmState.RUNNING) return vm;
    } catch (err) {
      if (!isVmBusy(err)) throw err;
    }
    await sleep(Math.min(COMPUTER_WAKE_POLL_MS, Math.max(deadline - now(), 0)));
  }
  throw new ConnectError('computer_waking', Code.Unavailable);
}
