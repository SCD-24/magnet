import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { VmState } from '@magnet/guard-proto';
import type { Computer } from '@magnet/guard-proto';

/** Deadline of one unary Computer Runtime call. */
export const COMPUTER_RPC_TIMEOUT_MS = 5000;
/** How long a ticket request waits for the VM to reach RUNNING. */
export const COMPUTER_WAKE_BUDGET_MS = 120_000;
/** Pause between EnsureRunning polls while the VM is still waking. */
export const COMPUTER_WAKE_POLL_MS = 1000;

/** The runtime's message while another driver call holds the VM. */
const VM_BUSY = 'vm_busy';

/** Clock and pause of a wake wait. */
export interface WakeClock {
  /** Clock in epoch milliseconds. */
  now: () => number;
  /** Pause for the given milliseconds (tests). */
  sleep?: ((ms: number) => Promise<void>) | undefined;
}

const realSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

function isVmBusy(err: unknown): boolean {
  return err instanceof ConnectError && err.code === Code.Unavailable && err.rawMessage === VM_BUSY;
}

/**
 * Call EnsureRunning until the VM reports RUNNING. A VM that is still waking, or busy with
 * another driver call, is polled again; any other error propagates.
 * @param computer - Computer Runtime client.
 * @param ids - user and agent.
 * @param clock - clock and pause.
 * @returns the RUNNING VM.
 * @throws ConnectError Unavailable `computer_waking` when the budget is spent first.
 */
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
